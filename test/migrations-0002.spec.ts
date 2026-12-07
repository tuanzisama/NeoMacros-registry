/**
 * RG-3-1/RG-3-2 — migration 0002_search_index.sql tests (R-P3):
 *   - schema objects exist after migrateToLatest (extension, columns, indexes)
 *   - replay idempotency: migrateToLatest() no-ops AND a direct re-run of
 *     up() against the migrated database is a safe no-op (every statement is
 *     IF [NOT] EXISTS / re-derivable backfill)
 *   - backfill correctness: denormalized columns are derived from the latest
 *     version's manifest (keywords lowercased), author from the id
 *
 * Gates: DATABASE_URL (compose pg) — otherwise the suite skips 0-failure.
 */
import vm from 'node:vm';
import { Kysely, PostgresDialect } from 'kysely';
import type { QueryResult } from 'pg';
import { Pool } from 'pg';

const DATABASE_URL = process.env.DATABASE_URL?.trim() ?? '';

const vmWithModules = vm as typeof vm & {
  SourceTextModule?: { prototype: { hasAsyncGraph?: unknown } };
};
const canRequireEsm =
  typeof vmWithModules.SourceTextModule === 'function' &&
  typeof vmWithModules.SourceTextModule.prototype.hasAsyncGraph === 'function';
const canRun = DATABASE_URL.length > 0 && canRequireEsm;
const describeDb: jest.Describe = canRun ? describe : describe.skip;

const migrationPath = '../src/db/migrations/0002_search_index.sql';
// Specifier via variable (as in publish.e2e-spec): TS nodenext would demand
// ".js" spellings on literal dynamic imports, while jest wants extensionless
// runtime resolution.
const migratePath = '../src/db/migrate';
type MigrateModule = typeof import('../src/db/migrate.js');
type MigrationModule = typeof import('../src/db/migrations/0002_search_index.sql.js');

describeDb('migration 0002_search_index (RG-3-1)', () => {
  let pool: Pool;
  let db: Kysely<unknown>;

  const loadMigrate = async (): Promise<MigrateModule['migrateToLatest']> => {
    const mod = (await import(migratePath)) as MigrateModule;
    return mod.migrateToLatest;
  };
  const loadMigration = async (): Promise<MigrationModule> =>
    (await import(migrationPath)) as MigrationModule;

  const query = async <T extends Record<string, unknown>>(text: string): Promise<T[]> => {
    const res: QueryResult<T> = await pool.query(text);
    return res.rows;
  };

  beforeAll(async () => {
    if (!canRun) return;
    pool = new Pool({ connectionString: DATABASE_URL, max: 1 });
    db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
    const migrateToLatest = await loadMigrate();
    await migrateToLatest(db);
  });

  afterAll(async () => {
    await db?.destroy();
  });

  it('created the pg_trgm extension and the search/tombstone columns', async () => {
    const ext = await query<{ extname: string }>(
      "SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'",
    );
    expect(ext).toHaveLength(1);

    const columns = await query<{ column_name: string; table_name: string }>(
      `SELECT column_name, table_name FROM information_schema.columns
       WHERE table_schema = 'public' AND (
         (table_name = 'packages' AND column_name IN ('title','description','keywords','author','unpublished_at'))
         OR (table_name = 'package_versions' AND column_name = 'unpublished_at'))`,
    );
    expect(columns).toHaveLength(6); // 5 on packages + 1 on package_versions
  });

  it('created the trgm/jsonb/btree indexes', async () => {
    const indexes = await query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN (
         'packages_title_trgm_idx','packages_description_trgm_idx','packages_id_trgm_idx',
         'packages_keywords_gin_idx','packages_author_idx',
         'package_versions_dependencies_gin_idx','package_versions_services_gin_idx')`,
    );
    expect(indexes).toHaveLength(7);
  });

  it('migrateToLatest replay is a no-op', async () => {
    const migrateToLatest = await loadMigrate();
    const results = await migrateToLatest(db);
    expect(results).toEqual([]);
  });

  it('re-running up() directly is idempotent (safe on a migrated database)', async () => {
    const migration = await loadMigration();
    await expect(migration.up(db)).resolves.toBeUndefined();
    const migrateToLatest = await loadMigrate();
    expect(await migrateToLatest(db)).toEqual([]);
  });

  it('backfills denormalized columns from the latest version manifest (keywords lowercased)', async () => {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const pkgId = `backfill${suffix}.probe`;
    const author = `backfill${suffix}`;

    // Seed a package + version + latest tag the raw way (bypassing publish).
    await pool.query(
      `INSERT INTO packages (id, owner_user_id, visibility) VALUES ($1, 'user-backfill', 'public')`,
      [pkgId],
    );
    await pool.query(
      `INSERT INTO package_versions (package_id, version, manifest, sha256, size, file_count, published_by)
       VALUES ($1, '1.0.0', $2::jsonb, $3, 1, 1, 'user-backfill')`,
      [
        pkgId,
        JSON.stringify({
          package_id: pkgId,
          version: '1.0.0',
          name: pkgId.split('.')[1],
          description: 'backfill probe',
          keywords: ['HUD', 'Coords'],
        }),
        'a'.repeat(64),
      ],
    );
    await pool.query(
      `INSERT INTO dist_tags (package_id, tag, version) VALUES ($1, 'latest', '1.0.0')`,
      [pkgId],
    );

    const migration = await loadMigration();
    await migration.up(db);

    const rows = await query<{
      title: string | null;
      description: string | null;
      keywords: unknown;
      author: string | null;
    }>(`SELECT title, description, keywords, author FROM packages WHERE id = '${pkgId}'`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      title: 'probe',
      description: 'backfill probe',
      keywords: ['hud', 'coords'],
      author,
    });

    // Cleanup so repeat runs stay clean.
    await pool.query(`DELETE FROM dist_tags WHERE package_id = '${pkgId}'`);
    await pool.query(`DELETE FROM package_versions WHERE package_id = '${pkgId}'`);
    await pool.query(`DELETE FROM packages WHERE id = '${pkgId}'`);
  });
});
