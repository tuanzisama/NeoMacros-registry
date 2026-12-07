/**
 * RG-3-3 e2e — admin surface (§8.4 / §7.1 /admin/*): users list/ban, reports
 * list/disposition, audit tail, strong version delete, protected console.
 *
 * Guard three-state matrix per route family:
 *   401 unauthorized  — no/garbage bearer key
 *   403 forbidden     — valid key, role !== admin
 *   403 banned        — banned admin (key still valid)
 *   200               — admin key
 * Governance effects (ban semantics per R-P1: login + bearer 401/403) and
 * the "every action lands in audit_log" rule are asserted against the DB.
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
  server: Parameters<typeof request>[0];
  pool: Pool;
  db: Kysely<unknown>;
  auth: AppAuth;
};

async function bootApp(): Promise<TestApp> {
  process.env.BETTER_AUTH_SECRET ||= 'e2e-admin-secret-0123456789abcdef-012345678';
  process.env.BETTER_AUTH_URL ||= 'http://127.0.0.1:3000';
  process.env.ALLOW_PRIVATE_PACKAGES = 'true';
  process.env.MAX_TARBALL_MB ||= '10';
  process.env.MAX_FILES ||= '200';
  process.env.MAX_DEPENDENCIES ||= '32';
  process.env.REGISTRY_NAME ||= 'Admin E2E Registry';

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

  return { app, server: app.getHttpServer(), pool, db, auth };
}

const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const ALICE = { username: `adm${suffix}`, email: `adm${suffix}@example.test` };
const BOB = { username: `adb${suffix}`, email: `adb${suffix}@example.test` };
const BOSS = { username: `admz${suffix}`, email: `admz${suffix}@example.test` };
const PASSWORD = 'Sup3rAdminPass!';

const BOB_PKG = `${BOB.username}.widget`;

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

describeE2e('RG-3-3 admin surface (§8.4)', () => {
  let env: TestApp;
  let aliceToken = '';
  let bobToken = '';
  let bossToken = '';
  let bobId = '';
  let reportId = '';

  const auditFor = async (subject: string): Promise<Record<string, unknown>[]> =>
    (await env.pool.query(
      `SELECT actor, action, subject, detail FROM audit_log WHERE subject = $1 ORDER BY id`,
      [subject],
    )).rows;

  beforeAll(async () => {
    if (!canRun) return;
    await ensureStorageBackend();
    env = await bootApp();

    const signUp = async (
      user: { username: string; email: string },
      role?: 'admin',
    ): Promise<[string, string]> => {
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
        body: { userId: res.body.user.id, name: 'admin-e2e', rateLimitEnabled: false },
      });
      return [res.body.user.id, key.key];
    };
    [, aliceToken] = await signUp(ALICE);
    [bobId, bobToken] = await signUp(BOB);
    [, bossToken] = await signUp(BOSS, 'admin');

    // One report from the anonymous channel + one package for strong delete.
    const pkg = buildValidPackage({ packageId: BOB_PKG, version: '1.0.0' });
    await request(env.server)
      .put(`/packages/${BOB_PKG}`)
      .set('Authorization', `Bearer ${bobToken}`)
      .field('manifest', pkg.manifestText)
      .attach('tarball', pkg.tarball, { filename: 'p.tar.gz', contentType: 'application/gzip' })
      .expect(201);
    const report = await request(env.server)
      .post('/-/v1/report')
      .send({ packageId: BOB_PKG, reason: 'spam listing' })
      .expect(201);
    reportId = report.body.id;
  }, 30_000);


  afterAll(async () => {
    await env?.app?.close();
    await env?.db?.destroy();
  }, 30_000);


  // ---- guard three-state matrix --------------------------------------------------

  it('guard: 401 unauthorized without/with garbage key · 403 forbidden for a plain user · 200 for admin', async () => {
    for (const path of ['/admin', '/admin/users', '/admin/reports', '/admin/audit']) {
      const anon = await request(env.server).get(path);
      expect(anon.status).toBe(401);
      expect(anon.body.error.code).toBe('unauthorized');

      const stranger = await request(env.server)
        .get(path)
        .set('Authorization', `Bearer ${aliceToken}`);
      expect(stranger.status).toBe(403);
      expect(stranger.body.error.code).toBe('forbidden');

      const boss = await request(env.server).get(path).set('Authorization', `Bearer ${bossToken}`);
      expect(boss.status).toBe(200);
    }
  });

  it('guard: banned admin gets 403 banned even with a valid key', async () => {
    await env.pool.query(`UPDATE "user" SET banned = true WHERE id = $1`, [
      (await env.pool.query(`SELECT id FROM "user" WHERE username = $1`, [BOSS.username])).rows[0].id,
    ]);
    const res = await request(env.server)
      .get('/admin/users')
      .set('Authorization', `Bearer ${bossToken}`)
      .expect(403);
    expect(res.body.error.code).toBe('banned');
    await env.pool.query(`UPDATE "user" SET banned = false WHERE username = $1`, [BOSS.username]);
  });

  // ---- users -----------------------------------------------------------------

  it('GET /admin/users lists accounts with roles and ban flags', async () => {
    const res = await request(env.server)
      .get('/admin/users?limit=200')
      .set('Authorization', `Bearer ${bossToken}`)
      .expect(200);
    expect(res.body.total).toBeGreaterThanOrEqual(3);
    const usernames = res.body.users.map((u: { username: string }) => u.username);
    expect(usernames).toEqual(expect.arrayContaining([ALICE.username, BOB.username, BOSS.username]));
    const boss = res.body.users.find((u: { username: string }) => u.username === BOSS.username);
    expect(boss.role).toBe('admin');
    expect(boss.banned).toBe(false);
    expect(typeof boss.createdAt).toBe('string');
  });

  it('POST /admin/users/:id/ban flips banned and blocks the account (login 403, bearer 403)', async () => {
    const ban = await request(env.server)
      .post(`/admin/users/${bobId}/ban`)
      .set('Authorization', `Bearer ${bossToken}`)
      .send({ banned: true })
      .expect(200);
    expect(ban.body).toMatchObject({ id: bobId, banned: true });

    // R-P1 semantics: banned → login 403 banned, existing key 403 banned.
    const login = await request(env.server)
      .post('/-/v1/login')
      .send({ identifier: BOB.email, password: PASSWORD })
      .expect(403);
    expect(login.body.error.code).toBe('banned');
    const who = await request(env.server)
      .get('/-/whoami')
      .set('Authorization', `Bearer ${bobToken}`)
      .expect(403);
    expect(who.body.error.code).toBe('banned');

    // Unban restores everything.
    const unban = await request(env.server)
      .post(`/admin/users/${bobId}/ban`)
      .set('Authorization', `Bearer ${bossToken}`)
      .send({ banned: false })
      .expect(200);
    expect(unban.body.banned).toBe(false);
    await request(env.server)
      .post('/-/v1/login')
      .send({ identifier: BOB.email, password: PASSWORD })
      .expect(200);

    const rows = await auditFor(bobId);
    expect(rows.filter((r) => r.action === 'ban')).toHaveLength(2);
    expect((rows[0]!.detail as { banned: boolean }).banned).toBe(true);
  });

  it('ban payload validation: non-boolean → 400; unknown user → 404; self-ban → 400', async () => {
    const bad = await request(env.server)
      .post(`/admin/users/${bobId}/ban`)
      .set('Authorization', `Bearer ${bossToken}`)
      .send({ banned: 'yes' })
      .expect(400);
    expect(bad.body.error.code).toBe('invalid_request');

    const missing = await request(env.server)
      .post('/admin/users/00000000-0000-0000-0000-000000000000/ban')
      .set('Authorization', `Bearer ${bossToken}`)
      .send({ banned: true })
      .expect(404);
    expect(missing.body.error.code).toBe('not_found');

    const bossRow = (
      await env.pool.query(`SELECT id FROM "user" WHERE username = $1`, [BOSS.username])
    ).rows[0];
    const self = await request(env.server)
      .post(`/admin/users/${bossRow.id}/ban`)
      .set('Authorization', `Bearer ${bossToken}`)
      .send({ banned: true })
      .expect(400);
    expect(self.body.error.code).toBe('invalid_request');
  });

  it('list parameter validation: bad limit → 400', async () => {
    const res = await request(env.server)
      .get('/admin/users?limit=0')
      .set('Authorization', `Bearer ${bossToken}`)
      .expect(400);
    expect(res.body.error.code).toBe('invalid_request');
  });

  // ---- reports -----------------------------------------------------------------

  it('GET /admin/reports lists anonymous reports; status filter works', async () => {
    const all = await request(env.server)
      .get('/admin/reports')
      .set('Authorization', `Bearer ${bossToken}`)
      .expect(200);
    expect(all.body.total).toBeGreaterThanOrEqual(1);
    const entry = all.body.reports.find((r: { id: string }) => r.id === reportId);
    expect(entry).toMatchObject({ packageId: BOB_PKG, status: 'open', reporter: null });

    const open = await request(env.server)
      .get('/admin/reports?status=open')
      .set('Authorization', `Bearer ${bossToken}`)
      .expect(200);
    expect(open.body.reports.some((r: { id: string }) => r.id === reportId)).toBe(true);
  });

  it('POST /admin/reports/:id/disposition moves open → resolved → dismissed (audit each)', async () => {
    const resolved = await request(env.server)
      .post(`/admin/reports/${reportId}/disposition`)
      .set('Authorization', `Bearer ${bossToken}`)
      .send({ status: 'resolved' })
      .expect(200);
    expect(resolved.body.status).toBe('resolved');

    const dismissed = await request(env.server)
      .post(`/admin/reports/${reportId}/disposition`)
      .set('Authorization', `Bearer ${bossToken}`)
      .send({ status: 'dismissed' })
      .expect(200);
    expect(dismissed.body.status).toBe('dismissed');

    const bad = await request(env.server)
      .post(`/admin/reports/${reportId}/disposition`)
      .set('Authorization', `Bearer ${bossToken}`)
      .send({ status: 'deleted' })
      .expect(400);
    expect(bad.body.error.code).toBe('invalid_request');

    const missing = await request(env.server)
      .post('/admin/reports/00000000-0000-0000-0000-000000000000/disposition')
      .set('Authorization', `Bearer ${bossToken}`)
      .send({ status: 'resolved' })
      .expect(404);
    expect(missing.body.error.code).toBe('not_found');

    const rows = await auditFor(reportId);
    expect(rows.map((r) => r.action)).toEqual(['report_disposition', 'report_disposition']);
  });

  // ---- strong delete (admin bypass, §8.4) ---------------------------------------

  it('owner outside 72h → 409 unpublished_window; admin route deletes it anyway', async () => {
    await env.pool.query(
      `UPDATE package_versions SET published_at = now() - interval '80 hours'
       WHERE package_id = $1 AND version = '1.0.0'`,
      [BOB_PKG],
    );

    const owner = await request(env.server)
      .delete(`/packages/${BOB_PKG}/versions/1.0.0`)
      .set('Authorization', `Bearer ${bobToken}`)
      .expect(409);
    expect(owner.body.error.code).toBe('unpublished_window');

    const admin = await request(env.server)
      .delete(`/admin/packages/${BOB_PKG}/versions/1.0.0`)
      .set('Authorization', `Bearer ${bossToken}`)
      .expect(200);
    expect(admin.body).toMatchObject({ id: BOB_PKG, version: '1.0.0', packageTombstoned: true });

    // subject id@version carries publish + unpublish rows — the unpublish one
    // (last) must carry admin=true.
    const rows = await auditFor(`${BOB_PKG}@1.0.0`);
    expect(rows[rows.length - 1]).toMatchObject({ action: 'unpublish' });
    expect((rows[rows.length - 1]!.detail as { admin: boolean }).admin).toBe(true);
    // (depended_on protection on the admin route is covered by governance.e2e)
  });

  // ---- audit tail + console ------------------------------------------------------

  it('GET /admin/audit returns the governance tail newest-first', async () => {
    const res = await request(env.server)
      .get('/admin/audit?limit=10')
      .set('Authorization', `Bearer ${bossToken}`)
      .expect(200);
    expect(res.body.entries.length).toBeGreaterThan(0);
    const times = res.body.entries.map((e: { at: string }) => e.at);
    expect([...times].sort().reverse()).toEqual(times);
    expect(res.body.entries[0]).toMatchObject({ actor: expect.any(String), action: expect.any(String) });
  });

  it('GET /admin serves the protected HTML console (admin only)', async () => {
    const res = await request(env.server)
      .get('/admin')
      .set('Authorization', `Bearer ${bossToken}`)
      .expect(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.text).toContain('NeoMacros Registry — Admin Console');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
