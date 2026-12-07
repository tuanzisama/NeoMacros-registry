/**
 * RG-3-2 e2e — governance over HTTP (§8): deprecate / unpublish / report.
 *
 * Rules covered (one test per rule per the phase plan):
 *   deprecate   — per-version message, "all" (package-level too), un-deprecate
 *                 (message null), card/packument reflection, owner/401/403,
 *                 unknown versions 422, malformed body 400, audit rows
 *   unpublish   — owner within 72h (200, marker + 404 reads, latest
 *                 recompute), 72h boundary via SQL time shift (409
 *                 unpublished_window), depended_on 409 for dependencies AND
 *                 services ranges (semver.satisfies), dependents withdrawn →
 *                 allowed, last-version tombstone (dist-tags cleared,
 *                 unpublishedAt markers, search gone, name not released:
 *                 same (id,version) republish 409; owner revival with a NEW
 *                 version), admin bypass via /packages and /admin routes,
 *                 admin strong delete still depended_on-protected
 *   report      — anonymous 201 + row (reporter null), target checks, 429
 *                 5/day/IP against a dedicated app instance
 *
 * Gates: DATABASE_URL + ESM-capable runtime; S3 stub fallback as in R-P2.
 */
import vm from 'node:vm';
import { Kysely, PostgresDialect } from 'kysely';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { TestingModule } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { AppAuth } from '../src/modules/auth/auth';
import { buildValidPackage } from './helpers/build-tarball';

const DATABASE_URL = process.env.DATABASE_URL?.trim() ?? '';

const vmWithModules = vm as typeof vm & {
  SourceTextModule?: { prototype: { hasAsyncGraph?: unknown } };
};
const canRequireEsm =
  typeof vmWithModules.SourceTextModule === 'function' &&
  typeof vmWithModules.SourceTextModule.prototype.hasAsyncGraph === 'function';
const canRun = DATABASE_URL.length > 0 && canRequireEsm;
const describeE2e: jest.Describe = canRun ? describe : describe.skip;

const stubPath = './helpers/s3-stub';

type TestApp = {
  app: NestExpressApplication;
  moduleRef: TestingModule;
  server: Parameters<typeof request>[0];
  pool: Pool;
  db: Kysely<unknown>;
  auth: AppAuth;
};

