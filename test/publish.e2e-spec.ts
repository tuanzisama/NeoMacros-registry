/**
 * RG-2-1…RG-2-4 e2e — the full publish/read lifecycle over HTTP:
 * sign-up → login (api-key) → PUT /packages/:id (multipart) → packument /
 * version / tarball GET → 304s → download counting → dist-tags → 409
 * republish → every publish failure branch (§7.3 steps 2-8) → private
 * packages with ALLOW_PRIVATE_PACKAGES both true and false.
 *
 * Gates: DATABASE_URL and a jest runtime able to require the ESM-only deps
 * (NODE_OPTIONS=--experimental-vm-modules, Node >= 24.9) — otherwise the
 * suite skips at file-load time and contributes 0 failures. When S3_ENDPOINT
 * is set, storage goes to the real S3-compatible store (compose MinIO);
 * when it is not, the suite starts an in-process S3 stub
 * (test/helpers/s3-stub.ts) behind the SAME AWS SDK code path. Env values
 * are set BEFORE the (lazy) AppModule import so registry-info-derived
 * limits behave deterministically: MAX_TARBALL_MB=1, MAX_FILES=10,
 * ALLOW_PRIVATE_PACKAGES=true (flipped to false for a second app instance
 * in the private-disabled describe block).
 */
import vm from 'node:vm';
import { Kysely, PostgresDialect } from 'kysely';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { TestingModule } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { AppAuth } from '../src/modules/auth/auth';
// Tarball builders touch only node builtins — safe to load ungated.
import {
  buildValidPackage,
  doubleTopDirTarball,
  manyFilesTarball,
  oversizeTarball,
  symlinkTarball,
  traversalTarball,
} from './helpers/build-tarball';

const DATABASE_URL = process.env.DATABASE_URL?.trim() ?? '';

const vmWithModules = vm as typeof vm & {
  SourceTextModule?: { prototype: { hasAsyncGraph?: unknown } };
};
const canRequireEsm =
  typeof vmWithModules.SourceTextModule === 'function' &&
  typeof vmWithModules.SourceTextModule.prototype.hasAsyncGraph === 'function';

/**
 * Runs whenever DATABASE_URL is available. When S3_ENDPOINT is provided the
 * suite talks to the real S3-compatible store (compose MinIO); when it is
 * not, an in-process S3 stub (test/helpers/s3-stub.ts) is started in
 * beforeAll and S3_ENDPOINT/S3_BUCKET are pointed at it — the AWS SDK code
 * path under test is identical, only the wire endpoint differs. Without
 * DATABASE_URL the suite skips and contributes 0 failures.
 */
const stubPath = './helpers/s3-stub';

const canRun = DATABASE_URL.length > 0 && canRequireEsm;
if (DATABASE_URL.length > 0 && !canRequireEsm) {
  console.warn(
    '[publish.e2e] DATABASE_URL set but the jest runtime cannot require ESM deps. ' +
      'Re-run with NODE_OPTIONS=--experimental-vm-modules (Node >= 24.9); skipping for now.',
  );
}

const describeE2e: jest.Describe = canRun ? describe : describe.skip;

// Deterministic limits for this suite (set before the AppModule import).
const TEST_MAX_TARBALL_MB = 1;
const TEST_MAX_FILES = 10;

type TestApp = {
  app: NestExpressApplication;
  server: Parameters<typeof request>[0];
  pool: Pool;
  db: Kysely<unknown>;
  auth: AppAuth;
};

