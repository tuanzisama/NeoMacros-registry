/**
 * 0001_domain_tables — registry domain tables (docs/registry-design.md §6.1, RG-0-3).
 *
 * DESIGN DECISION — no database-level foreign keys:
 * `owner_user_id` (packages), `published_by` (package_versions) and `reporter`
 * (reports) reference the better-auth `user` table, whose schema is generated
 * and managed by `@better-auth/cli` outside our migrations (RG-0-2), at an
 * indeterminate time relative to this file. Adding FK constraints here would
 * break migration ordering on clean databases (this migration can run before
 * the auth tables exist) and would couple our schema to a CLI-managed table.
 * Referential integrity for those columns is therefore enforced at the
 * application layer (publish/report flows only accept user ids that came from
 * better-auth). The same applies to better-auth's own tables, which do not
 * reference ours either.
 *
 * Kysely 0.29 notes:
 *  - DDL goes through `db.schema.*` builders; every statement ends with `.execute()`.
 *  - Raw-SQL defaults need `sql`...``: `defaultTo(sql`gen_random_uuid()`)`,
 *    `defaultTo(sql`now()`)`, `defaultTo(sql`'{}'::jsonb`)`.
 *  - `gen_random_uuid()` is built into PostgreSQL 13+ (PG16 per §12) — pgcrypto
 *    is NOT required.
 *  - Index builder is `createIndex(name).on(table).column(col)` — the table
 *    method is `.on()`, not `.table()`.
 */
import { sql } from 'kysely';
import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('packages')
    .addColumn('id', 'varchar', (col) => col.primaryKey()) // = package_id (`author.name`)
    .addColumn('owner_user_id', 'varchar', (col) => col.notNull()) // better-auth user.id — no FK, see header
    .addColumn('visibility', 'varchar', (col) =>
      col.notNull().defaultTo('public').check(sql`visibility in ('public', 'private')`),
    )
    .addColumn('deprecated_message', 'text')
    .addColumn('downloads_total', 'bigint', (col) => col.notNull().defaultTo(0))
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('updated_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .execute();

  await db.schema
    .createIndex('packages_owner_user_id_idx')
    .on('packages')
    .column('owner_user_id')
    .execute();

  await db.schema
    .createTable('package_versions')
    .addColumn('package_id', 'varchar', (col) => col.notNull())
    .addColumn('version', 'varchar', (col) => col.notNull())
    .addColumn('manifest', 'jsonb', (col) => col.notNull()) // normalized neomacro.json
    .addColumn('dependencies', 'jsonb', (col) => col.notNull().defaultTo(sql`'{}'::jsonb`))
    .addColumn('services', 'jsonb', (col) => col.notNull().defaultTo(sql`'{}'::jsonb`))
    .addColumn('engines', 'jsonb', (col) => col.notNull().defaultTo(sql`'{}'::jsonb`))
    .addColumn('changelog', 'text')
    .addColumn('readme', 'text') // <= 256 KiB, enforced at publish (§8.1)
    .addColumn('sha256', 'char(64)', (col) => col.notNull())
    .addColumn('size', 'integer', (col) => col.notNull())
    .addColumn('file_count', 'integer', (col) => col.notNull())
    .addColumn('published_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('published_by', 'varchar', (col) => col.notNull()) // better-auth user.id — no FK, see header
    .addColumn('deprecated_message', 'text')
    .addPrimaryKeyConstraint('package_versions_pk', ['package_id', 'version'])
    .execute();

  // Per §6.1 the design asks for an index on package_id; the composite PK's
  // leftmost prefix already covers package_id lookups, but the explicit index
  // is kept to match the documented schema (cheap, no semantic impact).
  await db.schema
    .createIndex('package_versions_package_id_idx')
    .on('package_versions')
    .column('package_id')
    .execute();

  await db.schema
    .createTable('dist_tags')
    .addColumn('package_id', 'varchar', (col) => col.notNull())
    .addColumn('tag', 'varchar', (col) => col.notNull()) // `latest` is auto-maintained on publish
    .addColumn('version', 'varchar', (col) => col.notNull())
    .addPrimaryKeyConstraint('dist_tags_pk', ['package_id', 'tag'])
    .execute();

  await db.schema
    .createTable('downloads_daily')
    .addColumn('package_id', 'varchar', (col) => col.notNull())
    .addColumn('day', 'date', (col) => col.notNull())
    .addColumn('count', 'bigint', (col) => col.notNull().defaultTo(0))
    .addPrimaryKeyConstraint('downloads_daily_pk', ['package_id', 'day'])
    .execute();

  await db.schema
    .createTable('reports')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('package_id', 'varchar', (col) => col.notNull())
    .addColumn('reporter', 'varchar') // better-auth user.id or null for anonymous — no FK, see header
    .addColumn('reason', 'varchar', (col) => col.notNull())
    .addColumn('detail', 'text')
    .addColumn('status', 'varchar', (col) => col.notNull().defaultTo('open')) // open/resolved/dismissed, admin workflow (§8.4)
    // §6.1 lists created_at without NOT NULL for reports (unlike the other
    // tables) — kept exactly as specified: nullable with a now() default.
    .addColumn('created_at', 'timestamptz', (col) => col.defaultTo(sql`now()`))
    .execute();

  await db.schema
    .createIndex('reports_package_id_status_idx')
    .on('reports')
    .columns(['package_id', 'status'])
    .execute();

  await db.schema
    .createTable('audit_log')
    .addColumn('id', 'bigserial', (col) => col.primaryKey())
    .addColumn('actor', 'varchar', (col) => col.notNull())
    .addColumn('action', 'varchar', (col) => col.notNull()) // publish/unpublish/deprecate/tag/ban/...
    .addColumn('subject', 'varchar', (col) => col.notNull())
    .addColumn('detail', 'jsonb')
    .addColumn('at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .execute();

  await db.schema.createIndex('audit_log_at_idx').on('audit_log').column('at').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Reverse creation order; indexes are dropped with their tables.
  await db.schema.dropTable('audit_log').ifExists().execute();
  await db.schema.dropTable('reports').ifExists().execute();
  await db.schema.dropTable('downloads_daily').ifExists().execute();
  await db.schema.dropTable('dist_tags').ifExists().execute();
  await db.schema.dropTable('package_versions').ifExists().execute();
  await db.schema.dropTable('packages').ifExists().execute();
}
