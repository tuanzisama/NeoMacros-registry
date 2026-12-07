import vm from 'node:vm';
import type { TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AppAuth, AuthEnv } from '../src/modules/auth/auth';
import request from 'supertest';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';

jest.setTimeout(60_000);

/**
 * RG-0-2 better-auth spike e2e. The suite needs two things:
 *  1. DATABASE_URL pointing at a reachable Postgres (account tables are
 *     created in beforeAll via test/auth-tables.ts).
 *  2. A jest runtime able to require ESM-only deps — Nest 12 packages,
 *     kysely and better-auth all ship ESM only. Jest 30 does this natively
 *     on Node >= 24.9 when the process runs with
 *     NODE_OPTIONS=--experimental-vm-modules.
 *
 * Everything that pulls the ESM graph (app.module, db, auth module) is
 * loaded lazily inside beforeAll, so when the runtime is not capable (bare
 * `pnpm test` without the flag / without DATABASE_URL) the suite skips at
 * file-load time and contributes 0 failures.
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
  githubClientId: null,
  githubClientSecret: null,
};

const describeAuth = canRun ? describe : describe.skip;

describeAuth('RG-0-2 better-auth spike (mount, instance, tables, login/whoami)', () => {
  let app: NestExpressApplication;
  let moduleRef: TestingModule;
  let server: Parameters<typeof request>[0];
  let appPool: Pool | undefined;
  let db: Kysely<unknown>;
  let authInstance: AppAuth;
  let mountBetterAuth: (app: NestExpressApplication, auth: AppAuth) => void;

  // Unique per run so the suite can be re-run against an existing database.
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const username = `spike${suffix}`;
  const email = `${username}@example.com`;
  const displayName = `Spike ${suffix}`;
  const password = 'Sup3rSecretPass!';

  beforeAll(async () => {
    // AppModule reads env via ConfigService; make sure the contract keys are
    // present even when the caller only exported DATABASE_URL.
    process.env.BETTER_AUTH_SECRET ||= authEnv.betterAuthSecret;
    process.env.BETTER_AUTH_URL ||= authEnv.betterAuthUrl;

    // Lazy-load the ESM-only module graph (see file header). Runtime
    // specifiers stay extensionless (jest resolves them), while the type
    // positions use the NodeNext .js spelling.
    const { Test } = await import('@nestjs/testing');
    const dbModule = '../src/db';
    const { createDb, createPool, PG_POOL } = (await import(dbModule)) as typeof import(
      '../src/db/index.js'
    );
    const appModulePath = '../src/app.module';
    const { AppModule } = (await import(appModulePath)) as typeof import('../src/app.module.js');
    const authModulePath = '../src/modules/auth/auth';
    const { AUTH } = (await import(authModulePath)) as typeof import(
      '../src/modules/auth/auth.js'
    );
    const mountModulePath = '../src/modules/auth/mount';
    const { mountBetterAuth: mount } = (await import(mountModulePath)) as typeof import(
      '../src/modules/auth/mount.js'
    );
    const tablesModulePath = './auth-tables';
    const { ensureAuthTables } = (await import(tablesModulePath)) as typeof import(
      './auth-tables.js'
    );
    mountBetterAuth = mount;

    db = createDb(createPool(DATABASE_URL));
    await ensureAuthTables(db, authEnv); // item 3 mechanism (idempotent)

    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    // Same wiring as src/main.ts: mount before init() so the handler sits
    // ahead of Nest's parser middleware and router.
    authInstance = moduleRef.get<AppAuth>(AUTH);
    appPool = moduleRef.get<Pool>(PG_POOL);
    mountBetterAuth(app, authInstance);
    await app.init();
    server = app.getHttpServer();
  });

  afterAll(async () => {
    await app?.close();
    // db.destroy() also ends our helper pool; appPool is DbModule's own pool.
    await db?.destroy();
    await appPool?.end().catch(() => undefined);
  });

  it('item 2: better-auth instance exposes the expected programmatic API', () => {
    expect(typeof authInstance.api.signInEmail).toBe('function');
    expect(typeof authInstance.api.signInUsername).toBe('function');
    expect(typeof authInstance.api.getSession).toBe('function');
    // api-key plugin (data plane, §5.1)
    expect(typeof authInstance.api.createApiKey).toBe('function');
    expect(typeof authInstance.api.verifyApiKey).toBe('function');
    expect(authInstance.options.emailAndPassword?.enabled).toBe(true);
    // GitHub provider only registered when credentials are configured.
    expect(Object.keys(authInstance.options.socialProviders ?? {})).toEqual(
      process.env.GITHUB_CLIENT_ID ? ['github'] : [],
    );
  });

  it('item 1: POST /api/auth/sign-up/email over the mounted handler (parsed-body path)', async () => {
    const res = await request(server)
      .post('/api/auth/sign-up/email')
      .send({ email, password, name: displayName, username, displayName })
      .expect(200);
    expect(res.body.user.email).toBe(email);
    expect(res.body.user.username).toBe(username);
    expect(res.body.user.displayName).toBe(displayName);
    expect(res.body.user.role).toBe('user');
    expect(res.body.user.banned).toBe(false);
  });

  it('item 1: POST /api/auth/sign-in/email over the mounted handler returns a session', async () => {
    const res = await request(server)
      .post('/api/auth/sign-in/email')
      .send({ email, password })
      .expect(200);
    expect(res.body.user.username).toBe(username);
    expect(res.body.token).toBeTruthy();
    expect(res.headers['set-cookie']).toBeTruthy();
  });

  it('item 2: POST /api/auth/sign-in/username (username plugin route) works over the mount', async () => {
    const res = await request(server)
      .post('/api/auth/sign-in/username')
      .send({ username, password })
      .expect(200);
    expect(res.body.user.username).toBe(username);
  });

  it('item 4: POST /-/v1/login with email + password returns neom_ api key and user', async () => {
    const res = await request(server)
      .post('/-/v1/login')
      .send({ identifier: email, password })
      .expect(200);
    expect(typeof res.body.token).toBe('string');
    // §5.1 data-plane key format: neom_ + 40 alphanumerics (not hex, see report)
    expect(res.body.token).toMatch(/^neom_[a-zA-Z0-9]{40}$/);
    expect(res.body.expiresAt).toBeNull();
    expect(res.body.user).toEqual({ username, displayName });
  });

  it('item 4: POST /-/v1/login accepts username as identifier', async () => {
    const res = await request(server)
      .post('/-/v1/login')
      .send({ identifier: username, password })
      .expect(200);
    expect(res.body.user.username).toBe(username);
  });

  it('item 4: POST /-/v1/login with wrong password → 401 invalid_credentials', async () => {
    const res = await request(server)
      .post('/-/v1/login')
      .send({ identifier: email, password: 'definitely-not-it' })
      .expect(401);
    expect(res.body).toEqual({
      error: { code: 'invalid_credentials', message: expect.any(String) },
    });
  });

  it('item 4: POST /-/v1/login with unknown identifier → 401 invalid_credentials', async () => {
    const res = await request(server)
      .post('/-/v1/login')
      .send({ identifier: 'ghost@nowhere.test', password })
      .expect(401);
    expect(res.body.error.code).toBe('invalid_credentials');
  });

  it('item 4: GET /-/whoami with login-issued bearer token → 200', async () => {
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

  it('item 4: GET /-/whoami without a token → 401 unauthorized', async () => {
    const res = await request(server).get('/-/whoami').expect(401);
    expect(res.body).toEqual({
      error: { code: 'unauthorized', message: expect.any(String) },
    });
  });

  it('item 4: GET /-/whoami with a garbage bearer token → 401 unauthorized', async () => {
    const res = await request(server)
      .get('/-/whoami')
      .set('Authorization', 'Bearer neom_deadbeefdeadbeefdeadbeefdeadbeefdeadbeef')
      .expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('item 1: raw-body decision — handler mounted AFTER Nest parser still works (parsed body)', async () => {
    // Mount post-init: parsers and the Nest router land ahead of the
    // better-auth handler, so the JSON stream is already consumed and the
    // handler must re-serialize req.body (better-call serializeParsedBody).
    const lateApp = moduleRef.createNestApplication<NestExpressApplication>();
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

  it('item 2/4: api-key plugin — auth.api.createApiKey then whoami 200', async () => {
    const created = await authInstance.api.createApiKey({
      body: { userId: (await findUserId(db, email)) ?? '', name: 'e2e' },
    });
    expect(created.key).toMatch(/^neom_[a-zA-Z0-9]{40}$/);

    const ok = await request(server)
      .get('/-/whoami')
      .set('Authorization', `Bearer ${created.key}`)
      .expect(200);
    expect(ok.body.user).toEqual({ username, displayName, role: 'user' });
  });

  it('item 2/4: GET /-/whoami with an unknown neom_ key → 401 unauthorized', async () => {
    const res = await request(server)
      .get('/-/whoami')
      .set('Authorization', `Bearer neom_${'f'.repeat(40)}`)
      .expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('item 4: GET /-/whoami with a session token (not an api key) → 401 unauthorized', async () => {
    // HTTP sign-in returns the session token in the body; §5.1 forbids using
    // sessions as data-plane credentials, so /-/whoami must reject it.
    const signIn = await request(server)
      .post('/api/auth/sign-in/email')
      .send({ email, password })
      .expect(200);
    expect(signIn.body.token).not.toMatch(/^neom_/);

    const res = await request(server)
      .get('/-/whoami')
      .set('Authorization', `Bearer ${signIn.body.token}`)
      .expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });
});

async function findUserId(db: Kysely<unknown>, email: string): Promise<string | null> {
  const row = await (db as Kysely<{ user: { id: string; email: string } }>)
    .selectFrom('user')
    .select('id')
    .where('email', '=', email)
    .executeTakeFirst();
  return row?.id ?? null;
}