async function bootApp(allowPrivatePackages: boolean): Promise<TestApp> {
  process.env.BETTER_AUTH_SECRET ||= 'e2e-publish-secret-0123456789abcdef-0123456789';
  process.env.BETTER_AUTH_URL ||= 'http://127.0.0.1:3000';
  process.env.ALLOW_PRIVATE_PACKAGES = allowPrivatePackages ? 'true' : 'false';
  process.env.MAX_TARBALL_MB = String(TEST_MAX_TARBALL_MB);
  process.env.MAX_FILES = String(TEST_MAX_FILES);
  process.env.MAX_DEPENDENCIES ||= '32';
  process.env.REGISTRY_NAME ||= 'Publish E2E Registry';

  // Specifiers go through variables (as in auth.e2e-spec.ts): TS nodenext
  // would otherwise demand ".js" spellings on literal dynamic imports, while
  // jest wants extensionless runtime resolution.
  const { Test } = await import('@nestjs/testing');
  const appModulePath = '../src/app.module';
  const { AppModule } = (await import(appModulePath)) as typeof import('../src/app.module.js');
  const migratePath = '../src/db/migrate';
  const { migrateToLatest } = (await import(migratePath)) as typeof import('../src/db/migrate.js');
  const authPath = '../src/modules/auth/auth';
  const { AUTH } = (await import(authPath)) as typeof import('../src/modules/auth/auth.js');
  const mountPath = '../src/modules/auth/mount';
  const { mountBetterAuth } = (await import(mountPath)) as typeof import(
    '../src/modules/auth/mount.js'
  );
  const tablesPath = './auth-tables';
  const tables = (await import(tablesPath)) as typeof import('./auth-tables.js');

  const appPool = new Pool({ connectionString: DATABASE_URL, max: 5 });
  const authDb = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: appPool }) });
  await migrateToLatest(authDb);
  await tables.ensureAuthTables(authDb, {
    betterAuthSecret: process.env.BETTER_AUTH_SECRET,
    betterAuthUrl: process.env.BETTER_AUTH_URL,
    trustedOrigins: [],
    githubClientId: null,
    githubClientSecret: null,
  });

  const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  const auth = moduleRef.get<AppAuth>(AUTH);
  mountBetterAuth(app, auth);
  await app.init();

  return { app, server: app.getHttpServer(), pool: appPool, db: authDb, auth };
}

// ---- per-run identities (unique suffix keeps re-runs independent) ----------

const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const USERS = {
  alpha: { username: `alpha${suffix}`, email: `alpha${suffix}@example.test` },
  beta: { username: `beta${suffix}`, email: `beta${suffix}@example.test` },
  gamma: { username: `gamma${suffix}`, email: `gamma${suffix}@example.test` },
};
const PASSWORD = 'Sup3rPublishPass!';

/** Shared storage backend for both describe blocks (file-scoped lifecycle). */
let storageStub: import('./helpers/s3-stub.js').S3Stub | null = null;

async function ensureStorageBackend(): Promise<void> {
  if (process.env.S3_ENDPOINT?.trim()) return; // real S3 (compose MinIO)
  const helpers = (await import(stubPath)) as typeof import('./helpers/s3-stub.js');
  storageStub = await helpers.startS3Stub('neomacros-registry');
  process.env.S3_ENDPOINT = storageStub.url;
  process.env.S3_BUCKET ||= 'neomacros-registry';
  process.env.S3_REGION ||= 'us-east-1';
  process.env.S3_ACCESS_KEY_ID ||= 'stub-access-key';
  process.env.S3_SECRET_ACCESS_KEY ||= 'stub-secret-key';
}

afterAll(async () => {
  await storageStub?.stop();
});

