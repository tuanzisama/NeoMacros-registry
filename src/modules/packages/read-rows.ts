/**
 * Row aliases the read/publish paths select from the domain tables
 * (src/db/types.ts column semantics: timestamptz → Date, bigint → string).
 * Kept separate from packument.ts so both the services and tests can share
 * the shapes without importing the builder module.
 *
 * R-P3: rows carry the migration-0002 columns (search denormalization +
 * tombstone timestamps) via the V2 view types in db-views.ts.
 */
import type { Selectable } from 'kysely';
import type { RegistryTables } from './db-views';

export type PackageRow = Selectable<RegistryTables['packages']>;
export type PackageVersionRow = Selectable<RegistryTables['package_versions']>;
export type DistTagRow = Selectable<RegistryTables['dist_tags']>;
