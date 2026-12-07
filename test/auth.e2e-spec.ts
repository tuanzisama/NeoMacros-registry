import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import type { TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AppAuth, AuthEnv } from '../src/modules/auth/auth';
import request from 'supertest';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';

jest.setTimeout(90_000);

/**
 * R-P1 账号与鉴权 e2e (RG-1-1…RG-1-5) on top of the RG-0-2 spike suite.
 * Runtime requirements (unchanged from P0):
 *  1. DATABASE_URL pointing at a reachable Postgres with the DOMAIN tables
 *     migrated (`pnpm db:migrate` — the rename-window test needs `packages`);
 *     account tables are created in beforeAll via test/auth-tables.ts.
 *  2. A jest runtime able to require ESM-only deps (Nest 12, kysely,
 *     better-auth): NODE_OPTIONS=--experimental-vm-modules on Node >= 24.9.
 * Everything ESM-touching loads lazily in beforeAll/tests; otherwise the
 * suite skips at file-load time and keeps `pnpm test` at 0 failures.
 */
const DATABASE_URL = process.env.DATABASE_URL ?? '';

const vmWithModules = vm as typeof vm & {
  SourceTextModule?: { prototype: { hasAsyncGraph?: unknown } };
};
const canRequireEsm =
  typeof vmWithModules.SourceTextModule === 'function' &&
  typeof vmWithModules.SourceTextModule.prototype.hasAsyncGraph === 'function';

const canRun = DATABASE_URL.length > 0 && canRequireEsm;
if (DATABASE_URL.length > 0 && !canRequireEsm) {
  console.warn(
    '[auth.e2e] DATABASE_URL is set, but this jest runtime cannot require ESM deps ' +
      '(kysely/better-auth). Re-run with NODE_OPTIONS=--experimental-vm-modules ' +
      '(Node >= 24.9) to execute the suite; skipping for now.',
  );
}

const authEnv: AuthEnv = {
  betterAuthSecret: 'spike-secret-0123456789abcdef-0123456789abcdef',
  betterAuthUrl: 'http://127.0.0.1:3000',
  trustedOrigins: [],
  githubClientId: null,
  githubClientSecret: null,
};

const describeAuth = canRun ? describe : describe.skip;

/** Lazy-load the AppModule (ESM graph) and return fresh testing fixtures. */
async function buildApp(): Promise<{
  moduleRef: TestingModule;
  app: NestExpressApplication;
  server: Parameters<typeof request>[0];
  auth: AppAuth;
  mount: (app: NestExpressApplication, auth: AppAuth) => void;
}> {
  const { Test } = await import('@nestjs/testing');
  const appModulePath = '../src/app.module';
  const { AppModule } = (await import(appModulePath)) as typeof import('../src/app.module.js');
  const authModulePath = '../src/modules/auth/auth';
  const { AUTH } = (await import(authModulePath)) as typeof import(
    '../src/modules/auth/auth.js'
  );
  const mountModulePath = '../src/modules/auth/mount';
  const { mountBetterAuth } = (await import(mountModulePath)) as typeof import(
    '../src/modules/auth/mount.js'
  );

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  const auth = moduleRef.get<AppAuth>(AUTH);
  // Same wiring as src/main.ts: mount before init() so the handler sits ahead
  // of Nest's parser middleware and router.
  mountBetterAuth(app, auth);
  await app.init();
  return {
    moduleRef,
    app,
    server: app.getHttpServer(),
    auth,
    mount: mountBetterAuth,
  };
}