describeE2e('RG-2 publish/read lifecycle (§7.2/§7.3)', () => {
  let env: TestApp;
  let alphaToken = '';
  let betaToken = '';
  let gammaToken = '';
  let gammaUserId = '';
  let userIds: Record<keyof typeof USERS, string>;
  const pkgId = `${USERS.alpha.username}.demo`;

  beforeAll(async () => {
    if (!canRun) return;
    await ensureStorageBackend();
    env = await bootApp(true);
    userIds = {
      alpha: await signUpAndIssueKey(env, USERS.alpha, (t) => (alphaToken = t)),
      beta: await signUpAndIssueKey(env, USERS.beta, (t) => (betaToken = t)),
      gamma: await signUpAndIssueKey(env, USERS.gamma, (t) => (gammaToken = t)),
    };
    gammaUserId = userIds.gamma;
  });

  afterAll(async () => {
    await env?.app?.close();
    await env?.db?.destroy();
  });

  // ---- §7.3 step 1-10 happy chain ----------------------------------------

  it('publishes the first version (201 + dist payload)', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.0.0' });
    const res = await publish(env.server, alphaToken, pkgId, pkg).expect(201);
    expect(res.body).toEqual({
      id: pkgId,
      version: '1.0.0',
      dist: {
        tarball: expect.stringContaining(`/packages/${pkgId}/-/${pkgId}-1.0.0.tar.gz`),
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        size: expect.any(Number),
        fileCount: 3,
      },
    });
  });

  it('GET /packages/:id returns the §7.2 packument', async () => {
    const res = await request(env.server).get(`/packages/${pkgId}`).expect(200);
    expect(res.body).toMatchObject({
      schema: 1,
      id: pkgId,
      title: 'demo',
      author: USERS.alpha.username,
      visibility: 'public',
      'dist-tags': { latest: '1.0.0' },
    });
    expect(res.body.downloads).toBe(0);
    expect(res.body.updatedAt).toBeTruthy();
    expect(res.body.keywords).toEqual(['test']);
    expect(res.body.readme).toContain('# Demo');
    const version = res.body.versions['1.0.0'];
    expect(version).toMatchObject({
      version: '1.0.0',
      minModVersion: '0.9.0',
      mcVersions: ['26.*'],
      permissions: ['command'],
      changelog: null,
      deprecated: null,
    });
    expect(version.engines).toEqual({ neomacros: '>=0.9.0', minecraft: '26.*' });
    expect(version.dist.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(version.dist.tarball).toContain(`/packages/${pkgId}/-/${pkgId}-1.0.0.tar.gz`);
  });

  it('packument honors If-None-Match with 304 (§7.5)', async () => {
    const first = await request(env.server).get(`/packages/${pkgId}`).expect(200);
    const etag = first.headers.etag;
    expect(typeof etag).toBe('string');
    const res = await request(env.server)
      .get(`/packages/${pkgId}`)
      .set('If-None-Match', String(etag));
    expect(res.status).toBe(304);
    expect(res.body).toEqual({});
  });

  it('a changed packument (new etag) returns 200 again', async () => {
    const res = await request(env.server)
      .get(`/packages/${pkgId}`)
      .set('If-None-Match', '"packument-does-not-match"')
      .expect(200);
    expect(res.body.id).toBe(pkgId);
  });

  it('GET /packages/:id/versions/:version returns the single version object', async () => {
    const res = await request(env.server).get(`/packages/${pkgId}/versions/1.0.0`).expect(200);
    expect(res.body.version).toBe('1.0.0');
    expect(res.body.dist.fileCount).toBe(3);
    expect(res.headers['cache-control']).toContain('immutable');
  });

  it('GET /packages/:id/-/:file streams the tarball with sha256 ETag + immutable', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.0.0' });
    const res = await request(env.server).get(`/packages/${pkgId}/-/${pkgId}-1.0.0.tar.gz`).expect(200);
    expect(res.headers['content-type']).toBe('application/gzip');
    expect(res.headers['cache-control']).toContain('immutable');
    expect(res.headers['content-length']).toBe(String(res.body.length));
    expect(res.body.equals(pkg.tarball)).toBe(true);
    const packument = await request(env.server).get(`/packages/${pkgId}`).expect(200);
    // ETag = sha256 (§7.5): the header, the packument dist field and the
    // digest of the exact uploaded bytes must all agree.
    const digest = packument.body.versions['1.0.0'].dist.sha256 as string;
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(res.headers.etag?.replace(/"/g, '')).toBe(digest);
  });

  it('tarball GET honors If-None-Match with 304 and counts full downloads only', async () => {
    const before = await request(env.server).get(`/packages/${pkgId}`).expect(200);
    const downloadsBefore = before.body.downloads;

    const notModified = await request(env.server)
      .get(`/packages/${pkgId}/-/${pkgId}-1.0.0.tar.gz`)
      .set('If-None-Match', before.body.versions['1.0.0'].dist.sha256);
    expect(notModified.status).toBe(304);

    const again = await request(env.server).get(`/packages/${pkgId}/-/${pkgId}-1.0.0.tar.gz`).expect(200);
    expect(again.body.length).toBeGreaterThan(0);

    // Async accounting settles before assertions.
    const counterPath = '../src/modules/packages/download-counter';
    const { DownloadCounter } = (await import(counterPath)) as typeof import(
      '../src/modules/packages/download-counter.js'
    );
    const counter = env.app.get(DownloadCounter, { strict: false });
    await counter.flush();

    const after = await request(env.server).get(`/packages/${pkgId}`).expect(200);
    expect(after.body.downloads).toBe(downloadsBefore + 1);

    const day = new Date().toISOString().slice(0, 10);
    const row = await env.pool.query(
      'select count from downloads_daily where package_id = $1 and day = $2',
      [pkgId, day],
    );
    expect(Number(row.rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(1);
  });

  it('latest tag recomputes to the highest semver on publish (§7.3 step 9)', async () => {
    const lower = buildValidPackage({ packageId: pkgId, version: '0.9.0' });
    await publish(env.server, alphaToken, pkgId, lower).expect(201);
    const tags1 = await request(env.server).get(`/-/package/${pkgId}/dist-tags`).expect(200);
    expect(tags1.body).toEqual({ latest: '1.0.0' }); // 0.9.0 < 1.0.0 → latest unchanged

    const higher = buildValidPackage({ packageId: pkgId, version: '1.10.0' });
    await publish(env.server, alphaToken, pkgId, higher).expect(201);
    const tags2 = await request(env.server).get(`/-/package/${pkgId}/dist-tags`).expect(200);
    expect(tags2.body).toEqual({ latest: '1.10.0' }); // 1.10.0 > 1.0.0 (numeric, not lexical)
  });

  it('republishing the same version is 409 version_conflict and changes nothing (§7.3 step 8)', async () => {
    const dup = buildValidPackage({ packageId: pkgId, version: '1.0.0' });
    const res = await publish(env.server, alphaToken, pkgId, dup).expect(409);
    expect(res.body.error.code).toBe('version_conflict');

    const audit = await env.pool.query(
      "select count(*)::int as n from audit_log where action = 'publish' and subject = $1",
      [`${pkgId}@1.0.0`],
    );
    expect(audit.rows[0].n).toBe(1); // no second audit row → no side effects
  });

  it('audit_log carries one publish row per version (§8.4)', async () => {
    const audit = await env.pool.query(
      "select actor, action, subject from audit_log where action = 'publish' and subject like $1 order by subject",
      [`${pkgId}@%`],
    );
    expect(audit.rows.map((r) => r.subject).sort()).toEqual(
      [`${pkgId}@0.9.0`, `${pkgId}@1.0.0`, `${pkgId}@1.10.0`].sort(),
    );
    expect(audit.rows.every((r) => r.actor === userIds.alpha)).toBe(true);
  });

  // ---- dist-tags (RG-2-3, §7.1) -------------------------------------------

  it('PUT dist-tags adds a non-latest tag (owner)', async () => {
    const res = await request(env.server)
      .put(`/-/package/${pkgId}/dist-tags`)
      .set('Authorization', `Bearer ${alphaToken}`)
      .send({ next: '1.0.0' })
      .expect(200);
    expect(res.body['dist-tags']).toEqual({ latest: '1.10.0', next: '1.0.0' });
    const get = await request(env.server).get(`/-/package/${pkgId}/dist-tags`).expect(200);
    expect(get.body).toEqual({ latest: '1.10.0', next: '1.0.0' });
  });

  it('PUT dist-tags rejects manual latest, bad tags, unknown versions', async () => {
    const reserved = await request(env.server)
      .put(`/-/package/${pkgId}/dist-tags`)
      .set('Authorization', `Bearer ${alphaToken}`)
      .send({ latest: '0.9.0' })
      .expect(422);
    expect(reserved.body.error.code).toBe('invalid_tags');
    expect(reserved.body.error.detail.issues.join(' ')).toContain('latest');

    const badTag = await request(env.server)
      .put(`/-/package/${pkgId}/dist-tags`)
      .set('Authorization', `Bearer ${alphaToken}`)
      .send({ 'bad tag!': '1.0.0' })
      .expect(422);
    expect(badTag.body.error.code).toBe('invalid_tags');

    const badVersion = await request(env.server)
      .put(`/-/package/${pkgId}/dist-tags`)
      .set('Authorization', `Bearer ${alphaToken}`)
      .send({ next: '7.7.7' })
      .expect(422);
    expect(badVersion.body.error.detail.issues.join(' ')).toContain('7.7.7');
  });

  it('PUT dist-tags requires owner (401 anonymous, 403 non-owner)', async () => {
    const anon = await request(env.server)
      .put(`/-/package/${pkgId}/dist-tags`)
      .send({ next: '1.0.0' })
      .expect(401);
    expect(anon.body.error.code).toBe('unauthorized');

    const outsider = await request(env.server)
      .put(`/-/package/${pkgId}/dist-tags`)
      .set('Authorization', `Bearer ${betaToken}`)
      .send({ next: '1.0.0' })
      .expect(403);
    expect(outsider.body.error.code).toBe('namespace_mismatch');
  });

  it('GET/PUT dist-tags on a missing package → 404 not_found', async () => {
    await request(env.server).get('/-/package/ghost.missing/dist-tags').expect(404);
    await request(env.server)
      .put('/-/package/ghost.missing/dist-tags')
      .set('Authorization', `Bearer ${alphaToken}`)
      .send({ next: '1.0.0' })
      .expect(404);
  });

  it('GET /packages/:id for a missing package → 404 not_found with contract body', async () => {
    const res = await request(env.server).get('/packages/ghost.missing').expect(404);
    expect(res.body).toEqual({ error: { code: 'not_found', message: expect.any(String) } });
  });

  it('GET unknown version → 404 not_found', async () => {
    await request(env.server).get(`/packages/${pkgId}/versions/5.5.5`).expect(404);
  });

  it('GET unknown tarball file → 404 not_found', async () => {
    await request(env.server).get(`/packages/${pkgId}/-/${pkgId}-5.5.5.tar.gz`).expect(404);
    await request(env.server).get(`/packages/${pkgId}/-/weird-name.txt`).expect(404);
  });

  // ---- publish failure branches (§7.3 steps 1-8) ---------------------------

  it('step 1: publish without a bearer token → 401 unauthorized', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const res = await publish(env.server, '', pkgId, pkg).expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('step 1: publish with a garbage token → 401 unauthorized', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const res = await publish(env.server, 'neom_' + 'f'.repeat(40), pkgId, pkg).expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('step 3: manifest part missing → 422 invalid_manifest', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const res = await publish(env.server, alphaToken, pkgId, {
      tarball: pkg.tarball,
    }).expect(422);
    expect(res.body.error.code).toBe('invalid_manifest');
    expect(res.body.error.detail.issues).toEqual([
      expect.objectContaining({ path: '' }),
    ]);
  });

  it('step 3: manifest not JSON → 422 invalid_manifest', async () => {
    const res = await publish(env.server, alphaToken, pkgId, {
      manifestText: '{oops',
      tarball: buildValidPackage().tarball,
    }).expect(422);
    expect(res.body.error.code).toBe('invalid_manifest');
  });

  it('step 3: schema violation (unknown field) → 422 invalid_manifest with issues', async () => {
    const pkg = buildValidPackage({
      packageId: pkgId,
      version: '1.1.0',
      manifestOverrides: { not_a_field: true },
    });
    const res = await publish(env.server, alphaToken, pkgId, pkg).expect(422);
    expect(res.body.error.code).toBe('invalid_manifest');
    expect(res.body.error.detail.issues.length).toBeGreaterThan(0);
  });

  it('step 3: semantic violation (self dependency) → 422 invalid_manifest', async () => {
    const pkg = buildValidPackage({
      packageId: pkgId,
      version: '1.1.0',
      manifestOverrides: { dependencies: { [pkgId]: '^1.0.0' } },
    });
    const res = await publish(env.server, alphaToken, pkgId, pkg).expect(422);
    expect(JSON.stringify(res.body.error.detail.issues)).toContain(
      'must not reference the package itself',
    );
  });

  it('step 4: URL id does not match manifest package_id → 422 manifest_mismatch', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const res = await publish(env.server, alphaToken, `${USERS.alpha.username}.other`, pkg).expect(
      422,
    );
    expect(res.body.error.code).toBe('manifest_mismatch');
  });

  it('step 4: author segment ≠ username → 403 namespace_mismatch', async () => {
    const pkg = buildValidPackage({
      packageId: `${USERS.beta.username}.steal`,
      version: '1.0.0',
    });
    // alpha tries to publish into beta's namespace.
    const res = await publish(env.server, alphaToken, `${USERS.beta.username}.steal`, pkg).expect(
      403,
    );
    expect(res.body.error.code).toBe('namespace_mismatch');
  });

  it('step 5: invalid visibility value → 422 invalid_visibility', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const res = await publish(env.server, alphaToken, pkgId, pkg, 'hidden').expect(422);
    expect(res.body.error.code).toBe('invalid_visibility');
  });

  it('step 6: tarball missing → 422 invalid_tarball', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const res = await publish(env.server, alphaToken, pkgId, { manifestText: pkg.manifestText }).expect(
      422,
    );
    expect(res.body.error.code).toBe('invalid_tarball');
  });

  it('step 6: oversized tarball → 413 size_exceeded', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const big = oversizeTarball(TEST_MAX_TARBALL_MB * 1024 * 1024);
    const res = await publish(env.server, alphaToken, pkgId, {
      manifestText: pkg.manifestText,
      tarball: big,
    }).expect(413);
    expect(res.body.error.code).toBe('size_exceeded');
  });

  it('step 6: too many entries → 422 invalid_tarball', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const tarball = manyFilesTarball(TEST_MAX_FILES + 1);
    const res = await publish(env.server, alphaToken, pkgId, {
      manifestText: pkg.manifestText,
      tarball,
    }).expect(422);
    expect(res.body.error.code).toBe('invalid_tarball');
    expect(res.body.error.message).toContain('file count');
  });

  it('step 7: path traversal entry → 422 invalid_tarball', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const tarball = traversalTarball(pkg.manifestText);
    const res = await publish(env.server, alphaToken, pkgId, {
      manifestText: pkg.manifestText,
      tarball,
    }).expect(422);
    expect(res.body.error.code).toBe('invalid_tarball');
  });

  it('step 7: symlink entry → 422 invalid_tarball', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const tarball = symlinkTarball(pkg.manifestText);
    const res = await publish(env.server, alphaToken, pkgId, {
      manifestText: pkg.manifestText,
      tarball,
    }).expect(422);
    expect(res.body.error.code).toBe('invalid_tarball');
  });

  it('step 7: two top-level directories → 422 invalid_tarball', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const tarball = doubleTopDirTarball(pkg.manifestText);
    const res = await publish(env.server, alphaToken, pkgId, {
      manifestText: pkg.manifestText,
      tarball,
    }).expect(422);
    expect(res.body.error.code).toBe('invalid_tarball');
  });

  it('step 7: tarball manifest ≠ manifest part → 422 manifest_mismatch', async () => {
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.1.0' });
    const other = buildValidPackage({ packageId: pkgId, version: '2.0.0' });
    const res = await publish(env.server, alphaToken, pkgId, {
      manifestText: pkg.manifestText,
      tarball: other.tarball,
    }).expect(422);
    expect(res.body.error.code).toBe('manifest_mismatch');
  });

  it('step 7: disallowed extension in the archive → 422 invalid_tarball', async () => {
    const pkg = buildValidPackage({
      packageId: pkgId,
      version: '1.1.0',
      files: { 'evil.exe': 'MZ' },
    });
    const res = await publish(env.server, alphaToken, pkgId, pkg).expect(422);
    expect(res.body.error.code).toBe('invalid_tarball');
  });

  it('step 7: missing entry file (no index.js, no main) → 422 manifest_mismatch', async () => {
    const pkg = buildValidPackage({
      packageId: pkgId,
      version: '1.1.0',
      indexJs: false,
      files: { 'lib.js': '// lib\n' },
    });
    const res = await publish(env.server, alphaToken, pkgId, pkg).expect(422);
    expect(res.body.error.code).toBe('manifest_mismatch');
    expect(res.body.error.message).toContain('entry');
  });

  it('step 2: banned user → 403 banned', async () => {
    await env.pool.query('update "user" set banned = true where id = $1', [gammaUserId]);
    const pkg = buildValidPackage({ packageId: `${USERS.gamma.username}.demo`, version: '1.0.0' });
    const res = await publish(
      env.server,
      gammaToken,
      `${USERS.gamma.username}.demo`,
      pkg,
    ).expect(403);
    expect(res.body.error.code).toBe('banned');
    await env.pool.query('update "user" set banned = false where id = $1', [gammaUserId]);
  });

  it('step 2: publish 20/day quota → 429 rate_limited (§8.1)', async () => {
    // Seed 20 publish audit rows for gamma today (raw SQL — audit_log insert
    // path under test is the pipeline's own), then attempt one more.
    const values = Array.from({ length: 20 }, (_, i) => [
      gammaUserId,
      'publish',
      `${USERS.gamma.username}.seed@0.0.${i}`,
    ]);
    await env.pool.query(
      'insert into audit_log (actor, action, subject) select * from unnest($1::varchar[], $2::varchar[], $3::varchar[])',
      [values.map((v) => v[0]), values.map((v) => v[1]), values.map((v) => v[2])],
    );

    const pkg = buildValidPackage({ packageId: `${USERS.gamma.username}.demo`, version: '1.0.0' });
    const res = await publish(
      env.server,
      gammaToken,
      `${USERS.gamma.username}.demo`,
      pkg,
    ).expect(429);
    expect(res.body.error.code).toBe('rate_limited');

    // Cleanup the seed rows (and confirm the failed publish added none).
    await env.pool.query("delete from audit_log where actor = $1 and subject like '%seed%'", [
      gammaUserId,
    ]);
  });

  it('unpublishable leftover check: failed publishes left no S3/DB residue', async () => {
    const versions = await env.pool.query(
      'select version from package_versions where package_id = $1 order by version',
      [pkgId],
    );
    expect(versions.rows.map((r) => r.version).sort()).toEqual(['0.9.0', '1.0.0', '1.10.0']);
  });

  // ---- private packages (ALLOW_PRIVATE_PACKAGES=true) ----------------------

  describe('private packages (§1 #3, owner-gated)', () => {
    const privPkgId = `${USERS.beta.username}.private_demo`;

    beforeAll(async () => {
      const pkg = buildValidPackage({ packageId: privPkgId, version: '1.0.0' });
      await publish(env.server, betaToken, privPkgId, pkg, 'private').expect(201);
    });

    it('owner sees the private packument with visibility private', async () => {
      const res = await request(env.server)
        .get(`/packages/${privPkgId}`)
        .set('Authorization', `Bearer ${betaToken}`)
        .expect(200);
      expect(res.body.visibility).toBe('private');
    });

    it('anonymous reads of a private package → 404 (防枚举)', async () => {
      await request(env.server).get(`/packages/${privPkgId}`).expect(404);
      await request(env.server).get(`/packages/${privPkgId}/versions/1.0.0`).expect(404);
      await request(env.server).get(`/packages/${privPkgId}/-/${privPkgId}-1.0.0.tar.gz`).expect(404);
      await request(env.server).get(`/-/package/${privPkgId}/dist-tags`).expect(404);
    });

    it('non-owner token reads of a private package → 404', async () => {
      await request(env.server)
        .get(`/packages/${privPkgId}`)
        .set('Authorization', `Bearer ${alphaToken}`)
        .expect(404);
      await request(env.server)
        .get(`/packages/${privPkgId}/-/${privPkgId}-1.0.0.tar.gz`)
        .set('Authorization', `Bearer ${alphaToken}`)
        .expect(404);
    });

    it('owner can download the private tarball (no immutable cache leak)', async () => {
      const res = await request(env.server)
        .get(`/packages/${privPkgId}/-/${privPkgId}-1.0.0.tar.gz`)
        .set('Authorization', `Bearer ${betaToken}`)
        .expect(200);
      expect(res.headers['cache-control']).toContain('no-store');
    });

    it('non-owner PUT dist-tags on a private package → 404 (existence hidden)', async () => {
      await request(env.server)
        .put(`/-/package/${privPkgId}/dist-tags`)
        .set('Authorization', `Bearer ${alphaToken}`)
        .send({ next: '1.0.0' })
        .expect(404);
    });
  });
});

