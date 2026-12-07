/**
 * GovernanceService — R-P3 (RG-3-2) publish governance (§8):
 *   deprecate :id {versions|all, message|null}   (§8.3)
 *   unpublish   DELETE :id/versions/:version     (§8.2 72h window,
 *                depended_on protection, last-version tombstone)
 *   report      anonymous abuse reports          (§8.4, IP-limited upstream)
 *
 * Every mutation lands in audit_log (§8.4 "治理留痕"). The admin surface
 * (RG-3-3) reuses unpublish with `adminBypass: true` — identical depended_on
 * protection, no 72h limit.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import semver from 'semver';
import { apiError } from '../../common/api-error';
import { PACKAGE_ID_PATTERN } from '../../common/manifest-constants';
import { DB } from '../../db';
import type { JsonObject } from '../../db/types';
import type { AuthedUser } from './bearer';
import { asRegistryDb, type RegistryDb } from './db-views';
import { PackagesReadService } from './packages-read.service';
import type { PackageVersionRow } from './read-rows';
import { StorageService } from '../storage/storage.service';
import { pickLatestVersion } from './version-utils';

/** §8.2: owner unpublish window after publishing. */
export const UNPUBLISH_WINDOW_HOURS = 72;
export const UNPUBLISH_WINDOW_MS = UNPUBLISH_WINDOW_HOURS * 3600 * 1000;

/** Deprecate message cap — the design fixes no value; manifest cap scale. */
export const DEPRECATE_MESSAGE_MAX_CHARS = 1000;
export const REPORT_REASON_MAX_CHARS = 2000;
export const REPORT_DETAIL_MAX_CHARS = 8000;

export interface DeprecateResult {
  id: string;
  versions: string[] | 'all';
  message: string | null;
}

export interface UnpublishResult {
  id: string;
  version: string;
  unpublishedAt: string;
  /** true when this was the last live version → whole-package tombstone. */
  packageTombstoned: boolean;
}

/** One referencing version of an unpublish-blocked package. */
export interface DependentRef {
  packageId: string;
  version: string;
  range: string;
  via: 'dependencies' | 'services';
}

export interface ReportResult {
  id: string;
  packageId: string;
  status: 'open';
}

export interface UnpublishOptions {
  /** Admin surface (RG-3-3): skips the 72h window; guard already role-checked. */
  adminBypass?: boolean;
}

@Injectable()
export class GovernanceService {
  private readonly logger = new Logger(GovernanceService.name);

  constructor(
    @Inject(DB) private readonly db: Kysely<unknown>,
    @Inject(PackagesReadService) private readonly read: PackagesReadService,
    @Inject(StorageService) private readonly storage: StorageService,
  ) {}

  // ---- deprecate (§8.3) -----------------------------------------------------

  /**
   * POST /-/package/:id/deprecate — owner only. `{versions: ["1.0.0"], message}`
   * per-version, `{versions: "all", message}` whole package (also sets the
   * package-level deprecated_message), `message: null` un-deprecates.
   */
  async deprecate(user: AuthedUser, packageId: string, body: unknown): Promise<DeprecateResult> {
    if (user.banned) throw apiError.banned();
    const pkg = await this.read.loadVisiblePackage(packageId, user);
    if (pkg === null) throw apiError.notFound(`Package ${packageId} not found`);
    const author = pkg.id.split('.')[0] ?? '';
    if (author !== user.username) throw apiError.namespaceMismatch(author, user.username);

    const { versions, message } = this.parseDeprecateBody(body);
    if (versions !== 'all') {
      const existing = await this.listVersions(pkg.id);
      const issues = versions.filter((v) => !existing.has(v)).map((v) => `unknown version '${v}'`);
      if (issues.length > 0) throw apiError.invalidVersions('unknown versions in deprecate payload', issues);
    }

    const applied = versions;
    await asRegistryDb(this.db).transaction().execute(async (trx) => {
      const db = trx as unknown as RegistryDb;
      if (applied === 'all') {
        await db
          .updateTable('package_versions')
          .set({ deprecated_message: message })
          .where('package_id', '=', pkg.id)
          .execute();
        await db
          .updateTable('packages')
          .set({ deprecated_message: message, updated_at: new Date() })
          .where('id', '=', pkg.id)
          .execute();
      } else {
        for (const version of applied) {
          await db
            .updateTable('package_versions')
            .set({ deprecated_message: message })
            .where('package_id', '=', pkg.id)
            .where('version', '=', version)
            .execute();
        }
        await db
          .updateTable('packages')
          .set({ updated_at: new Date() })
          .where('id', '=', pkg.id)
          .execute();
      }
      await db
        .insertInto('audit_log')
        .values({
          actor: user.id,
          action: 'deprecate',
          subject: pkg.id,
          detail: { versions: applied === 'all' ? 'all' : applied, message } as JsonObject,
        })
        .execute();
    });

    return { id: pkg.id, versions: applied, message };
  }