describeAuth('R-P1 auth (RG-1-1…RG-1-5)', () => {
  let app: NestExpressApplication;
  let moduleRef: TestingModule;
  let server: Parameters<typeof request>[0];
  let appPool: Pool | undefined;
  let db: Kysely<unknown>;
  let authInstance: AppAuth;
  let banUsername = '';

  // Unique per run so the suite can be re-run against an existing database.
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const username = `spike${suffix}`;
  const email = `${username}@example.com`;
  const displayName = `Spike ${suffix}`;
  const password = 'Sup3rSecretPass!';
  const adminEmail = `rg1-admin-bootstrap-${suffix}@example.com`;

  const cookiesOf = (res: { headers: Record<string, unknown> }): string =>
    ((res.headers['set-cookie'] as string[]) ?? []).map((c) => c.split(';')[0]).join('; ');

  async function createUserViaHttp(
    target: Parameters<typeof request>[0],
    tag: string,
  ): Promise<{ id: string; username: string; email: string }> {
    const username = `rg1${tag}${suffix}`.slice(0, 64);
    const email = `${username}@example.com`;
    const res = await request(target)
      .post('/api/auth/sign-up/email')
      .send({ email, password, name: `R-P1 ${tag}`, username })
      .expect(200);
    return { id: res.body.user.id as string, username, email };
  }

  beforeAll(async () => {
    // AppModule reads env via ConfigService; ADMIN_BOOTSTRAP_EMAIL drives the
    // RG-1-4 onModuleInit promotion against the pre-seeded row below.
    process.env.BETTER_AUTH_SECRET ||= authEnv.betterAuthSecret;
    process.env.BETTER_AUTH_URL ||= authEnv.betterAuthUrl;
    process.env.ADMIN_BOOTSTRAP_EMAIL = adminEmail;

    const dbModule = '../src/db';
    const { createDb, createPool, PG_POOL } = (await import(dbModule)) as typeof import(
      '../src/db/index.js'
    );
    const tablesModulePath = './auth-tables';
    const { ensureAuthTables } = (await import(tablesModulePath)) as typeof import(
      './auth-tables.js'
    );

    db = createDb(createPool(DATABASE_URL));
    await ensureAuthTables(db, authEnv); // P0 item-3 mechanism (idempotent)

    // Pre-seed the ADMIN_BOOTSTRAP_EMAIL user so the real onModuleInit hook
    // (app.init below) exercises the promote path (RG-1-4).
    const users = db as Kysely<{
      user: {
        id: string;
        name: string;
        email: string;
        emailVerified: boolean;
        role: string;
        banned: boolean;
      };
    }>;
    await users
      .insertInto('user')
      .values({
        id: randomUUID(),
        name: 'R-P1 Bootstrap Admin',
        email: adminEmail,
        emailVerified: true,
        role: 'user',
        banned: false,
      })
      .execute();

    const fixtures = await buildApp();
    moduleRef = fixtures.moduleRef;
    app = fixtures.app;
    server = fixtures.server;
    authInstance = fixtures.auth;
    appPool = moduleRef.get<Pool>(PG_POOL);
    void fixtures.mount;
  });

  afterAll(async () => {
    await app?.close();
    // Tidy the pre-seeded bootstrap row (fixed keys would collide across runs).
    if (db) {
      await (db as Kysely<{ user: { email: string } }>)
        .deleteFrom('user')
        .where('email', '=', adminEmail)
        .execute();
    }
    // db.destroy() also ends our helper pool; appPool is DbModule's own pool.
    await db?.destroy();
    await appPool?.end().catch(() => undefined);
  });

  // ------------------------------------------------- P0 spike regressions

  let mainUserId = '';

  it('P0: POST /api/auth/sign-up/email over the mounted handler (parsed-body path)', async () => {
    const res = await request(server)
      .post('/api/auth/sign-up/email')
      .send({ email, password, name: displayName, username, displayName })
      .expect(200);
    expect(res.body.user.email).toBe(email);
    expect(res.body.user.username).toBe(username);
    expect(res.body.user.displayName).toBe(displayName);
    expect(res.body.user.role).toBe('user');
    expect(res.body.user.banned).toBe(false);
    mainUserId = res.body.user.id as string;
  });

  it('P0: POST /api/auth/sign-in/email over the mounted handler returns a session', async () => {
    const res = await request(server)
      .post('/api/auth/sign-in/email')
      .send({ email, password })
      .expect(200);
    expect(res.body.user.username).toBe(username);
    expect(res.body.token).toBeTruthy();
    expect(res.headers['set-cookie']).toBeTruthy();
  });

  it('P0: POST /api/auth/sign-in/username (username plugin route) works over the mount', async () => {
    const res = await request(server)
      .post('/api/auth/sign-in/username')
      .send({ username, password })
      .expect(200);
    expect(res.body.user.username).toBe(username);
  });

  it('P0: POST /-/v1/login with email + password returns neom_ api key and user', async () => {
    const res = await request(server)
      .post('/-/v1/login')
      .send({ identifier: email, password })
      .expect(200);
    expect(res.body.token).toMatch(/^neom_[a-zA-Z0-9]{40}$/);
    expect(res.body.expiresAt).toBeNull();
    expect(res.body.user).toEqual({ username, displayName });
  });

  it('P0: POST /-/v1/login accepts username as identifier', async () => {
    const res = await request(server)
      .post('/-/v1/login')
      .send({ identifier: username, password })
      .expect(200);
    expect(res.body.user.username).toBe(username);
  });

  it('P0: POST /-/v1/login with wrong password → 401 invalid_credentials', async () => {
    const res = await request(server)
      .post('/-/v1/login')
      .send({ identifier: email, password: 'definitely-not-it' })
      .expect(401);
    expect(res.body).toEqual({
      error: { code: 'invalid_credentials', message: expect.any(String) },
    });
  });

  it('P0: POST /-/v1/login with unknown identifier → 401 invalid_credentials', async () => {
    const res = await request(server)
      .post('/-/v1/login')
      .send({ identifier: 'ghost@nowhere.test', password })
      .expect(401);
    expect(res.body.error.code).toBe('invalid_credentials');
  });

  it('P0: GET /-/whoami with login-issued bearer token → 200', async () => {
    const login = await request(server)
      .post('/-/v1/login')
      .send({ identifier: email, password })
      .expect(200);
    const res = await request(server)
      .get('/-/whoami')
      .set('Authorization', `Bearer ${login.body.token}`)
      .expect(200);
    expect(res.body.user).toEqual({ username, displayName, role: 'user' });
  });

  it('P0: GET /-/whoami without a token → 401 unauthorized', async () => {
    const res = await request(server).get('/-/whoami').expect(401);
    expect(res.body).toEqual({
      error: { code: 'unauthorized', message: expect.any(String) },
    });
  });

  it('P0: GET /-/whoami with a garbage bearer token → 401 unauthorized', async () => {
    const res = await request(server)
      .get('/-/whoami')
      .set('Authorization', `Bearer neom_${'d'.repeat(40)}`)
      .expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('P0: raw-body decision — handler mounted AFTER Nest parser still works (parsed body)', async () => {
    // Mount post-init: parsers and the Nest router land ahead of the
    // better-auth handler, so the JSON stream is already consumed and the
    // handler must re-serialize req.body (better-call serializeParsedBody).
    const lateApp = moduleRef.createNestApplication<NestExpressApplication>();
    const mountModulePath = '../src/modules/auth/mount';
    const { mountBetterAuth } = (await import(mountModulePath)) as typeof import(
      '../src/modules/auth/mount.js'
    );
    mountBetterAuth(lateApp, authInstance);
    await lateApp.init();
    try {
      const res = await request(lateApp.getHttpServer())
        .post('/api/auth/sign-in/email')
        .send({ email, password })
        .expect(200);
      expect(res.body.user.username).toBe(username);
    } finally {
      await lateApp.close();
    }
  });

  it('P0: auth.api.createApiKey → whoami 200; unknown neom_ key → 401', async () => {
    const created = await authInstance.api.createApiKey({
      body: { userId: mainUserId, name: 'p0-regression' },
    });
    expect(created.key).toMatch(/^neom_[a-zA-Z0-9]{40}$/);
    const ok = await request(server)
      .get('/-/whoami')
      .set('Authorization', `Bearer ${created.key}`)
      .expect(200);
    expect(ok.body.user).toEqual({ username, displayName, role: 'user' });

    const bad = await request(server)
      .get('/-/whoami')
      .set('Authorization', `Bearer neom_${'f'.repeat(40)}`)
      .expect(401);
    expect(bad.body.error.code).toBe('unauthorized');
  });

  // ---------------------------------------------------------------- RG-1-4

  it('RG-1-4: ADMIN_BOOTSTRAP_EMAIL user promoted to role=admin during onModuleInit', async () => {
    const users = db as Kysely<{ user: { email: string; role: string | null } }>;
    const row = await users
      .selectFrom('user')
      .select('role')
      .where('email', '=', adminEmail)
      .executeTakeFirst();
    expect(row?.role).toBe('admin');
  });

  it('RG-1-4: bootstrapAdminUser reports missing for an unregistered email (warn path, no account created)', async () => {
    const bootstrapModulePath = '../src/modules/auth/admin-bootstrap';
    const { bootstrapAdminUser } = (await import(bootstrapModulePath)) as typeof import(
      '../src/modules/auth/admin-bootstrap.js'
    );
    const ghost = `rg1-missing-${suffix}@example.com`;
    const result = await bootstrapAdminUser(db, ghost);
    expect(result).toBe('missing');
    const users = db as Kysely<{ user: { id: string; email: string } }>;
    const row = await users
      .selectFrom('user')
      .select('id')
      .where('email', '=', ghost)
      .executeTakeFirst();
    expect(row).toBeUndefined();
  });

  // ---------------------------------------------------------------- RG-1-1

  it('RG-1-1: slug helpers — slugifyGithubLogin normalizes handles', async () => {
    const authModulePath = '../src/modules/auth/auth';
    const { slugifyGithubLogin } = (await import(authModulePath)) as typeof import(
      '../src/modules/auth/auth.js'
    );
    expect(slugifyGithubLogin('Neo-Fan!')).toBe('neo_fan');
    expect(slugifyGithubLogin('Tu__Anzi--99')).toBe('tu__anzi__99');
    expect(slugifyGithubLogin('UPPER.case')).toBe('upper_case');
    expect(slugifyGithubLogin('!!!')).toBe('user');
    expect(slugifyGithubLogin('x'.repeat(100))).toHaveLength(64);
  });

  it('RG-1-1: pickFreeUsername appends _2… on conflicts', async () => {
    const authModulePath = '../src/modules/auth/auth';
    const { pickFreeUsername } = (await import(authModulePath)) as typeof import(
      '../src/modules/auth/auth.js'
    );
    const base = `rg1slug${suffix}`;
    const users = db as Kysely<{
      user: {
        id: string;
        name: string;
        email: string;
        emailVerified: boolean;
        username: string;
        role: string;
        banned: boolean;
      };
    }>;
    await users
      .insertInto('user')
      .values({
        id: randomUUID(),
        name: 'Slug Holder',
        email: `${base}@example.com`,
        emailVerified: true,
        username: base,
        role: 'user',
        banned: false,
      })
      .execute();
    expect(await pickFreeUsername(db, base)).toBe(`${base}_2`);
    // Chain: insert the _2 holder too, then base must skip to _3.
    await users
      .insertInto('user')
      .values({
        id: randomUUID(),
        name: 'Slug Holder 2',
        email: `${base}_2@example.com`,
        emailVerified: true,
        username: `${base}_2`,
        role: 'user',
        banned: false,
      })
      .execute();
    expect(await pickFreeUsername(db, base)).toBe(`${base}_3`);
    // A free base passes through untouched.
    expect(await pickFreeUsername(db, `${base}_9`)).toBe(`${base}_9`);
  });

  it('RG-1-1: GitHub OAuth wiring — mapProfileToUser slugifies the handle against the db', async () => {
    const authModulePath = '../src/modules/auth/auth';
    const authJs = (await import(authModulePath)) as typeof import(
      '../src/modules/auth/auth.js'
    );
    const githubAuth = authJs.createAuth(db, {
      ...authEnv,
      githubClientId: 'probe-client',
      githubClientSecret: 'probe-secret',
    });
    const github = githubAuth.options.socialProviders?.github as
      | {
          mapProfileToUser?: (
            profile: unknown,
          ) => Promise<{ username: string; displayUsername: string }>;
        }
      | undefined;
    expect(typeof github?.mapProfileToUser).toBe('function');
    const mapped = await github!.mapProfileToUser!({
      login: 'Neo-Fan!!',
      email: 'neofan@users.noreply.github.com',
    });
    expect(mapped.username).toBe('neo_fan');
    expect(mapped.displayUsername).toBe('neo_fan');
    void githubAuth; // no owned resources: db/pool come from this spec
  });

  it('RG-1-1: GitHub OAuth callback path — better-auth routes /api/auth/callback/github (not /oauth/github/callback)', async () => {
    // Real callback (registered redirect_uri = BETTER_AUTH_URL + /api/auth/callback/github):
    // without a state cookie better-auth answers with its own error (not a Nest 404).
    const real = await request(server).get('/api/auth/callback/github');
    expect(real.status).not.toBe(404);
    // The once-assumed path does not exist in better-auth 1.7.29 (RG-P1 report).
    const wrong = await request(server).get('/api/auth/oauth/github/callback');
    expect(wrong.status).toBe(404);
  });

  it('RG-1-1: GET /-/v1/username-available — free true, taken/invalid/missing false', async () => {
    const free = await request(server)
      .get('/-/v1/username-available')
      .query({ username: `fresh${suffix}` })
      .expect(200);
    expect(free.body).toEqual({ available: true });

    const taken = await request(server)
      .get('/-/v1/username-available')
      .query({ username: username })
      .expect(200);
    expect(taken.body).toEqual({ available: false });

    const invalid = await request(server)
      .get('/-/v1/username-available')
      .query({ username: 'Bad Slug!' })
      .expect(200);
    expect(invalid.body).toEqual({ available: false });

    const missing = await request(server).get('/-/v1/username-available').expect(200);
    expect(missing.body).toEqual({ available: false });
  });

  // ---------------------------------------------------------------- RG-1-3

  it('RG-1-3: banned user — login 403 banned, api key whoami 403 banned', async () => {
    const banUser = await createUserViaHttp(server, 'ban');
    banUsername = banUser.username;
    const created = await authInstance.api.createApiKey({
      body: { userId: banUser.id, name: 'rg1-ban-probe' },
    });

    const before = await request(server)
      .get('/-/whoami')
      .set('Authorization', `Bearer ${created.key}`)
      .expect(200);
    expect(before.body.user.username).toBe(banUser.username);

    const users = db as Kysely<{ user: { banned: boolean; id: string } }>;
    await users.updateTable('user').set({ banned: true }).where('id', '=', banUser.id).execute();

    const login = await request(server)
      .post('/-/v1/login')
      .send({ identifier: banUser.email, password })
      .expect(403);
    expect(login.body.error.code).toBe('banned');

    const whoami = await request(server)
      .get('/-/whoami')
      .set('Authorization', `Bearer ${created.key}`)
      .expect(403);
    expect(whoami.body.error.code).toBe('banned');
  });

  // ---------------------------------------------------------------- RG-1-2

  it('RG-1-2: api-key plugin HTTP endpoints (session) — create/list/delete; list never returns the plaintext key', async () => {
    const signIn = await request(server)
      .post('/api/auth/sign-in/email')
      .send({ email, password })
      .expect(200);
    const cookie = cookiesOf(signIn);

    const created = await request(server)
      .post('/api/auth/api-key/create')
      .set('Cookie', cookie)
      .send({ name: 'rg1-http' })
      .expect(200);
    expect(created.body.key).toMatch(/^neom_[a-zA-Z0-9]{40}$/);

    const list = await request(server)
      .get('/api/auth/api-key/list')
      .set('Cookie', cookie)
      .expect(200);
    expect(list.body.total).toBeGreaterThan(0);
    const listed = list.body.apiKeys.find((k: { id: string }) => k.id === created.body.id);
    expect(listed).toBeTruthy();
    // Only-shown-once, enforced SERVER-side: list output has no `key` field
    // at all (not even the stored hash); UI identifies keys via `start`.
    expect(listed.key ?? null).toBeNull();
    expect(listed.start).toBe(created.body.key.slice(0, 6));

    await request(server)
      .post('/api/auth/api-key/delete')
      .set('Cookie', cookie)
      .send({ keyId: created.body.id })
      .expect(200);

    const revoked = await request(server)
      .get('/-/whoami')
      .set('Authorization', `Bearer ${created.body.key}`)
      .expect(401);
    expect(revoked.body.error.code).toBe('unauthorized');
  });

  // ---------------------------------------------------------------- RG-1-1

  it('RG-1-1: POST /-/v1/me/username — rename inside the window (zero packages)', async () => {
    // Bearer key minted server-side (keeps the main app's 10/10min login
    // budget for the rate-limit tests).
    const key = await authInstance.api.createApiKey({
      body: { userId: mainUserId, name: 'rg1-rename' },
    });
    const renamed = `renamed${suffix}`;
    const res = await request(server)
      .post('/-/v1/me/username')
      .set('Authorization', `Bearer ${key.key}`)
      .send({ username: renamed })
      .expect(200);
    expect(res.body).toEqual({ username: renamed });

    const available = await request(server)
      .get('/-/v1/username-available')
      .query({ username: renamed })
      .expect(200);
    expect(available.body).toEqual({ available: false });

    const oldName = await request(server)
      .post('/-/v1/login')
      .send({ identifier: username, password })
      .expect(401);
    expect(oldName.body.error.code).toBe('invalid_credentials');
  });

  it('RG-1-1: rename validation — invalid slug 400, taken 409', async () => {
    const key = await authInstance.api.createApiKey({
      body: { userId: mainUserId, name: 'rg1-rename-validation' },
    });
    const invalid = await request(server)
      .post('/-/v1/me/username')
      .set('Authorization', `Bearer ${key.key}`)
      .send({ username: 'Bad Slug!' })
      .expect(400);
    expect(invalid.body.error.code).toBe('invalid_username');

    const taken = await request(server)
      .post('/-/v1/me/username')
      .set('Authorization', `Bearer ${key.key}`)
      .send({ username: banUsername })
      .expect(409);
    expect(taken.body.error.code).toBe('username_taken');

  });

  it('RG-1-1: rename window closes once the namespace owns a package (409 rename_window_closed)', async () => {
    const pkgUser = await createUserViaHttp(server, 'pkgowner');
    const login = await request(server)
      .post('/-/v1/login')
      .send({ identifier: pkgUser.email, password })
      .expect(200);

    const packages = db as Kysely<{
      packages: { id: string; owner_user_id: string; visibility: string };
    }>;
    const packageId = `rg1probe.${suffix}`;
    await packages
      .insertInto('packages')
      .values({ id: packageId, owner_user_id: pkgUser.id, visibility: 'public' })
      .execute();
    try {
      const res = await request(server)
        .post('/-/v1/me/username')
        .set('Authorization', `Bearer ${login.body.token}`)
        .send({ username: `renamer${suffix}` })
        .expect(409);
      expect(res.body.error.code).toBe('rename_window_closed');
    } finally {
      await packages.deleteFrom('packages').where('id', '=', packageId).execute();
    }
  });

  it('RG-1-1: unauthenticated rename → 401 unauthorized', async () => {
    const res = await request(server)
      .post('/-/v1/me/username')
      .send({ username: `anon${suffix}` })
      .expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  // ---------------------------------------------------------------- RG-1-4

  it('RG-1-4: RequireAdminGuard — admin key passes, user key 403 forbidden, garbage 401', async () => {
    const { Controller, Get, UseGuards } = await import('@nestjs/common');
    const guardModulePath = '../src/modules/auth/require-admin.guard';
    const { RequireAdminGuard } = (await import(guardModulePath)) as typeof import(
      '../src/modules/auth/require-admin.guard.js'
    );

    // Build a probe controller at runtime so the guard (and its better-auth
    // import graph) stays out of the skip path.
    class AdminProbeController {
      probe(): { ok: boolean } {
        return { ok: true };
      }
    }
    Controller('/__rg1_admin_probe')(AdminProbeController);
    UseGuards(RequireAdminGuard)(AdminProbeController);
    const probeDecorator = Get();
    probeDecorator(
      AdminProbeController.prototype,
      'probe',
      Object.getOwnPropertyDescriptor(AdminProbeController.prototype, 'probe')!,
    );

    const { Test } = await import('@nestjs/testing');
    const appModulePath = '../src/app.module';
    const { AppModule } = (await import(appModulePath)) as typeof import(
      '../src/app.module.js'
    );
    const authModulePath = '../src/modules/auth/auth.module';
    const { AuthModule } = (await import(authModulePath)) as typeof import(
      '../src/modules/auth/auth.module.js'
    );
    const probeModule = await Test.createTestingModule({
      imports: [AppModule, AuthModule], // AuthModule: root-level guard resolves AUTH from here
      controllers: [AdminProbeController],
    }).compile();
    const probeApp = probeModule.createNestApplication<NestExpressApplication>();
    await probeApp.init();

    const adminUser = await (db as Kysely<{ user: { id: string; email: string } }>)
      .selectFrom('user')
      .select('id')
      .where('email', '=', adminEmail)
      .executeTakeFirst();
    const adminKey = await authInstance.api.createApiKey({
      body: { userId: adminUser!.id, name: 'rg1-admin-probe' },
    });
    const userKey = await authInstance.api.createApiKey({
      body: { userId: mainUserId, name: 'rg1-admin-probe-user' },
    });

    try {
      const ok = await request(probeApp.getHttpServer())
        .get('/__rg1_admin_probe')
        .set('Authorization', `Bearer ${adminKey.key}`)
        .expect(200);
      expect(ok.body).toEqual({ ok: true });

      const forbidden = await request(probeApp.getHttpServer())
        .get('/__rg1_admin_probe')
        .set('Authorization', `Bearer ${userKey.key}`)
        .expect(403);
      expect(forbidden.body.error.code).toBe('forbidden');

      const unauthorized = await request(probeApp.getHttpServer())
        .get('/__rg1_admin_probe')
        .set('Authorization', `Bearer neom_${'0'.repeat(40)}`)
        .expect(401);
      expect(unauthorized.body.error.code).toBe('unauthorized');
    } finally {
      await probeApp.close();
    }
  });

  // ---------------------------------------------------------------- RG-1-5

  it('RG-1-5: login rate limit — 10/10min/IP, 11th attempt 429 rate_limited', async () => {
    const fixtures = await buildApp(); // fresh module container → fresh throttler storage
    const throttleServer = fixtures.server;
    try {
      for (let i = 0; i < 10; i++) {
        const res = await request(throttleServer)
          .post('/-/v1/login')
          .send({ identifier: `nobody${i}@example.com`, password: 'wrong-password' });
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('invalid_credentials');
      }
      const limited = await request(throttleServer)
        .post('/-/v1/login')
        .send({ identifier: 'nobody-final@example.com', password: 'wrong-password' })
        .expect(429);
      expect(limited.body.error.code).toBe('rate_limited');
    } finally {
      await fixtures.app.close();
    }
  });

  it('RG-1-5: sign-up rate limit — 5/hour/IP at the express mount, 6th 429 rate_limited', async () => {
    const fixtures = await buildApp(); // fresh mount → fresh in-memory limiter
    const throttleServer = fixtures.server;
    try {
      for (let i = 0; i < 5; i++) {
        const res = await request(throttleServer)
          .post('/api/auth/sign-up/email')
          .send({
            email: `rg1lim${suffix}${i}@example.com`,
            password,
            name: `R-P1 Lim ${i}`,
            username: `rg1lim${suffix}${i}`.slice(0, 64),
          });
        expect(res.status).toBe(200);
      }
      const limited = await request(throttleServer)
        .post('/api/auth/sign-up/email')
        .send({
          email: `rg1lim${suffix}over@example.com`,
          password,
          name: 'R-P1 Lim Over',
          username: `rg1lim${suffix}over`,
        })
        .expect(429);
      expect(limited.body.error.code).toBe('rate_limited');
    } finally {
      await fixtures.app.close();
    }
  });
});
