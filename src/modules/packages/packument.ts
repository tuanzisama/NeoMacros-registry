/**
 * Packument + version-object builders (docs/registry-design.md §7.2, field
 * order mirrors the example). Derived fields:
 *   - title        = latest version manifest.name (slug; the schema has no
 *                    display-name field — RG-P2 report documents the mapping)
 *   - minModVersion= engines.neomacros minimum (server-side derivation)
 *   - mcVersions   = engines.minecraft normalized to an array
 *   - readme       = latest (dist-tags.latest) version's stored README text
 *   - downloads    = packages.downloads_total (the downloads_daily sum cache)
 */
import type { JsonObject } from '../../db/types';
import { bigintToNumber, jsonAsRecord } from './db-views';
import type { ManifestDocument } from './manifest-schema';
import type { PackageVersionRow, PackageRow, DistTagRow } from './read-rows';
import {
  deriveMcVersions,
  deriveMinModVersion,
  manifestObject,
  manifestString,
  manifestStringArray,
  sortVersionsDesc,
} from './version-utils';

export interface PackumentVersionObject {
  version: string;
  engines: Record<string, unknown>;
  minModVersion: string | null;
  mcVersions: string[];
  permissions: string[];
  dependencies: Record<string, unknown>;
  services: Record<string, unknown>;
  changelog: string | null;
  releasedAt: string;
  deprecated: string | null;
  /** §8.2 tombstone marker: set when this version has been unpublished. */
  unpublishedAt?: string;
  dist: {
    tarball: string;
    sha256: string;
    size: number;
    fileCount: number;
  };
}

export interface Packument {
  schema: 1;
  id: string;
  title: string;
  author: string;
  description: string;
  license: string;
  homepage: string;
  supportURL: string;
  keywords: string[];
  visibility: string;
  downloads: number;
  updatedAt: string;
  'dist-tags': Record<string, string>;
  versions: Record<string, PackumentVersionObject>;
  readme: string | null;
}

/** Base URL (scheme://host) used for tarball URLs, derived from the request. */
export function baseUrlOf(req: { protocol: string; headers: Record<string, unknown> }): string {
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto = typeof forwardedProto === 'string' && forwardedProto.length > 0
    ? forwardedProto.split(',')[0]?.trim() ?? req.protocol
    : req.protocol;
  const host = req.headers['x-forwarded-host'] ?? req.headers['host'];
  const hostText = typeof host === 'string' && host.length > 0 ? host : 'localhost';
  return `${proto}://${hostText}`;
}

/** tarball URL per §7.2: <base>/packages/<id>/-/<id>-<version>.tar.gz */
export function tarballUrl(baseUrl: string, packageId: string, version: string): string {
  return `${baseUrl}/packages/${packageId}/-/${packageId}-${version}.tar.gz`;
}

/** One entry of packument.versions (§7.2 version object shape). */
export function buildVersionObject(
  pkg: PackageRow,
  row: PackageVersionRow,
  baseUrl: string,
): PackumentVersionObject {
  const manifest = jsonAsRecord(row.manifest as JsonObject) as ManifestDocument;
  const base: PackumentVersionObject = {
    version: row.version,
    engines: manifestObject(manifest, 'engines'),
    minModVersion: deriveMinModVersion(manifest),
    mcVersions: deriveMcVersions(manifest),
    permissions: manifestStringArray(manifest, 'permissions'),
    dependencies: manifestObject(manifest, 'dependencies'),
    services: manifestObject(manifest, 'services'),
    changelog: row.changelog,
    releasedAt: row.published_at.toISOString(),
    deprecated: row.deprecated_message ?? null,
    dist: {
      tarball: tarballUrl(baseUrl, pkg.id, row.version),
      sha256: row.sha256,
      size: row.size,
      fileCount: row.file_count,
    },
  };
  // §8.2 tombstone: versions of a withdrawn package keep their entry with an
  // unpublishedAt marker (present only when set — dist/dist-tags stay intact
  // so strict parsers keep working; the tarball URL answers 404). Truthy
  // check: DB rows always carry the column, but synthetic test fixtures may
  // omit it (absent = live).
  if (row.unpublished_at) {
    base.unpublishedAt = row.unpublished_at.toISOString();
  }
  return base;
}

/** The full packument (§7.2). */
export function buildPackument(
  pkg: PackageRow,
  versionRows: PackageVersionRow[],
  distTags: DistTagRow[],
  latestRow: PackageVersionRow | null,
  readme: string | null,
  baseUrl: string,
): Packument {
  const distTagsMap: Record<string, string> = {};
  for (const tag of distTags) distTagsMap[tag.tag] = tag.version;

  const versions: Record<string, PackumentVersionObject> = {};
  const rowByVersion = new Map(versionRows.map((row) => [row.version, row] as const));
  for (const version of sortVersionsDesc(versionRows.map((row) => row.version))) {
    const row = rowByVersion.get(version);
    if (row !== undefined) versions[version] = buildVersionObject(pkg, row, baseUrl);
  }

  const latestManifest = latestRow
    ? (jsonAsRecord(latestRow.manifest as JsonObject) as ManifestDocument)
    : {};
  const author = pkg.id.split('.')[0] ?? '';

  return {
    schema: 1,
    id: pkg.id,
    title: manifestString(latestManifest, 'name'),
    author,
    description: manifestString(latestManifest, 'description'),
    license: manifestString(latestManifest, 'license'),
    homepage: manifestString(latestManifest, 'homepage'),
    supportURL: manifestString(latestManifest, 'supportURL'),
    keywords: manifestStringArray(latestManifest, 'keywords'),
    visibility: pkg.visibility,
    downloads: bigintToNumber(pkg.downloads_total),
    updatedAt: pkg.updated_at.toISOString(),
    'dist-tags': distTagsMap,
    versions,
    readme,
  };
}
