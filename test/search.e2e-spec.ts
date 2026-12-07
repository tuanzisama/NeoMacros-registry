/**
 * RG-3-1 e2e — discovery endpoints over HTTP (§7.1):
 *   GET /-/v1/search                        (four sorts, filters, pagination,
 *                                           mod-contract card shape, throttle
 *                                           header behaviour, private leak)
 *   GET /users/:username/packages           (namespace author page)
 *   GET /-/v1/me/packages                   (Bearer, private included)
 *   GET /-/v1/downloads/point/last-week/:id (downloads_daily 7-day sum)
 *
 * Determinism: publish-time created_at/updated_at and downloads_total are
 * rewritten with DISTINCT values via SQL after publishing so the four sorts
 * never depend on request timing. Real tarball downloads (DownloadCounter
 * flush) drive the downloads_daily sums for the point endpoint.
 *
 * Gates: DATABASE_URL + ESM-capable jest runtime (see publish.e2e-spec);
 * S3 falls back to the in-process stub behind the same AWS SDK code path.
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
if (DATABASE_URL.length > 0 && !canRequireEsm) {
  console.warn(
    '[search.e2e] DATABASE_URL set but the jest runtime cannot require ESM deps. ' +
      'Re-run with NODE_OPTIONS=--experimental-vm-modules (Node >= 24.9); skipping for now.',
  );
}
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
  process.env.BETTER_AUTH_SECRET ||= 'e2e-search-secret-0123456789abcdef-0123456789';
  process.env.BETTER_AUTH_URL ||= 'http://127.0.0.1:3000';
  process.env.ALLOW_PRIVATE_PACKAGES = 'true';
  process.env.MAX_TARBALL_MB ||= '10';
  process.env.MAX_FILES ||= '200';
  process.env.MAX_DEPENDENCIES ||= '32';
  process.env.REGISTRY_NAME ||= 'Search E2E Registry';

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
const ALPHA = { username: `sea${suffix}`, email: `sea${suffix}@example.test` };
const BETA = { username: `seb${suffix}`, email: `seb${suffix}@example.test` };
const PASSWORD = 'Sup3rSearchPass!';

const ALPHA_HUD = `${ALPHA.username}.hud_widget`;
const ALPHA_COORDS = `${ALPHA.username}.coords_panel`;
const ALPHA_LONE = `${ALPHA.username}.lone_star`;
const BETA_PRIV = `${BETA.username}.priv_probe`;
const BETA_LIB = `${BETA.username}.otherlib`;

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

function search(server: Parameters<typeof request>[0], qs: string): request.Test {
  return request(server).get(`/-/v1/search${qs}`);
}

describeE2e('RG-3-1 discovery endpoints (§7.1)', () => {
  let env: TestApp;
  let alphaToken = '';
  let betaToken = '';
  let flushDownloads: () => Promise<void>;

  const idsOf = (page: { objects: { package: { id: string } }[] }): string[] =>
    page.objects.map((o) => o.package.id);

  beforeAll(async () => {
    if (!canRun) return;
    await ensureStorageBackend();
    env = await bootApp();

    const signUp = async (user: { username: string; email: string }): Promise<string> => {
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
      const key = await env.auth.api.createApiKey({
        body: { userId: res.body.user.id, name: 'search-e2e', rateLimitEnabled: false },
      });
      return key.key;
    };
    alphaToken = await signUp(ALPHA);
    betaToken = await signUp(BETA);

    const publish = async (
      token: string,
      packageId: string,
      overrides: Record<string, unknown>,
      visibility?: string,
    ): Promise<void> => {
      const pkg = buildValidPackage({ packageId, version: '1.0.0', manifestOverrides: overrides });
      const req = request(env.server)
        .put(`/packages/${packageId}`)
        .set('Authorization', `Bearer ${token}`)
        .field('manifest', pkg.manifestText);
      if (visibility !== undefined) req.field('visibility', visibility);
      await req
        .attach('tarball', pkg.tarball, { filename: 'p.tar.gz', contentType: 'application/gzip' })
        .expect(201);
    };

    // alpha.hud_widget   — keyword `hud`, description mentions HUD overlay
    // alpha.coords_panel — Chinese description/keyword (坐标), keyword `coords`
    // alpha.lone_star    — unrelated filler for sort/pagination depth
    // beta.otherlib      — another namespace
    // beta.priv_probe    — private, must never surface
    await publish(alphaToken, ALPHA_HUD, {
      description: 'HUD overlay for the NeoMacros HUD',
      keywords: ['hud', 'overlay'],
    });
    await publish(alphaToken, ALPHA_COORDS, {
      description: '坐标 HUD，按 J 开关',
      keywords: ['coords', '坐标'],
    });
    await publish(alphaToken, ALPHA_LONE, {
      description: 'Completely unrelated package about stars',
      keywords: ['stars'],
    });
    await publish(betaToken, BETA_LIB, {
      description: 'beta library mentioning HUD once',
      keywords: ['lib'],
    });
    await publish(betaToken, BETA_PRIV, {
      description: 'private probe package',
      keywords: ['secret'],
    }, 'private');

    // Deterministic ranking inputs (independent of request timing).
    //   downloads: hud_widget(500) > coords_panel(50) > otherlib(5) > lone_star(0)
    //   updated:   coords_panel < hud_widget < lone_star < otherlib
    //   created:   updated - 30 days (same relative order)
    // (SET expressions read OLD row values, so the CASE is repeated for
    //  created_at instead of deriving from the just-assigned updated_at.)
    const CASE_TS = `CASE id
           WHEN $2 THEN '2026-01-01T00:00:00Z'::timestamptz
           WHEN $1 THEN '2026-02-01T00:00:00Z'::timestamptz
           WHEN $4 THEN '2026-03-01T00:00:00Z'::timestamptz
           ELSE '2026-04-01T00:00:00Z'::timestamptz END`;
    await env.pool.query(
      `UPDATE packages SET
         downloads_total = CASE id
           WHEN $1 THEN 500 WHEN $2 THEN 50 WHEN $3 THEN 5 ELSE 0 END,
         updated_at = ${CASE_TS},
         created_at = (${CASE_TS}) - interval '30 days'`,
      [ALPHA_HUD, ALPHA_COORDS, ALPHA_LONE, BETA_LIB],
    );

    // Real download accounting for the point endpoint (downloads_daily).
    const counterModulePath = '../src/modules/packages/download-counter';
    const { DownloadCounter } = (await import(counterModulePath)) as typeof import(
      '../src/modules/packages/download-counter.js'
    );
    const counter = env.moduleRef.get(DownloadCounter, { strict: false });
    for (let i = 0; i < 3; i++) {
      await request(env.server)
        .get(`/packages/${ALPHA_COORDS}/-/${ALPHA_COORDS}-1.0.0.tar.gz`)
        .expect(200);
    }
    flushDownloads = () => counter.flush();
    await flushDownloads();
  }, 30_000);


  afterAll(async () => {
    await env?.app?.close();
    await env?.db?.destroy();
  }, 30_000);


  // ---- card contract (mod RegistrySearch.java) -----------------------------

  it('search cards match the mod contract exactly (strict-parser fields present)', async () => {
    const res = await search(env.server, `?q=overlay&author=${ALPHA.username}&size=100`).expect(200);
    expect(res.body.total).toBeGreaterThanOrEqual(1);
    const card = res.body.objects.map((o: { package: unknown }) => o.package).find(
      (p: { id: string }) => p.id === ALPHA_HUD,
    );
    expect(card).toEqual({
      id: ALPHA_HUD,
      title: 'hud_widget',
      author: ALPHA.username,
      description: 'HUD overlay for the NeoMacros HUD',
      keywords: ['hud', 'overlay'],
      downloads: 500,
      updatedAt: '2026-02-01T00:00:00.000Z',
      latestVersion: '1.0.0',
      deprecated: null,
      version: '1.0.0',
      license: 'MIT',
      visibility: 'public',
    });
  });

  it('every card carries a string latestVersion (strict parser hard requirement)', async () => {
    const res = await search(env.server, '?size=100').expect(200);
    expect(res.body.objects.length).toBeGreaterThan(0);
    for (const entry of res.body.objects) {
      expect(typeof entry.package.latestVersion).toBe('string');
      expect(entry.package.id).toMatch(/^[a-z0-9_]{1,64}\.[a-z0-9_]{1,64}$/);
    }
    // Private packages never surface, whatever the filter.
    expect(idsOf(res.body)).not.toContain(BETA_PRIV);
  });

  // ---- q matching: english + chinese ---------------------------------------

  it('q matches by keyword, description, id and Chinese text', async () => {
    const byKeyword = idsOf((await search(env.server, '?q=hud&size=100')).body);
    expect(byKeyword).toContain(ALPHA_HUD);

    const byId = idsOf((await search(env.server, `?q=lone_star&size=100`)).body);
    expect(byId).toContain(ALPHA_LONE);

    const chinese = idsOf((await search(env.server, '?q=' + encodeURIComponent('坐标') + '&size=100')).body);
    expect(chinese).toContain(ALPHA_COORDS);
  });

  it('q with no matches returns an empty page (0 total)', async () => {
    const res = await search(env.server, '?q=' + encodeURIComponent('zzz-no-such-thing')).expect(200);
    expect(res.body).toEqual({ objects: [], total: 0 });
  });

  // ---- filters ---------------------------------------------------------------

  it('keywords filter (comma list, containment, Chinese keyword)', async () => {
    const coords = idsOf((await search(env.server, '?keywords=coords&size=100')).body);
    expect(coords).toContain(ALPHA_COORDS);
    expect(coords).not.toContain(ALPHA_HUD);

    const both = idsOf((await search(env.server, '?keywords=hud,overlay&size=100')).body);
    expect(both).toContain(ALPHA_HUD);

    const zh = idsOf((await search(env.server, '?keywords=' + encodeURIComponent('坐标') + '&size=100')).body);
    expect(zh).toContain(ALPHA_COORDS);
  });

  it('author filter narrows to one namespace; q+author combine', async () => {
    const alphaPage = (await search(env.server, `?author=${ALPHA.username}&size=100`)).body;
    expect(idsOf(alphaPage).sort()).toEqual(
      [ALPHA_COORDS, ALPHA_HUD, ALPHA_LONE].sort(),
    );
    // q=overlay matches only hud_widget (coords_panel's description contains
    // the literal "HUD" too, so q=hud legitimately hits both).
    const combined = idsOf(
      (await search(env.server, `?author=${ALPHA.username}&q=overlay&size=100`)).body,
    );
    expect(combined).toEqual([ALPHA_HUD]);
  });

  it('private packages never leak through any search filter', async () => {
    for (const qs of [
      '?q=secret&size=100',
      '?q=private&size=100',
      `?author=${BETA.username}&size=100`,
      '?keywords=secret&size=100',
      '?size=100',
    ]) {
      const res = await search(env.server, qs).expect(200);
      expect(idsOf(res.body)).not.toContain(BETA_PRIV);
    }
  });

  // ---- the four sorts ---------------------------------------------------------
  // (author-scoped: other suites share the compose DB and their packages carry
  //  real-time timestamps that would otherwise pollute global ordering)

  it('sort=downloads ranks by downloads_total desc', async () => {
    const res = await search(env.server, `?author=${ALPHA.username}&sort=downloads&size=100`).expect(200);
    const ids = idsOf(res.body);
    expect(ids.indexOf(ALPHA_HUD)).toBeLessThan(ids.indexOf(ALPHA_COORDS));
    expect(ids.indexOf(ALPHA_COORDS)).toBeLessThan(ids.indexOf(ALPHA_LONE));
  });

  it('sort=updated ranks by updated_at desc; sort=newest by created_at desc', async () => {
    const updated = idsOf((await search(env.server, `?author=${ALPHA.username}&sort=updated&size=100`)).body);
    expect(updated.indexOf(ALPHA_HUD)).toBeLessThan(updated.indexOf(ALPHA_COORDS));
    expect(updated.indexOf(ALPHA_LONE)).toBeLessThan(updated.indexOf(ALPHA_HUD));

    const newest = idsOf((await search(env.server, `?author=${ALPHA.username}&sort=newest&size=100`)).body);
    expect(newest.indexOf(ALPHA_HUD)).toBeLessThan(newest.indexOf(ALPHA_COORDS));
    expect(newest.indexOf(ALPHA_LONE)).toBeLessThan(newest.indexOf(ALPHA_HUD));
  });

  it('sort=relevance ranks keyword hit + similarity above description-only mention', async () => {
    // q=hud: alpha.hud_widget has the keyword (+0.5) and description matches;
    // beta.otherlib only mentions HUD in its description.
    const res = await search(env.server, '?q=hud&sort=relevance&size=100').expect(200);
    const ids = idsOf(res.body);
    expect(ids.indexOf(ALPHA_HUD)).toBeLessThan(ids.indexOf(BETA_LIB));
  });

  it('default sort follows q presence: relevance with q, downloads without', async () => {
    // No q → downloads ordering (hud_widget 500 first within the namespace).
    const plain = idsOf((await search(env.server, `?author=${ALPHA.username}&size=100`)).body);
    expect(plain[0]).toBe(ALPHA_HUD);
    // q present → relevance, keyword hit on top.
    const withQ = idsOf((await search(env.server, `?author=${ALPHA.username}&q=hud&size=100`)).body);
    expect(withQ[0]).toBe(ALPHA_HUD);
  });

  // ---- pagination ---------------------------------------------------------------

  it('size/from paginate deterministically while total stays the match count', async () => {
    const page1 = (await search(env.server, `?author=${ALPHA.username}&sort=newest&size=1`)).body;
    const page2 = (await search(env.server, `?author=${ALPHA.username}&sort=newest&size=1&from=1`)).body;
    const all = (await search(env.server, `?author=${ALPHA.username}&sort=newest&size=100`)).body;

    expect(page1.total).toBe(3);
    expect(page2.total).toBe(3);
    expect(page1.objects).toHaveLength(1);
    expect(page2.objects).toHaveLength(1);
    expect(page1.objects[0].package.id).toBe(all.objects[0].package.id);
    expect(page2.objects[0].package.id).toBe(all.objects[1].package.id);
  });

  it('invalid parameters are 400 invalid_request with the contract body', async () => {
    // 21 distinct keywords > the 20-keyword cap (same-value entries would dedupe).
    const tooManyKeywords = Array.from({ length: 21 }, (_, i) => `kw${i}`).join(',');
    for (const qs of ['?size=101', '?size=0', '?size=abc', '?from=-1', '?sort=stars', `?keywords=${tooManyKeywords}`]) {
      const res = await search(env.server, qs).expect(400);
      expect(res.body.error.code).toBe('invalid_request');
    }
  });

  it('search responses carry the §7.5 cache header (max-age=30)', async () => {
    const res = await search(env.server, '?q=hud').expect(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
  });

  // ---- /users/:username/packages ---------------------------------------------

  it('author page lists only that namespace public packages (recency order)', async () => {
    const res = await request(env.server).get(`/users/${ALPHA.username}/packages`).expect(200);
    expect(idsOf(res.body).sort()).toEqual([ALPHA_COORDS, ALPHA_HUD, ALPHA_LONE].sort());
    // Same card contract as search.
    expect(res.body.objects[0].package).toHaveProperty('latestVersion');
  });

  it('author page hides other namespaces, private packages and invalid usernames', async () => {
    const beta = idsOf((await request(env.server).get(`/users/${BETA.username}/packages`).expect(200)).body);
    expect(beta).toEqual([BETA_LIB]);

    const invalid = await request(env.server).get('/users/Not-A-Slug/packages').expect(200);
    expect(invalid.body).toEqual({ objects: [], total: 0 });

    const missing = await request(env.server).get('/users/nobody_here/packages').expect(200);
    expect(missing.body).toEqual({ objects: [], total: 0 });
  });

  // ---- /-/v1/me/packages --------------------------------------------------------

  it('me/packages requires a bearer token (401 contract)', async () => {
    const anon = await request(env.server).get('/-/v1/me/packages').expect(401);
    expect(anon.body.error.code).toBe('unauthorized');
    const garbage = await request(env.server)
      .get('/-/v1/me/packages')
      .set('Authorization', 'Bearer neom_not_a_real_key_00000000000000000000')
      .expect(401);
    expect(garbage.body.error.code).toBe('unauthorized');
  });

  it('me/packages returns own packages including private ones (editor shape)', async () => {
    const res = await request(env.server)
      .get('/-/v1/me/packages')
      .set('Authorization', `Bearer ${betaToken}`)
      .expect(200);
    const ids = res.body.map((p: { id: string }) => p.id);
    expect(ids.sort()).toEqual([BETA_LIB, BETA_PRIV].sort());

    const priv = res.body.find((p: { id: string }) => p.id === BETA_PRIV);
    expect(priv.visibility).toBe('private');
    expect(priv['dist-tags']).toEqual({ latest: '1.0.0' });
    expect(priv.versions).toHaveLength(1);
    expect(priv.versions[0]).toMatchObject({
      version: '1.0.0',
      canUnpublish: true,
      deprecated: null,
    });
    expect(typeof priv.versions[0].sha256).toBe('string');
    expect(typeof priv.versions[0].releasedAt).toBe('string');
    expect(priv.downloads).toBe(0);
    expect(priv.deprecatedMessage).toBeNull();
  });

  it('me/packages does not cross namespaces', async () => {
    const res = await request(env.server)
      .get('/-/v1/me/packages')
      .set('Authorization', `Bearer ${alphaToken}`)
      .expect(200);
    const ids = res.body.map((p: { id: string }) => p.id);
    expect(ids).not.toContain(BETA_LIB);
    expect(ids.sort()).toEqual([ALPHA_COORDS, ALPHA_HUD, ALPHA_LONE].sort());
  });

  // ---- /-/v1/downloads/point/last-week/:id ----------------------------------------

  it('downloads point sums downloads_daily over the last 7 UTC days', async () => {
    const res = await request(env.server)
      .get(`/-/v1/downloads/point/last-week/${ALPHA_COORDS}`)
      .expect(200);
    expect(res.body.downloads).toBe(3);
    expect(res.body.package).toBe(ALPHA_COORDS);
    expect(res.body.start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.body.end).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // 7-day inclusive window: end = today, start = today - 6.
    const end = new Date(`${res.body.end}T00:00:00Z`).getTime();
    const start = new Date(`${res.body.start}T00:00:00Z`).getTime();
    expect(Math.round((end - start) / 86_400_000)).toBe(6);
  });

  it('downloads point answers 404 for unknown, private (anonymous) and invalid ids', async () => {
    const unknown = await request(env.server)
      .get('/-/v1/downloads/point/last-week/nobody.missing')
      .expect(404);
    expect(unknown.body.error.code).toBe('not_found');

    const priv = await request(env.server)
      .get(`/-/v1/downloads/point/last-week/${BETA_PRIV}`)
      .expect(404);
    expect(priv.body.error.code).toBe('not_found');

    const invalid = await request(env.server)
      .get('/-/v1/downloads/point/last-week/NotAnId')
      .expect(404);
    expect(invalid.body.error.code).toBe('not_found');
  });
});

/**
 * Search rate limit (§8.1: 60/min/IP) — runs against its OWN app instance so
 * the in-memory throttler store starts empty; the 61st request exceeds the
 * limit → 429 with the registry contract body.
 */
describeE2e('RG-3-1 search rate limit (60/min/IP, §8.1)', () => {
  let env: TestApp;

  beforeAll(async () => {
    if (!canRun) return;
    await ensureStorageBackend();
    env = await bootApp();
  }, 30_000);


  afterAll(async () => {
    await env?.app?.close();
    await env?.db?.destroy();
  });

  it('answers 429 rate_limited with the contract body after 60 requests', async () => {
    // Requests 1..60 all pass (window: 60/min); the first response carries the
    // named-throttler headers (suffix -search).
    const first = await request(env.server).get('/-/v1/search').expect(200);
    expect(first.headers['x-ratelimit-limit-search']).toBe('60');
    for (let i = 1; i < 60; i++) {
      await request(env.server).get('/-/v1/search').expect(200);
    }
    // Request 61 exceeds limit 60 → 429 with the registry contract body
    // (not the default ThrottlerException shape).
    const blocked = await request(env.server).get('/-/v1/search').expect(429);
    expect(blocked.body).toEqual({
      error: { code: 'rate_limited', message: 'Too many requests, retry later' },
    });
  }, 60_000);
});
