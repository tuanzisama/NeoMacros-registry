/**
 * 0002_search_index.sql — search denormalization + governance columns (R-P3,
 * RG-3-1/RG-3-2; docs/registry-design.md §7.1 search, §8.2 tombstone).
 *
 * Contents:
 *  1. `pg_trgm` extension (trusted in PG13+, so the DB owner can create it)
 *     powering relevance scoring and LIKE/ILIKE acceleration (B-R6).
 *  2. Denormalized search columns on `packages` — title / description /
 *     keywords / author — filled by the publish path from the latest
 *     version's manifest (publish.service persistTransaction) and backfilled
 *     here for existing rows (self-installing migration: the DB is the only
 *     state a migration may rely on).
 *  3. Tombstone columns (§8.2 "versions 留 unpublishedAt 标记", "包标记
 *     unpublished"): package_versions.unpublished_at per withdrawn version,
 *     packages.unpublished_at when the LAST version is withdrawn.
 *  4. Indexes: GIN trgm on title/description/id (relevance + ILIKE),
 *     GIN jsonb on keywords (keyword filter) and on package_versions
 *     dependencies/services (the reverse "who depends on me" lookup that
 *     backs the unpublish 409 depended_on rule, §8.2) + btree on author.
 *
 * Every statement is IF [NOT] EXISTS / idempotent so a manual re-run (or a
 * replay against a database where the migration row was lost) is a no-op —
 * asserted by test/migrations-0002.spec.ts.
 *
 * The `.sql` suffix in the file name marks "raw SQL inside"; the Kysely
 * migrator records it as "0002_search_index.sql" (TsFileMigrationProvider
 * strips only the final .ts).
 */
import { sql } from 'kysely';
import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`.execute(db);

  // -- packages: denormalized search columns (backfilled below) -------------
  await sql`ALTER TABLE packages ADD COLUMN IF NOT EXISTS title text`.execute(db);
  await sql`ALTER TABLE packages ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT ''`.execute(db);
  await sql`ALTER TABLE packages ADD COLUMN IF NOT EXISTS keywords jsonb NOT NULL DEFAULT '[]'::jsonb`.execute(db);
  await sql`ALTER TABLE packages ADD COLUMN IF NOT EXISTS author varchar`.execute(db);
  // -- tombstone columns (§8.2) ---------------------------------------------
  await sql`ALTER TABLE packages ADD COLUMN IF NOT EXISTS unpublished_at timestamptz`.execute(db);
  await sql`ALTER TABLE package_versions ADD COLUMN IF NOT EXISTS unpublished_at timestamptz`.execute(db);

  // -- indexes ---------------------------------------------------------------
  await sql`CREATE INDEX IF NOT EXISTS packages_title_trgm_idx ON packages USING gin (title gin_trgm_ops)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS packages_description_trgm_idx ON packages USING gin (description gin_trgm_ops)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS packages_id_trgm_idx ON packages USING gin (id gin_trgm_ops)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS packages_keywords_gin_idx ON packages USING gin (keywords)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS packages_author_idx ON packages (author)`.execute(db);
  // Reverse-dependency lookups for unpublish (§8.2 depended_on).
  await sql`CREATE INDEX IF NOT EXISTS package_versions_dependencies_gin_idx ON package_versions USING gin (dependencies)`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS package_versions_services_gin_idx ON package_versions USING gin (services)`.execute(db);

  // -- backfill from the latest version's manifest ----------------------------
  // Keywords are stored lowercased (publish path does the same) so the
  // /-/v1/search keywords filter can use plain jsonb containment.
  await sql`
    UPDATE packages AS p SET
      title = COALESCE(v.manifest ->> 'name', split_part(p.id, '.', 2)),
      description = COALESCE(v.manifest ->> 'description', ''),
      keywords = CASE
        WHEN jsonb_typeof(v.manifest -> 'keywords') = 'array' THEN (
          SELECT COALESCE(jsonb_agg(lower(j)), '[]'::jsonb)
          FROM jsonb_array_elements_text(v.manifest -> 'keywords') AS j
        )
        ELSE '[]'::jsonb
      END,
      author = split_part(p.id, '.', 1)
    FROM dist_tags AS t
    JOIN package_versions AS v
      ON v.package_id = t.package_id AND v.version = t.version
    WHERE t.tag = 'latest' AND t.package_id = p.id
  `.execute(db);

  // Fallback for rows with no `latest` tag (none in practice): identity is
  // always derivable from the package id (`author.name`).
  await sql`UPDATE packages SET author = split_part(id, '.', 1) WHERE author IS NULL`.execute(db);
  await sql`UPDATE packages SET title = split_part(id, '.', 2) WHERE title IS NULL`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS package_versions_services_gin_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS package_versions_dependencies_gin_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS packages_author_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS packages_keywords_gin_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS packages_id_trgm_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS packages_description_trgm_idx`.execute(db);
  await sql`DROP INDEX IF EXISTS packages_title_trgm_idx`.execute(db);
  await sql`ALTER TABLE package_versions DROP COLUMN IF EXISTS unpublished_at`.execute(db);
  await sql`ALTER TABLE packages DROP COLUMN IF EXISTS unpublished_at`.execute(db);
  await sql`ALTER TABLE packages DROP COLUMN IF EXISTS author`.execute(db);
  await sql`ALTER TABLE packages DROP COLUMN IF EXISTS keywords`.execute(db);
  await sql`ALTER TABLE packages DROP COLUMN IF EXISTS description`.execute(db);
  await sql`ALTER TABLE packages DROP COLUMN IF EXISTS title`.execute(db);
  // Safe here: only our own search machinery uses trgm operators.
  await sql`DROP EXTENSION IF EXISTS pg_trgm`.execute(db);
}