async function bootApp(): Promise<TestApp> {
  process.env.BETTER_AUTH_SECRET ||= 'e2e-governance-secret-0123456789abcdef-012345';
  process.env.BETTER_AUTH_URL ||= 'http://127.0.0.1:3000';
  process.env.ALLOW_PRIVATE_PACKAGES = 'true';
  process.env.MAX_TARBALL_MB ||= '10';
  process.env.MAX_FILES ||= '200';
  process.env.MAX_DEPENDENCIES ||= '32';
  process.env.REGISTRY_NAME ||= 'Governance E2E Registry';

  const { Test } = await import('@nestjs/testing');
  // Relative specifiers ride variables (as in publish.e2e-spec): TS nodenext
  // would demand ".js" spellings on literal dynamic imports, while jest wants
  // extensionless runtime resolution.
  const appModulePath = '../src/app.module';
  const migratePath = '../src/db/migrate';
  const authPath = '../src/modules/auth/auth';
  const mountPath = '../src/modules/auth/mount';
  const tablesPath = './auth-tables';
  const { AppModule } = (await import(appModulePath)) as typeof import('../src/app.module.js');
  const { migrateToLatest } = (await import(migratePath)) as typeof import('../src/db/migrate.js');
  const { AUTH } = (await import(authPath)) as typeof import('../src/modules/auth/auth.js');
  const { mountBetterAuth } = (await import(mountPath)) as typeof import(
    '../src/modules/auth/mount.js'
  );
  const tables = (await import(tablesPath)) as typeof import('./auth-tables.js');

  const pool = new Pool({ connectionString: DATABASE_URL, max: 5 });
  const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
  await migrateToLatest(db);
  await tables.ensureAuthTables(db, {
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

  return { app, moduleRef, server: app.getHttpServer(), pool, db, auth };
}

const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const ALPHA = { username: `gov${suffix}`, email: `gov${suffix}@example.test` };
const BETA = { username: `gvb${suffix}`, email: `gvb${suffix}@example.test` };
const ADMIN = { username: `gva${suffix}`, email: `gva${suffix}@example.test` };
const PASSWORD = 'Sup3rGovernancePass!';

// alpha's packages
const GOV_PKG = `${ALPHA.username}.gov_pkg`; // deprecate suite {1.0.0, 1.1.0}
const BASIC = `${ALPHA.username}.basic`; // unpublish basics {0.9.0, 1.0.0}
const DEP_TARGET = `${ALPHA.username}.deptarget`; // depended_on {1.0.0, 2.0.0}
const SVC_TARGET = `${ALPHA.username}.svctarget`; // depended_on via services {1.0.0}
const SINGLE = `${ALPHA.username}.single_pkg`; // tombstone {2.0.0}
const OLD_PKG = `${ALPHA.username}.old_pkg`; // 72h window {1.0.0}
const OLD_ADMIN = `${ALPHA.username}.old_admin`; // admin route {1.0.0}
const KEPT = `${ALPHA.username}.kept`; // admin delete blocked by dependent {1.0.0}
// beta's dependents
const DEP_DEP = `${BETA.username}.dep_dependent`; // dependencies: DEP_TARGET ^1.0.0
const DEP_SVC = `${BETA.username}.svc_dependent`; // services: SVC_TARGET *
const DEP_KEPT = `${BETA.username}.kept_dependent`; // dependencies: KEPT ^1.0.0

let storageStub: import('./helpers/s3-stub.js').S3Stub | null = null;

async function ensureStorageBackend(): Promise<void> {
  if (process.env.S3_ENDPOINT?.trim()) return;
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

describeE2e('RG-3-2 governance (§8)', () => {
  let env: TestApp;
  let alphaToken = '';
  let betaToken = '';
  let adminToken = '';

  const deprecate = (
    token: string,
    packageId: string,
    body: Record<string, unknown>,
  ): request.Test =>
    request(env.server)
      .post(`/-/package/${packageId}/deprecate`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const del = (token: string, packageId: string, version: string): request.Test =>
    request(env.server)
      .delete(`/packages/${packageId}/versions/${version}`)
      .set('Authorization', `Bearer ${token}`);

  const adminDel = (token: string, packageId: string, version: string): request.Test =>
    request(env.server)
      .delete(`/admin/packages/${packageId}/versions/${version}`)
      .set('Authorization', `Bearer ${token}`);

  const packument = async (packageId: number | string): Promise<Record<string, unknown>> =>
    (await request(env.server).get(`/packages/${packageId}`).expect(200)).body;

  const auditRows = async (subject: string): Promise<{ action: string; detail: unknown }[]> =>
    (await env.pool.query(
      `SELECT action, detail FROM audit_log WHERE subject = $1 ORDER BY id`,
      [subject],
    )).rows;

  beforeAll(async () => {
    if (!canRun) return;
    await ensureStorageBackend();
    env = await bootApp();

    const signUp = async (
      user: { username: string; email: string },
      role?: 'admin',
    ): Promise<string> => {
      const res = await request(env.server)
        .post('/api/auth/sign-up/email')
        .send({
          email: user.email,
          password: PASSWORD,
          name: user.username,
          username: user.username,
          displayName: user.username,
        })
        .expect(200);
      if (role === 'admin') {
        await env.pool.query(`UPDATE "user" SET role = 'admin' WHERE id = $1`, [res.body.user.id]);
      }
      const key = await env.auth.api.createApiKey({
        body: { userId: res.body.user.id, name: 'governance-e2e', rateLimitEnabled: false },
      });
      return key.key;
    };
    alphaToken = await signUp(ALPHA);
    betaToken = await signUp(BETA);
    adminToken = await signUp(ADMIN, 'admin');

    const publish = async (
      token: string,
      packageId: string,
      overrides: Record<string, unknown> = {},
    ): Promise<void> => {
      const pkg = buildValidPackage({ packageId, version: String(overrides.version ?? '1.0.0'), manifestOverrides: overrides });
      await request(env.server)
        .put(`/packages/${packageId}`)
        .set('Authorization', `Bearer ${token}`)
        .field('manifest', pkg.manifestText)
        .attach('tarball', pkg.tarball, { filename: 'p.tar.gz', contentType: 'application/gzip' })
        .expect(201);
    };

    await publish(alphaToken, GOV_PKG, { version: '1.0.0' });
    await publish(alphaToken, GOV_PKG, { version: '1.1.0' });
    await publish(alphaToken, BASIC, { version: '0.9.0' });
    await publish(alphaToken, BASIC, { version: '1.0.0' });
    await publish(alphaToken, DEP_TARGET, { version: '1.0.0' });
    await publish(alphaToken, DEP_TARGET, { version: '2.0.0' });
    await publish(alphaToken, SVC_TARGET, { version: '1.0.0' });
    await publish(alphaToken, SINGLE, { version: '2.0.0' });
    await publish(alphaToken, OLD_PKG, { version: '1.0.0' });
    await publish(alphaToken, OLD_ADMIN, { version: '1.0.0' });
    await publish(alphaToken, KEPT, { version: '1.0.0' });
    await publish(betaToken, DEP_DEP, { dependencies: { [DEP_TARGET]: '^1.0.0' } });
    await publish(betaToken, DEP_SVC, { services: { [SVC_TARGET]: '*' } });
    await publish(betaToken, DEP_KEPT, { dependencies: { [KEPT]: '^1.0.0' } });
  }, 30_000);


  afterAll(async () => {
    await env?.app?.close();
    await env?.db?.destroy();
  }, 30_000);


  // ---- deprecate (§8.3) -------------------------------------------------------

  it('owner deprecates a specific version; packument reflects the message', async () => {
    const res = await deprecate(alphaToken, GOV_PKG, {
      versions: ['1.0.0'],
      message: 'vulnerable — use 1.1.0',
    }).expect(200);
    expect(res.body).toEqual({ id: GOV_PKG, versions: ['1.0.0'], message: 'vulnerable — use 1.1.0' });

    const doc = await packument(GOV_PKG);
    expect(
      (doc.versions as Record<string, { deprecated: string | null }>)['1.0.0']!.deprecated,
    ).toBe('vulnerable — use 1.1.0');
    expect(
      (doc.versions as Record<string, { deprecated: string | null }>)['1.1.0']!.deprecated,
    ).toBeNull();
  });

  it('the search card deprecated field mirrors the LATEST version only', async () => {
    const cardOf = async (): Promise<Record<string, unknown>> =>
      (await request(env.server)
        .get(`/-/v1/search?author=${ALPHA.username}&size=100`)
        .expect(200)).body.objects.find(
        (o: { package: { id: string } }) => o.package.id === GOV_PKG,
      ).package;

    // latest is 1.1.0 (not deprecated) → card.deprecated null
    let card = await cardOf();
    expect(card.deprecated).toBeNull();

    await deprecate(alphaToken, GOV_PKG, { versions: ['1.1.0'], message: 'superseded' }).expect(200);
    card = await cardOf();
    expect(card.deprecated).toBe('superseded');
  });

  it('"all" deprecates every version plus the package-level message (me/packages)', async () => {
    await deprecate(alphaToken, GOV_PKG, { versions: 'all', message: 'entire package retired' }).expect(200);
    const doc = await packument(GOV_PKG);
    for (const version of Object.values(doc.versions as Record<string, { deprecated: string | null }>)) {
      expect(version.deprecated).toBe('entire package retired');
    }

    const mine = (await request(env.server)
      .get('/-/v1/me/packages')
      .set('Authorization', `Bearer ${alphaToken}`)
      .expect(200)).body.find((p: { id: string }) => p.id === GOV_PKG);
    expect(mine.deprecatedMessage).toBe('entire package retired');
  });

  it('message null un-deprecates (§8.3 取消弃用)', async () => {
    await deprecate(alphaToken, GOV_PKG, { versions: 'all', message: null }).expect(200);
    const doc = await packument(GOV_PKG);
    for (const version of Object.values(doc.versions as Record<string, { deprecated: string | null }>)) {
      expect(version.deprecated).toBeNull();
    }
  });

  it('deprecate authorization: 401 anonymous · 403 non-owner namespace', async () => {
    const anon = await request(env.server)
      .post(`/-/package/${GOV_PKG}/deprecate`)
      .send({ versions: 'all', message: 'x' })
      .expect(401);
    expect(anon.body.error.code).toBe('unauthorized');

    const stranger = await deprecate(betaToken, GOV_PKG, { versions: 'all', message: 'x' }).expect(403);
    expect(stranger.body.error.code).toBe('namespace_mismatch');
  });

  it('deprecate payload validation: 400 malformed · 422 unknown versions · 400 long message', async () => {
    const malformed = await deprecate(alphaToken, GOV_PKG, { message: 'no versions key' }).expect(400);
    expect(malformed.body.error.code).toBe('invalid_request');

    const unknown = await deprecate(alphaToken, GOV_PKG, { versions: ['9.9.9'], message: 'x' }).expect(422);
    expect(unknown.body.error.code).toBe('invalid_versions');
    expect(unknown.body.error.detail.issues).toHaveLength(1);

    const long = await deprecate(alphaToken, GOV_PKG, { versions: ['1.0.0'], message: 'x'.repeat(1001) }).expect(400);
    expect(long.body.error.code).toBe('invalid_request');
  });

  it('deprecate lands in audit_log (§8.4)', async () => {
    const rows = await auditRows(GOV_PKG);
    expect(rows.some((r) => r.action === 'deprecate')).toBe(true);
  });

  // ---- unpublish basics (§8.2) -------------------------------------------------

  it('owner unpublishes within 72h: marker in packument, version/tarball 404, dist-tags intact', async () => {
    const res = await del(alphaToken, BASIC, '1.0.0').expect(200);
    expect(res.body).toMatchObject({ id: BASIC, version: '1.0.0', packageTombstoned: false });
    expect(typeof res.body.unpublishedAt).toBe('string');

    const doc = await packument(BASIC);
    const versions = doc.versions as Record<string, { unpublishedAt?: string; dist: unknown }>;
    expect(versions['1.0.0']!.unpublishedAt).toBe(res.body.unpublishedAt);
    // dist stays intact so strict parsers keep working.
    expect(versions['1.0.0']!.dist).toBeDefined();
    expect(doc['dist-tags']).toEqual({ latest: '0.9.0' });

    await request(env.server).get(`/packages/${BASIC}/versions/1.0.0`).expect(404);
    await request(env.server).get(`/packages/${BASIC}/-/${BASIC}-1.0.0.tar.gz`).expect(404);
  });

  it('latest tag recomputes to the highest remaining live version (§7.3 step 9 rule)', async () => {
    // Covered implicitly above (latest moved 1.0.0 → 0.9.0); assert again via packument.
    const doc = await packument(BASIC);
    expect(doc['dist-tags']).toEqual({ latest: '0.9.0' });
  });

  it('non-owner DELETE is 403 namespace_mismatch; unknown version is 404', async () => {
    const stranger = await del(betaToken, BASIC, '0.9.0').expect(403);
    expect(stranger.body.error.code).toBe('namespace_mismatch');

    const missing = await del(alphaToken, BASIC, '9.9.9').expect(404);
    expect(missing.body.error.code).toBe('not_found');

    const again = await del(alphaToken, BASIC, '1.0.0').expect(404);
    expect(again.body.error.code).toBe('not_found'); // already unpublished
  });

  it('unpublish past the 72h window is 409 unpublished_window (detail carries publishedAt)', async () => {
    await env.pool.query(
      `UPDATE package_versions SET published_at = now() - interval '73 hours'
       WHERE package_id = $1 AND version = '1.0.0'`,
      [OLD_PKG],
    );
    const res = await del(alphaToken, OLD_PKG, '1.0.0').expect(409);
    expect(res.body.error.code).toBe('unpublished_window');
    expect(res.body.error.detail.windowHours).toBe(72);
    expect(typeof res.body.error.detail.publishedAt).toBe('string');
  });

  it('admin bypasses the window via DELETE /packages/:id/versions/:version (audit admin=true)', async () => {
    const res = await del(adminToken, OLD_PKG, '1.0.0').expect(200);
    expect(res.body.packageTombstoned).toBe(true); // it was the only version
    const rows = await auditRows(`${OLD_PKG}@1.0.0`);
    expect(rows[rows.length - 1]).toMatchObject({ action: 'unpublish' });
    expect((rows[rows.length - 1]!.detail as { admin: boolean }).admin).toBe(true);
  });

  it('admin strong delete works via /admin/packages/:id/versions/:version too', async () => {
    await env.pool.query(
      `UPDATE package_versions SET published_at = now() - interval '100 hours'
       WHERE package_id = $1 AND version = '1.0.0'`,
      [OLD_ADMIN],
    );
    const res = await adminDel(adminToken, OLD_ADMIN, '1.0.0').expect(200);
    expect(res.body.id).toBe(OLD_ADMIN);
  });

  // ---- depended_on (§8.2 依赖保护) ------------------------------------------------

  it('a dependencies range hitting the version → 409 depended_on with dependents[]', async () => {
    const res = await del(alphaToken, DEP_TARGET, '1.0.0').expect(409);
    expect(res.body.error.code).toBe('depended_on');
    expect(res.body.error.detail.dependents).toEqual([
      { packageId: DEP_DEP, version: '1.0.0', range: '^1.0.0', via: 'dependencies' },
    ]);
  });

  it('a non-matching range does NOT block (semver.satisfies decides)', async () => {
    const res = await del(alphaToken, DEP_TARGET, '2.0.0').expect(200);
    expect(res.body.packageTombstoned).toBe(false);
  });

  it('a services range hitting the version → 409 depended_on (via: services)', async () => {
    const res = await del(alphaToken, SVC_TARGET, '1.0.0').expect(409);
    expect(res.body.error.code).toBe('depended_on');
    expect(res.body.error.detail.dependents).toEqual([
      { packageId: DEP_SVC, version: '1.0.0', range: '*', via: 'services' },
    ]);
  });

  it('withdrawing the dependent unblocks the target', async () => {
    await del(betaToken, DEP_DEP, '1.0.0').expect(200);
    await del(betaToken, DEP_SVC, '1.0.0').expect(200);
    await del(alphaToken, DEP_TARGET, '1.0.0').expect(200);
    await del(alphaToken, SVC_TARGET, '1.0.0').expect(200);
  });

  it('admin strong delete is STILL depended_on-protected (no 72h bypass on that rule)', async () => {
    await env.pool.query(
      `UPDATE package_versions SET published_at = now() - interval '200 hours'
       WHERE package_id = $1 AND version = '1.0.0'`,
      [KEPT],
    );
    const res = await adminDel(adminToken, KEPT, '1.0.0').expect(409);
    expect(res.body.error.code).toBe('depended_on');
    expect(res.body.error.detail.dependents[0].packageId).toBe(DEP_KEPT);
  });

  // ---- tombstone (§8.2 整包下架) ----------------------------------------------------

  it('withdrawing the last version tombstones the package (dist-tags cleared, markers kept)', async () => {
    const res = await del(alphaToken, SINGLE, '2.0.0').expect(200);
    expect(res.body.packageTombstoned).toBe(true);

    const doc = await packument(SINGLE);
    expect(doc['dist-tags']).toEqual({});
    const versions = doc.versions as Record<string, { unpublishedAt?: string }>;
    expect(typeof versions['2.0.0']!.unpublishedAt).toBe('string');

    // Search no longer surfaces it; author page neither.
    const found = (await request(env.server).get('/-/v1/search?size=100').expect(200)).body;
    expect(found.objects.map((o: { package: { id: string } }) => o.package.id)).not.toContain(SINGLE);

    // me/packages shows the tombstone (owner view, canUnpublish false).
    const mine = (await request(env.server)
      .get('/-/v1/me/packages')
      .set('Authorization', `Bearer ${alphaToken}`)
      .expect(200)).body.find((p: { id: string }) => p.id === SINGLE);
    expect(typeof mine.unpublishedAt).toBe('string');
    expect(mine.versions[0].canUnpublish).toBe(false);
    expect(mine['dist-tags']).toEqual({});

    // Tombstoned versions cannot become latest: no regression on other packages.
    expect((await auditRows(`${SINGLE}@2.0.0`)).slice(-1)[0]).toMatchObject({ action: 'unpublish' });
  });

  it('the name is never released: same (id, version) republish stays 409', async () => {
    const pkg = buildValidPackage({ packageId: SINGLE, version: '2.0.0' });
    const res = await request(env.server)
      .put(`/packages/${SINGLE}`)
      .set('Authorization', `Bearer ${alphaToken}`)
      .field('manifest', pkg.manifestText)
      .attach('tarball', pkg.tarball, { filename: 'p.tar.gz', contentType: 'application/gzip' })
      .expect(409);
    expect(res.body.error.code).toBe('version_conflict');
  });

  it('the namespace owner revives with a NEW version: tombstone lifts, latest restored', async () => {
    const pkg = buildValidPackage({ packageId: SINGLE, version: '3.0.0' });
    await request(env.server)
      .put(`/packages/${SINGLE}`)
      .set('Authorization', `Bearer ${alphaToken}`)
      .field('manifest', pkg.manifestText)
      .attach('tarball', pkg.tarball, { filename: 'p.tar.gz', contentType: 'application/gzip' })
      .expect(201);

    const doc = await packument(SINGLE);
    expect(doc['dist-tags']).toEqual({ latest: '3.0.0' });
    expect(Object.keys(doc.versions as Record<string, unknown>).sort()).toEqual(['2.0.0', '3.0.0']);

    const found = (await request(env.server)
      .get(`/-/v1/search?author=${ALPHA.username}&size=100`)
      .expect(200)).body;
    expect(found.objects.map((o: { package: { id: string } }) => o.package.id)).toContain(SINGLE);
  });

  it('unpublish writes audit rows with tombstone/admin details (§8.4)', async () => {
    // The subject id@version carries BOTH the original publish row and the
    // unpublish row (§8.4 covers publish too) — owner path expects
    // {admin: false, tombstone: false} on the unpublish entry.
    const rows = await auditRows(`${BASIC}@1.0.0`);
    expect(rows.map((r) => r.action)).toEqual(['publish', 'unpublish']);
    const unpublish = rows[rows.length - 1]!;
    expect((unpublish.detail as { tombstone: boolean }).tombstone).toBe(false);
    expect((unpublish.detail as { admin: boolean }).admin).toBe(false);
    expect((unpublish.detail as { dependentsChecked: number }).dependentsChecked).toBe(0);
  });

  // ---- report (§8.4) -------------------------------------------------------------

  it('anonymous report lands open with reporter null; validation and 404s hold', async () => {
    const ok = await request(env.server)
      .post('/-/v1/report')
      .send({ packageId: GOV_PKG, reason: 'malicious code', detail: 'steals tokens' })
      .expect(201);
    expect(ok.body).toMatchObject({ packageId: GOV_PKG, status: 'open' });
    expect(typeof ok.body.id).toBe('string');

    const row = (await env.pool.query(`SELECT reporter, status FROM reports WHERE id = $1`, [ok.body.id]))
      .rows[0];
    expect(row.reporter).toBeNull();
    expect(row.status).toBe('open');

    const missing = await request(env.server)
      .post('/-/v1/report')
      .send({ packageId: 'nobody.missing', reason: 'x' })
      .expect(404);
    expect(missing.body.error.code).toBe('not_found');

    const badId = await request(env.server)
      .post('/-/v1/report')
      .send({ packageId: 'NotAnId', reason: 'x' })
      .expect(400);
    expect(badId.body.error.code).toBe('invalid_request');

    const noReason = await request(env.server)
      .post('/-/v1/report')
      .send({ packageId: GOV_PKG, reason: '' })
      .expect(400);
    expect(noReason.body.error.code).toBe('invalid_request');
  });
});

/**
 * Report rate limit (§8.1: 5/day/IP) — dedicated app instance (fresh
 * in-memory throttler store), so the shared suite's reports never interfere.
 */
describeE2e('RG-3-2 report rate limit (5/day/IP, §8.1)', () => {
  let env: TestApp;
  let token = '';
  let target = '';

  beforeAll(async () => {
    if (!canRun) return;
    await ensureStorageBackend();
    env = await bootApp();

    const username = `gvr${suffix}`;
    const res = await request(env.server)
      .post('/api/auth/sign-up/email')
      .send({
        email: `gvr${suffix}@example.test`,
        password: PASSWORD,
        name: username,
        username,
        displayName: username,
      })
      .expect(200);
    token = (await env.auth.api.createApiKey({
      body: { userId: res.body.user.id, name: 'report-throttle', rateLimitEnabled: false },
    })).key;

    target = `${username}.target`;
    const pkg = buildValidPackage({ packageId: target, version: '1.0.0' });
    await request(env.server)
      .put(`/packages/${target}`)
      .set('Authorization', `Bearer ${token}`)
      .field('manifest', pkg.manifestText)
      .attach('tarball', pkg.tarball, { filename: 'p.tar.gz', contentType: 'application/gzip' })
      .expect(201);
  }, 30_000);


  afterAll(async () => {
    await env?.app?.close();
    await env?.db?.destroy();
  });

  it('5 reports per day per IP: the 6th is 429 rate_limited', async () => {
    for (let i = 0; i < 5; i++) {
      await request(env.server)
        .post('/-/v1/report')
        .send({ packageId: target, reason: `issue ${i}` })
        .expect(201);
    }
    const blocked = await request(env.server)
      .post('/-/v1/report')
      .send({ packageId: target, reason: 'one too many' })
      .expect(429);
    expect(blocked.body).toEqual({
      error: { code: 'rate_limited', message: 'Too many requests, retry later' },
    });
  }, 60_000);
});