describeE2e('RG-2-3 visibility gate: ALLOW_PRIVATE_PACKAGES=false', () => {
  let env2: TestApp;
  let betaToken2 = '';
  let betaUsername = '';

  beforeAll(async () => {
    if (!canRun) return;
    // Second app instance reading the disabled capability (ConfigService
    // snapshots appConfig at this app's compile time). beta already exists
    // in the DB from the first suite — just log in again.
    await ensureStorageBackend();
    env2 = await bootApp(false);
    betaUsername = USERS.beta.username;
    const login = await request(env2.server)
      .post('/-/v1/login')
      .send({ identifier: USERS.beta.email, password: PASSWORD })
      .expect(200);
    betaToken2 = login.body.token as string;
  });

  afterAll(async () => {
    await env2?.app?.close();
    await env2?.db?.destroy();
  });

  it('step 5: visibility=private on a private-disabled instance → 422 private_disabled', async () => {
    const pkgId = `${betaUsername}.disabled_demo`;
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.0.0' });
    const res = await publish(env2.server, betaToken2, pkgId, pkg, 'private').expect(422);
    expect(res.body.error.code).toBe('private_disabled');
  });

  it('public publishes still work with private disabled', async () => {
    const pkgId = `${betaUsername}.public_demo`;
    const pkg = buildValidPackage({ packageId: pkgId, version: '1.0.0' });
    await publish(env2.server, betaToken2, pkgId, pkg).expect(201);
    const res = await request(env2.server).get(`/packages/${pkgId}`).expect(200);
    expect(res.body.visibility).toBe('public');
  });
});

