/**
 * RG-0-3 e2e — migrations + GET /health + GET /-/v1/registry-info over HTTP.
 *
 * Runs only when DATABASE_URL is set (compose pg, see docker-compose.dev.yml):
 *   DATABASE_URL=postgres://registry:registry@127.0.0.1:54329/registry
 * Without it the whole suite is skipped and `pnpm test` stays green in CI
 * environments without a database.
 */
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { Kysely, PostgresDialect } from 'kysely';
import type { QueryResult } from 'pg';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { migrateToLatest } from '../src/db/migrate';

const DATABASE_URL = process.env.DATABASE_URL?.trim();

const DOMAIN_TABLES = [
  'audit_log',
  'dist_tags',
  'downloads_daily',
  'package_versions',
  'packages',
  'reports',
] as const;

// @types/jest 30 has no typed describe.skipIf; the ternary is the canonical
// gated-suite pattern (runtime-identical to describe.skipIf).
const describeDb: jest.Describe = DATABASE_URL ? describe : describe.skip;

describeDb('registry e2e (RG-0-3)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: Kysely<unknown>;

  beforeAll(async () => {
    if (!DATABASE_URL) return;

    // Pin env for exact registry-info assertions, and satisfy appConfig()'s
    // required keys before the app boots.
    process.env.BETTER_AUTH_SECRET ??= 'e2e-test-secret';
    process.env.REGISTRY_NAME = 'E2E Registry';
    process.env.ALLOW_PRIVATE_PACKAGES = 'true';
    process.env.MAX_TARBALL_MB = '25';
    process.env.MAX_FILES = '111';
    process.env.MAX_DEPENDENCIES = '7';

    pool = new Pool({ connectionString: DATABASE_URL, max: 1 });
    db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
    await migrateToLatest(db);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    // Same Swagger registration as production main.ts (RG-3-4); specifier via
    // variable (jest wants extensionless runtime resolution).
    const swaggerPath = '../src/modules/registry/swagger.setup';
    const { registerSwagger } = (await import(swaggerPath)) as typeof import(
      '../src/modules/registry/swagger.setup.js'
    );
    registerSwagger(app, moduleRef.get(ConfigService));
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    // Kysely owns the pool (PostgresDialect) — destroy() ends it.
    await db?.destroy();
  });

  it('applied the §6.1 domain tables', async () => {
    const res: QueryResult<{ table_name: string }> = await pool.query(
      "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
    );
    const tables = res.rows.map((r) => r.table_name);
    for (const table of DOMAIN_TABLES) {
      expect(tables).toContain(table);
    }
  });

  it('GET /health returns ok while the DB is reachable', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toEqual({
      status: 'ok',
      db: true,
      uptimeSeconds: expect.any(Number),
    });
    expect(Number.isInteger(res.body.uptimeSeconds)).toBe(true);
  });

  it('GET /-/v1/registry-info returns the §7.1 capability payload from env', async () => {
    const res = await request(app.getHttpServer()).get('/-/v1/registry-info').expect(200);
    expect(res.body).toEqual({
      schema: 1,
      name: 'E2E Registry',
      capabilities: {
        search: true,
        distTags: true,
        deprecate: true,
        privatePackages: true,
      },
      authModes: ['bearer', 'anonymous'],
      limits: { maxTarballMb: 25, maxFiles: 111, maxDependencies: 7 },
    });
  });

  it('migrateToLatest is idempotent on replay (no migrations executed)', async () => {
    const results = await migrateToLatest(db);
    expect(results).toEqual([]);
  });

  it('GET /api-docs-json exposes the R-P3 protocol surface with bearer security (RG-3-4)', async () => {
    const res = await request(app.getHttpServer()).get('/api-docs-json').expect(200);
    const paths = Object.keys(res.body.paths ?? {});
    for (const path of [
      '/-/v1/registry-info',
      '/-/v1/search',
      '/-/v1/me/packages',
      '/-/v1/report',
      '/-/v1/downloads/point/last-week/{id}',
      '/users/{username}/packages',
      '/packages/{id}',
      '/packages/{id}/versions/{version}',
      '/-/package/{id}/deprecate',
      '/admin/users',
      '/admin/reports/{id}/disposition',
      '/admin/packages/{id}/versions/{version}',
    ]) {
      expect(paths).toContain(path);
    }
    // Bearer auth annotation (RG-3-4): publish is a protected endpoint.
    expect(
      res.body.paths['/packages/{id}']?.put?.security?.some(
        (s: Record<string, string[]>) => 'bearer' in s,
      ),
    ).toBe(true);
    expect(res.body.components?.securitySchemes?.bearer?.type).toBe('http');
  });
});