  private parseDeprecateBody(body: unknown): { versions: string[] | 'all'; message: string | null } {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw apiError.invalidRequest(
        'body must be {"versions": string[] | "all", "message": string | null}',
      );
    }
    const raw = body as { versions?: unknown; message?: unknown };

    let message: string | null = null;
    if (typeof raw.message === 'string') {
      if (raw.message.length > DEPRECATE_MESSAGE_MAX_CHARS) {
        throw apiError.invalidRequest(
          `message exceeds the ${DEPRECATE_MESSAGE_MAX_CHARS} character limit`,
        );
      }
      message = raw.message;
    } else if (raw.message !== null && raw.message !== undefined) {
      throw apiError.invalidRequest('message must be a string or null');
    }

    if (raw.versions === 'all') return { versions: 'all', message };
    if (!Array.isArray(raw.versions) || raw.versions.length === 0) {
      throw apiError.invalidRequest(
        'versions must be a non-empty array of version strings or "all"',
      );
    }
    const versions: string[] = [];
    for (const entry of raw.versions) {
      if (typeof entry !== 'string' || entry.length === 0) {
        throw apiError.invalidRequest('versions must contain only version strings');
      }
      if (!versions.includes(entry)) versions.push(entry);
    }
    return { versions, message };
  }

  // ---- unpublish (§8.2) -------------------------------------------------------

  /**
   * DELETE /packages/:id/versions/:version — owner within 72h of publishing,
   * admin any time. Blocked with 409 depended_on while any other LIVE
   * version's dependencies/services range satisfies the target version.
   * Withdrawing the last live version tombstones the whole package
   * (dist-tags cleared, versions keep unpublishedAt markers, name never
   * released — same (id, version) republish stays 409 via row immutability).
   */
  async unpublish(
    user: AuthedUser,
    packageId: string,
    version: string,
    options: UnpublishOptions = {},
  ): Promise<UnpublishResult> {
    const adminBypass = options.adminBypass === true;
    if (user.banned) throw apiError.banned();

    const pkg = await this.read.loadVisiblePackage(packageId, user);
    if (pkg === null) throw apiError.notFound(`Package ${packageId} not found`);
    const author = pkg.id.split('.')[0] ?? '';
    const isOwner = author === user.username;
    const isAdmin = adminBypass || user.role === 'admin';
    if (!isOwner && !isAdmin) throw apiError.namespaceMismatch(author, user.username);

    const row = await this.loadVersion(pkg.id, version);
    if (row === null) throw apiError.notFound(`Version ${version} of ${pkg.id} not found`);
    if (row.unpublished_at !== null) {
      throw apiError.notFound(`Version ${version} of ${pkg.id} is already unpublished`);
    }
    if (!isAdmin && row.published_at.getTime() <= Date.now() - UNPUBLISH_WINDOW_MS) {
      throw apiError.unpublishedWindow(row.published_at, UNPUBLISH_WINDOW_HOURS);
    }

    const dependents = await this.findDependents(pkg.id, version);
    if (dependents.length > 0) throw apiError.dependedOn(dependents);

    const unpublishedAt = new Date();
    let tombstoned = false;
    await asRegistryDb(this.db).transaction().execute(async (trx) => {
      const db = trx as unknown as RegistryDb;
      await db
        .updateTable('package_versions')
        .set({ unpublished_at: unpublishedAt })
        .where('package_id', '=', pkg.id)
        .where('version', '=', version)
        .execute();

      const remaining = await db
        .selectFrom('package_versions')
        .select('version')
        .where('package_id', '=', pkg.id)
        .where('unpublished_at', 'is', null)
        .execute();

      if (remaining.length === 0) {
        // Last live version withdrawn → whole-package tombstone (§8.2):
        // dist-tags cleared, packages row keeps the marker. The version rows
        // (and their (id, version) immutability) stay forever.
        tombstoned = true;
        await db.deleteFrom('dist_tags').where('package_id', '=', pkg.id).execute();
        await db
          .updateTable('packages')
          .set({ unpublished_at: unpublishedAt, updated_at: unpublishedAt })
          .where('id', '=', pkg.id)
          .execute();
      } else {
        // If `latest` pointed at the withdrawn version, recompute it (§7.3
        // step 9 rule: highest remaining live semver).
        const latestTag = await db
          .selectFrom('dist_tags')
          .select('version')
          .where('package_id', '=', pkg.id)
          .where('tag', '=', 'latest')
          .executeTakeFirst();
        if (latestTag && !remaining.some((r) => r.version === latestTag.version)) {
          const next = pickLatestVersion(remaining.map((r) => r.version));
          if (next !== null) {
            await db
              .updateTable('dist_tags')
              .set({ version: next })
              .where('package_id', '=', pkg.id)
              .where('tag', '=', 'latest')
              .execute();
          }
        }
        await db
          .updateTable('packages')
          .set({ updated_at: unpublishedAt })
          .where('id', '=', pkg.id)
          .execute();
      }

      await db
        .insertInto('audit_log')
        .values({
          actor: user.id,
          action: 'unpublish',
          subject: `${pkg.id}@${version}`,
          detail: {
            admin: isAdmin,
            tombstone: tombstoned,
            dependentsChecked: dependents.length,
          } as JsonObject,
        })
        .execute();
    });

    // DB first, object storage second (§8.2 note): the version is already
    // unreachable (read paths answer 404 for unpublished_at rows), so a
    // failed delete at worst leaves an orphan object — never a live version
    // without bytes.
    try {
      await this.storage.deleteTarball(pkg.id, version);
    } catch (error) {
      this.logger.warn(
        `tarball delete failed for ${pkg.id}@${version}: ${(error as Error).message}`,
      );
    }

    return {
      id: pkg.id,
      version,
      unpublishedAt: unpublishedAt.toISOString(),
      packageTombstoned: tombstoned,
    };
  }

  /**
   * Every LIVE version (of any package) whose dependencies/services range
   * satisfies `version` of `packageId` (§8.2 "依赖保护"). Publish validation
   * guarantees ranges parse, but satisfies() stays defensive against
   * historical/foreign rows.
   */
  async findDependents(packageId: string, version: string): Promise<DependentRef[]> {
    const rows = await sql<{
      package_id: string;
      version: string;
      dependencies: Record<string, unknown> | null;
      services: Record<string, unknown> | null;
    }>`
      SELECT package_id, version, dependencies, services
      FROM package_versions
      WHERE unpublished_at IS NULL
        AND NOT (package_id = ${packageId} AND version = ${version})
        AND (dependencies ? ${packageId} OR services ? ${packageId})
    `.execute(this.db);

    const dependents: DependentRef[] = [];
    for (const row of rows.rows) {
      const deps = row.dependencies ?? {};
      const svcs = row.services ?? {};
      const depRange = deps[packageId];
      if (typeof depRange === 'string' && satisfiesSafe(version, depRange)) {
        dependents.push({ packageId: row.package_id, version: row.version, range: depRange, via: 'dependencies' });
      }
      const svcRange = svcs[packageId];
      if (typeof svcRange === 'string' && satisfiesSafe(version, svcRange)) {
        dependents.push({ packageId: row.package_id, version: row.version, range: svcRange, via: 'services' });
      }
    }
    return dependents;
  }

  // ---- report (§8.4) ----------------------------------------------------------

  /** POST /-/v1/report — anonymous (rate limited upstream, 5/day/IP). */
  async report(body: unknown): Promise<ReportResult> {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw apiError.invalidRequest('body must be {"packageId", "reason", "detail"?}');
    }
    const raw = body as { packageId?: unknown; reason?: unknown; detail?: unknown };

    const packageId = typeof raw.packageId === 'string' ? raw.packageId : '';
    if (!PACKAGE_ID_PATTERN.test(packageId)) {
      throw apiError.invalidRequest('packageId must be a <author>.<name> package id');
    }
    const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
    if (reason.length === 0) throw apiError.invalidRequest('reason is required');
    if (reason.length > REPORT_REASON_MAX_CHARS) {
      throw apiError.invalidRequest(`reason exceeds the ${REPORT_REASON_MAX_CHARS} character limit`);
    }
    if (
      raw.detail !== undefined &&
      raw.detail !== null &&
      typeof raw.detail !== 'string'
    ) {
      throw apiError.invalidRequest('detail must be a string when present');
    }
    let detail: string | null = null;
    if (typeof raw.detail === 'string') {
      if (raw.detail.length > REPORT_DETAIL_MAX_CHARS) {
        throw apiError.invalidRequest(
          `detail exceeds the ${REPORT_DETAIL_MAX_CHARS} character limit`,
        );
      }
      detail = raw.detail;
    }

    // Anonymous view: reporting must not leak private packages (§7.1 gate).
    const pkg = await this.read.loadVisiblePackage(packageId, null);
    if (pkg === null) throw apiError.notFound(`Package ${packageId} not found`);

    const db: RegistryDb = asRegistryDb(this.db);
    const inserted = await db
      .insertInto('reports')
      .values({ package_id: pkg.id, reporter: null, reason, detail })
      .returning('id')
      .executeTakeFirst();
    return { id: inserted?.id ?? '', packageId: pkg.id, status: 'open' };
  }

  // ---- helpers ----------------------------------------------------------------

  private async loadVersion(packageId: string, version: string): Promise<PackageVersionRow | null> {
    const db: RegistryDb = asRegistryDb(this.db);
    const row = await db
      .selectFrom('package_versions')
      .selectAll()
      .where('package_id', '=', packageId)
      .where('version', '=', version)
      .executeTakeFirst();
    return row ?? null;
  }

  private async listVersions(packageId: string): Promise<Set<string>> {
    const db: RegistryDb = asRegistryDb(this.db);
    const rows = await db
      .selectFrom('package_versions')
      .select('version')
      .where('package_id', '=', packageId)
      .execute();
    return new Set(rows.map((r) => r.version));
  }
}

/** semver.satisfies that never throws (invalid range → not a dependent). */
function satisfiesSafe(version: string, range: string): boolean {
  try {
    return semver.satisfies(version, range, { includePrerelease: false });
  } catch {
    return false;
  }
}