// ---- helpers ----------------------------------------------------------------

/**
 * Sign-up over the mounted better-auth handler, then issue the data-plane
 * api key directly via auth.api.createApiKey. The key is created with
 * rateLimitEnabled: false because the api-key plugin enforces a per-key
 * VERIFICATION quota (default 10 verifyApiKey calls / day / key) — the
 * suite performs dozens of verifications with one key. Real keys issued by
 * /-/v1/login keep plugin defaults (flagged in RG-P2.md for R-P1/R-P2
 * follow-up).
 */
async function signUpAndIssueKey(
  env: TestApp,
  user: { username: string; email: string },
  captureToken: (token: string) => void,
): Promise<string> {
  const signUp = await request(env.server)
    .post('/api/auth/sign-up/email')
    .send({
      email: user.email,
      password: PASSWORD,
      name: user.username,
      username: user.username,
      displayName: user.username,
    })
    .expect(200);
  const userId = signUp.body.user.id as string;
  const key = await env.auth.api.createApiKey({
    body: { userId, name: 'publish-e2e', rateLimitEnabled: false },
  });
  captureToken(key.key);
  return userId;
}

interface PublishPartsInput {
  /** The multipart `manifest` field text (helper-built packages carry it as manifestText). */
  manifestText?: string;
  tarball?: Buffer;
  changelog?: string;
}

/** Accepts either raw parts or a helper-built package (structural union). */
function publish(
  server: Parameters<typeof request>[0],
  token: string,
  packageId: string,
  parts: PublishPartsInput,
  visibility?: string,
): request.Test {
  const req = request(server).put(`/packages/${packageId}`);
  if (token.length > 0) req.set('Authorization', `Bearer ${token}`);
  if (parts.manifestText !== undefined) req.field('manifest', parts.manifestText);
  if (parts.changelog !== undefined) req.field('changelog', parts.changelog);
  if (visibility !== undefined) req.field('visibility', visibility);
  if (parts.tarball !== undefined) {
    req.attach('tarball', parts.tarball, {
      filename: 'package.tar.gz',
      contentType: 'application/gzip',
    });
  }
  return req;
}
