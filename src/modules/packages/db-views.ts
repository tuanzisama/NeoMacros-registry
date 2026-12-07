/**
 * Composite Kysely views over the domain tables (src/db/types.ts) plus the
 * better-auth `user` table. The aggregate `Database` type is still deferred
 * (see src/db/types.ts header, R-P0 decision), so services cast the shared
 * `Kysely<unknown>` (DB token) to these views.
 */
import type { Kysely } from 'kysely';
import type {
  AuditLogTable,
  DistTagsTable,
  DownloadsDailyTable,
  JsonObject,
  PackageVersionsTable,
  PackagesTable,
} from '../../db/types';

/** better-auth `user` row (account domain, P0 shape — see whoami.controller). */
export interface AuthUserRow {
  id: string;
  username: string | null;
  displayName: string | null;
  role: string | null;
  banned: boolean | null;
}

/** Domain tables touched by the packages module. */
export interface RegistryTables {
  packages: PackagesTable;
  package_versions: PackageVersionsTable;
  dist_tags: DistTagsTable;
  downloads_daily: DownloadsDailyTable;
  audit_log: AuditLogTable;
}

export interface RegistryDbTables extends RegistryTables {
  user: AuthUserRow;
}

export type RegistryDb = Kysely<RegistryDbTables>;

/** Transaction-scoped alias (same shape; kysely returns Transaction<unknown>). */
export type RegistryTrx = Kysely<RegistryDbTables>;

/** Cast the shared DB token instance to the registry view. */
export function asRegistryDb(db: Kysely<unknown>): RegistryDb {
  return db as unknown as RegistryDb;
}

/** Narrow jsonb values for packument fields. */
export function jsonAsRecord(value: JsonObject): Record<string, unknown> {
  return value as Record<string, unknown>;
}

/** bigint columns arrive as strings — packument needs numbers. */
export function bigintToNumber(value: string): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** UTC calendar day (YYYY-MM-DD) used by downloads_daily. */
export function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** UTC midnight of today — publish quota window (§8.1 "publish 20 次/天"). */
export function utcDayStart(now = new Date()): Date {
  return new Date(`${utcDay(now)}T00:00:00.000Z`);
}
