/**
 * PackagesReadService — the read side of RG-2-2/2-3: packument, single
 * version, tarball metadata, dist-tags. Visibility gate (§7.1): anonymous or
 * non-owner access to a private package resolves to "not found" (404, 防枚举)
 * — the same shape as a missing package, so existence never leaks.
 */
import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { apiError } from '../../common/api-error';
import { tarballFileName } from '../../common/manifest-constants';
import { DB } from '../../db';
import type { AuthedUser } from './bearer';
import { asRegistryDb, type RegistryDb } from './db-views';
import type { Packument, PackumentVersionObject } from './packument';
import { buildPackument, buildVersionObject } from './packument';
import type { DistTagRow, PackageRow, PackageVersionRow } from './read-rows';

@Injectable()
export class PackagesReadService {
  constructor(@Inject(DB) private readonly db: Kysely<unknown>) {}

  /**
   * Loads the package row with the visibility gate applied. Returns null
   * when the package does not exist OR the requester may not see it (404
   * either way — no existence leak for private packages).
   */
  async loadVisiblePackage(packageId: string, user: AuthedUser | null): Promise<PackageRow | null> {
    const db: RegistryDb = asRegistryDb(this.db);
    const pkg = await db
      .selectFrom('packages')
      .selectAll()
      .where('id', '=', packageId)
      .executeTakeFirst();
    if (!pkg) return null;
    if (pkg.visibility === 'private') {
      const username = user?.username ?? null;
      const owner = username !== null && username === packageId.split('.')[0];
      if (!owner) return null;
    }
    return pkg;
  }

  /** Full packument (§7.2) for a visible package. */
  async getPackument(pkg: PackageRow, baseUrl: string): Promise<Packument> {
    const db: RegistryDb = asRegistryDb(this.db);
    const versionRows = await db
      .selectFrom('package_versions')
      .selectAll()
      .where('package_id', '=', pkg.id)
      .execute();
    const distTags = await db
      .selectFrom('dist_tags')
      .selectAll()
      .where('package_id', '=', pkg.id)
      .execute();

    // readme = the latest version's stored README (§7.2).
    const latestTag = distTags.find((t) => t.tag === 'latest') ?? null;
    const latestRow =
      latestTag !== null
        ? (versionRows.find((v) => v.version === latestTag.version) ?? null)
        : (versionRows[0] ?? null);

    return buildPackument(pkg, versionRows, distTags, latestRow, latestRow?.readme ?? null, baseUrl);
  }

  /**
   * Single version manifest (§7.1 GET /packages/:id/versions/:version).
   * Throws 404 not_found when the version does not exist — or when it has
   * been unpublished (§8.2: withdrawn content answers 404 for everyone,
   * even though its tombstone entry stays in the packument).
   */
  async getVersionObject(
    pkg: PackageRow,
    version: string,
    baseUrl: string,
  ): Promise<{ object: PackumentVersionObject; row: PackageVersionRow }> {
    const db: RegistryDb = asRegistryDb(this.db);
    const row = await db
      .selectFrom('package_versions')
      .selectAll()
      .where('package_id', '=', pkg.id)
      .where('version', '=', version)
      .executeTakeFirst();
    if (!row) throw apiError.notFound(`Version ${version} of ${pkg.id} not found`);
    if (row.unpublished_at !== null) {
      throw apiError.notFound(`Version ${version} of ${pkg.id} is unpublished`);
    }
    return { object: buildVersionObject(pkg, row, baseUrl), row };
  }

  /** All dist-tags of a package (tag → version), `latest` included. */
  async getDistTags(packageId: string): Promise<Record<string, string>> {
    const db: RegistryDb = asRegistryDb(this.db);
    const rows: DistTagRow[] = await db
      .selectFrom('dist_tags')
      .selectAll()
      .where('package_id', '=', packageId)
      .execute();
    const map: Record<string, string> = {};
    for (const row of rows) map[row.tag] = row.version;
    return map;
  }

  /**
   * Resolves a tarball download path (§7.1 GET /packages/:id/-/:file.tar.gz)
   * to its version row. The file name grammar is `<package_id>-<version>.tar.gz`
   * (§7.2 dist.tarball); slugs cannot contain '-', so the split is unambiguous.
   * Returns null when the name does not parse or the version is unknown.
   */
  async resolveTarballFile(
    pkg: PackageRow,
    file: string,
  ): Promise<PackageVersionRow | null> {
    const suffix = '.tar.gz';
    if (!file.endsWith(suffix)) return null;
    const prefix = `${pkg.id}-`;
    if (!file.startsWith(prefix)) return null;
    const version = file.slice(prefix.length, file.length - suffix.length);
    if (version.length === 0) return null;
    const db: RegistryDb = asRegistryDb(this.db);
    const row = await db
      .selectFrom('package_versions')
      .selectAll()
      .where('package_id', '=', pkg.id)
      .where('version', '=', version)
      .executeTakeFirst();
    // §8.2: an unpublished version's tarball is withdrawn for everyone.
    if (row === undefined || row.unpublished_at !== null) return null;
    return row;
  }

  /** The tarball file name for a version (used to double-check the URL). */
  fileNameFor(version: string, pkgId: string): string {
    return tarballFileName(pkgId, version);
  }
}
