/**
 * Kysely table interfaces for the registry domain tables
 * (docs/registry-design.md §6.1; created by src/db/migrations/0001_domain_tables.ts).
 *
 * P0 scope: per-table interfaces only. The aggregate `Database` type is
 * intentionally deferred to R-P2 so the better-auth-managed tables (user/
 * session/account/verification/apikey) can be folded in once their shape
 * lands in-repo. Until then, use these with `Kysely<unknown>` + explicit
 * casts, or plain SQL.
 *
 * Property names mirror the physical column names (snake_case) because
 * Kysely maps interface keys to columns verbatim — there is no camelCase
 * aliasing without a Database type + per-column `Aliased` handling.
 *
 * node-postgres type behaviour baked in below:
 *  - `bigint` (int8) columns arrive as `string` on SELECT.
 *  - `timestamptz` columns arrive as `Date` on SELECT.
 */
import type { ColumnType } from 'kysely';

/** JSON stored in jsonb columns (manifest, engines, dependencies, services, audit detail). */
export interface JsonValue {
  [key: string]: string | number | boolean | null | JsonValue[] | JsonValue;
}
export type JsonObject = JsonValue;

/**
 * bigint: number/string on INSERT, string on SELECT (pg returns int8 as text).
 * Column has a DB default (0) so INSERT may omit it.
 */
type BigIntColumn = ColumnType<string, number | string | undefined, number | string>;

/** timestamptz with DB default now(): Date on SELECT, insert optional. */
type TimestampColumn = ColumnType<Date, Date | string | undefined, Date | string>;

/** jsonb with DB default '{}': insert optional, never null. */
type JsonColumn<T extends JsonObject> = ColumnType<T, T | undefined, T>;

/** Nullable text: null round-trips, insert/update may set null. */
type NullableText = ColumnType<string | null, string | null | undefined, string | null | undefined>;

/** One row of `packages` — a single package (§6.1 "一包一行"). */
export interface PackagesTable {
  /** package_id, e.g. "tuanzi.coord_hud" (= `author.name`, slug §4). */
  id: ColumnType<string, string, string>;
  /** better-auth user.id — no DB-level FK, enforced app-side (see migration header). */
  owner_user_id: ColumnType<string, string, string>;
  visibility: ColumnType<'public' | 'private', 'public' | 'private' | undefined, 'public' | 'private'>;
  deprecated_message: NullableText;
  downloads_total: BigIntColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

/** One row per published version — versions are immutable except deprecated_message. */
export interface PackageVersionsTable {
  package_id: ColumnType<string, string, string>;
  version: ColumnType<string, string, string>;
  /** normalized neomacro.json (§7.4 validation is the source of truth). */
  manifest: ColumnType<JsonObject, JsonObject, JsonObject>;
  dependencies: JsonColumn<JsonObject>;
  services: JsonColumn<JsonObject>;
  engines: JsonColumn<JsonObject>;
  changelog: NullableText;
  /** <= 256 KiB, enforced at publish (§8.1). */
  readme: NullableText;
  /** tarball digest, 64 hex chars (char(64)). */
  sha256: ColumnType<string, string, string>;
  /** tarball size in bytes. */
  size: ColumnType<number, number, number>;
  file_count: ColumnType<number, number, number>;
  published_at: TimestampColumn;
  /** better-auth user.id — no DB-level FK, enforced app-side (see migration header). */
  published_by: ColumnType<string, string, string>;
  deprecated_message: NullableText;
}

/** dist-tags: (package_id, tag) -> version; `latest` auto-maintained on publish. */
export interface DistTagsTable {
  package_id: ColumnType<string, string, string>;
  tag: ColumnType<string, string, string>;
  version: ColumnType<string, string, string>;
}

/** Tarball GET counters, written asynchronously (§6.1 "异步落账"). */
export interface DownloadsDailyTable {
  package_id: ColumnType<string, string, string>;
  /** UTC calendar date (date column). */
  day: ColumnType<string, string, string>;
  count: BigIntColumn;
}

/** Anonymous-allowed abuse reports (§8.4, IP rate limited). */
export interface ReportsTable {
  /** uuid, DB-generated via gen_random_uuid(). */
  id: ColumnType<string, string | undefined, never>;
  package_id: ColumnType<string, string, string>;
  /** better-auth user.id, null for anonymous reports — no DB-level FK. */
  reporter: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  reason: ColumnType<string, string, string>;
  detail: NullableText;
  /** open/resolved/dismissed (admin workflow §8.4). */
  status: ColumnType<string, string | undefined, string>;
  /** Per §6.1 this column carries only the now() default (no NOT NULL) — kept as specified. */
  created_at: TimestampColumn;
}

/** Governance audit trail (§8.4 "治理留痕"). */
export interface AuditLogTable {
  /** bigserial — DB generated, string on SELECT (int8). */
  id: ColumnType<string, string | undefined, never>;
  actor: ColumnType<string, string, string>;
  /** publish/unpublish/deprecate/tag/ban/... */
  action: ColumnType<string, string, string>;
  subject: ColumnType<string, string, string>;
  detail: ColumnType<JsonObject | null, JsonObject | null | undefined, JsonObject | null | undefined>;
  at: TimestampColumn;
}
