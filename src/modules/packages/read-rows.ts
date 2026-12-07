/**
 * Row aliases the read/publish paths select from the domain tables
 * (src/db/types.ts column semantics: timestamptz → Date, bigint → string).
 * Kept separate from packument.ts so both the services and tests can share
 * the shapes without importing the builder module.
 */
import type { DistTagsTable, PackageVersionsTable, PackagesTable } from '../../db/types';
import type { Selectable } from 'kysely';

export type PackageRow = Selectable<PackagesTable>;
export type PackageVersionRow = Selectable<PackageVersionsTable>;
export type DistTagRow = Selectable<DistTagsTable>;
