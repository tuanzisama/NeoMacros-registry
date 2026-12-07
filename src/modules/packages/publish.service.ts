/**
 * PublishService — the §7.3 ten-step publish pipeline for
 * PUT /packages/:id (RG-2-1). Every step is a private method below, named
 * `step<N>…` to mirror the design table; any failure throws and leaves the
 * system untouched (no S3 object is written before step 9, and step 9
 * compensates a failed transaction by deleting the just-uploaded object).
 *
 * Step 1 (Bearer → user) runs in the controller via BearerAuthService;
 * this service receives the resolved user. All state flows through
 * parameters — the service is stateless and safe under concurrency.
 */
import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { apiError } from '../../common/api-error';
import { PACKAGE_ID_PATTERN, PUBLISH_DAILY_LIMIT } from '../../common/manifest-constants';
import { CHANGELOG_MAX_BYTES, sha256Hex } from '../../common/tarball-contract';
import { DB } from '../../db';
import type { JsonObject } from '../../db/types';
import { StorageService } from '../storage/storage.service';
import type { AuthedUser } from './bearer';
import { asRegistryDb, type RegistryDb, utcDayStart } from './db-views';
import type { ManifestDocument } from './manifest-schema';
import { validateManifestPart } from './manifest-validator';
import { REGISTRY_LIMITS, type RegistryLimits } from './registry-limits';
import { inspectTarball, type InspectedTarball, type TarballLimits } from './tarball-inspector';
import {
  manifestString,
  manifestStringArray,
  pickLatestVersion,
} from './version-utils';

/** The multipart payload after multer parsing. */
export interface PublishParts {
  /** The URL :id (must equal manifest package_id, checked in step 4). */
  packageId: string;
  manifestText: string | undefined;
  tarball: Buffer | undefined;
  changelog: string | undefined;
  visibility: string | undefined;
}

export interface PublishResult {
  id: string;
  version: string;
  dist: {
    tarball: string;
    sha256: string;
    size: number;
    fileCount: number;
  };
}

interface ReviewedManifest {
  doc: ManifestDocument;
  packageId: string;
  version: string;
  author: string;
}

@Injectable()
export class PublishService {
  constructor(
    @Inject(DB) private readonly db: Kysely<unknown>,
    @Inject(REGISTRY_LIMITS) private readonly limits: RegistryLimits,
    @Inject(StorageService) private readonly storage: StorageService,
  ) {}

  /** Entry point. Throws ApiError/HttpException with the §7.3 failure codes. */
  async publish(user: AuthedUser, parts: PublishParts, baseUrl: string): Promise<PublishResult> {
    await this.step2UserGuards(user); // Step 2: banned / publish quota
    const manifest = this.step3Manifest(parts); // Step 3: Schema + semantics
    this.step4Namespace(user, manifest.packageId, parts.packageId); // Step 4: ownership
    const visibility = this.step5Visibility(parts.visibility); // Step 5: private gate
    this.step6TarballLimits(parts); // Step 6: size/entries/extensions cap
    const inspected = this.step7UnpackReview(parts, manifest.doc); // Step 7: unpack review
    await this.step8Immutability(manifest.packageId, manifest.version); // Step 8: 409 guard
    const dist = await this.step9Persist(user, parts, manifest, inspected, visibility, baseUrl);
    return { id: manifest.packageId, version: manifest.version, dist }; // Step 10 payload
  }

  // ---- Step 2: banned / quota (§7.3 step 2, §8.1) -------------------------

  private async step2UserGuards(user: AuthedUser): Promise<void> {
    if (user.banned) throw apiError.banned();
    const db: RegistryDb = asRegistryDb(this.db);
    const row = await db
      .selectFrom('audit_log')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('actor', '=', user.id)
      .where('action', '=', 'publish')
      .where('at', '>=', utcDayStart())
      .executeTakeFirst();
    const publishedToday = Number(row?.count ?? 0);
    if (publishedToday >= PUBLISH_DAILY_LIMIT) {
      throw apiError.rateLimited(`publish limit of ${PUBLISH_DAILY_LIMIT} per UTC day reached`, {
        limit: PUBLISH_DAILY_LIMIT,
        window: 'utc-day',
      });
    }
  }

  // ---- Step 3: manifest Schema + semantic validation (§7.3 step 3, §7.4) --

  private step3Manifest(parts: PublishParts): ReviewedManifest {
    return validateManifestPart(parts.manifestText, this.limits);
  }

  // ---- Step 4: namespace ownership (§4.1) ----------------------------------

  private step4Namespace(user: AuthedUser, manifestPackageId: string, urlId: string): void {
    if (urlId !== manifestPackageId) {
      throw apiError.manifestMismatch(
        `manifest package_id '${manifestPackageId}' does not match the URL package id '${urlId}'`,
      );
    }
    const author = urlId.split('.')[0] ?? '';
    if (!PACKAGE_ID_PATTERN.test(urlId)) {
      throw apiError.manifestMismatch(`URL package id '${urlId}' is not a valid package_id`);
    }
    if (author !== user.username) throw apiError.namespaceMismatch(author, user.username);
  }

  // ---- Step 5: visibility gate (§1 #3/#9) -----------------------------------

  private step5Visibility(visibilityRaw: string | undefined): 'public' | 'private' {
    const visibility = visibilityRaw === undefined || visibilityRaw === '' ? 'public' : visibilityRaw;
    if (visibility !== 'public' && visibility !== 'private') {
      throw apiError.invalidVisibility(visibilityRaw);
    }
    if (visibility === 'private' && !this.limits.allowPrivatePackages) {
      throw apiError.privateDisabled();
    }
    return visibility;
  }

  // ---- Step 6: tarball size/entries/extensions caps (§7.3 step 6, §8.1) -----

  private step6TarballLimits(parts: PublishParts): void {
    if (parts.tarball === undefined || parts.tarball.length === 0) {
      throw apiError.invalidTarball('tarball file part is required');
    }
    const maxBytes = this.limits.maxTarballMb * 1024 * 1024;
    if (parts.tarball.length > maxBytes) {
      throw apiError.sizeExceeded(
        `tarball exceeds the maximum size of ${this.limits.maxTarballMb} MiB`,
      );
    }
    if (
      parts.changelog !== undefined &&
      Buffer.byteLength(parts.changelog, 'utf8') > CHANGELOG_MAX_BYTES
    ) {
      throw apiError.invalidRequest(`changelog exceeds the ${CHANGELOG_MAX_BYTES} byte limit`);
    }
  }

  // ---- Step 7: server-side independent unpack review (§7.3 step 7) ----------

  private step7UnpackReview(
    parts: PublishParts,
    manifestDoc: ManifestDocument,
  ): InspectedTarball {
    const tarballLimits: TarballLimits = {
      maxBytes: this.limits.maxTarballMb * 1024 * 1024,
      maxFiles: this.limits.maxFiles,
    };
    return inspectTarball(parts.tarball as Buffer, manifestDoc, parts.packageId, tarballLimits);
  }

  // ---- Step 8: (package_id, version) immutability (§7.3 step 8, §8.2) -------

  private async step8Immutability(packageId: string, version: string): Promise<void> {
    const db: RegistryDb = asRegistryDb(this.db);
    const existing = await db
      .selectFrom('package_versions')
      .where('package_id', '=', packageId)
      .where('version', '=', version)
      .select('version')
      .executeTakeFirst();
    if (existing) throw apiError.versionConflict(packageId, version);
  }

  // ---- Step 9: S3 PUT + DB transaction (§7.3 step 9, §6.2) -------------------

  private async step9Persist(
    user: AuthedUser,
    parts: PublishParts,
    manifest: ReviewedManifest,
    inspected: InspectedTarball,
    visibility: 'public' | 'private',
    baseUrl: string,
  ): Promise<PublishResult['dist']> {
    const tarball = parts.tarball as Buffer;
    const sha256 = await sha256Hex(tarball);
    const size = tarball.length;
    const fileCount = inspected.fileCount;

    // S3 PUT first (§7.3 step 9 order); the DB transaction below compensates
    // any failure by deleting the object — "任一步失败即终止，无副作用".
    await this.storage.putTarball(manifest.packageId, manifest.version, tarball);

    try {
      await asRegistryDb(this.db).transaction().execute(async (trx) => {
        const db = trx as unknown as RegistryDb;
        await this.persistTransaction(
          db,
          user,
          parts.changelog ?? null,
          manifest,
          inspected,
          visibility,
          sha256,
          size,
          fileCount,
        );
      });
    } catch (error) {
      await this.storage.deleteTarball(manifest.packageId, manifest.version);
      throw error;
    }

    return {
      tarball: `${baseUrl}/packages/${manifest.packageId}/-/${manifest.packageId}-${manifest.version}.tar.gz`,
      sha256,
      size,
      fileCount,
    };
  }

  private async persistTransaction(
    db: RegistryDb,
    user: AuthedUser,
    changelog: string | null,
    manifest: ReviewedManifest,
    inspected: InspectedTarball,
    visibility: 'public' | 'private',
    sha256: string,
    size: number,
    fileCount: number,
  ): Promise<void> {
    const doc = manifest.doc;

    const inserted = await db
      .insertInto('package_versions')
      .values({
        package_id: manifest.packageId,
        version: manifest.version,
        manifest: doc as JsonObject,
        dependencies: manifestObjectJsonb(doc, 'dependencies'),
        services: manifestObjectJsonb(doc, 'services'),
        engines: manifestObjectJsonb(doc, 'engines'),
        changelog,
        readme: inspected.readme,
        sha256,
        size,
        file_count: fileCount,
        published_by: user.id,
      })
      .onConflict((oc) => oc.columns(['package_id', 'version']).doNothing())
      .returning('package_id')
      .executeTakeFirst();
    if (!inserted) {
      // Race with a concurrent publish of the same version — versions are
      // immutable (§8.2 "重发布同一 (id, version) 永远 409"). This also holds
      // for versions withdrawn via unpublish: the row keeps its tombstone
      // marker, so the conflict fires again.
      throw apiError.versionConflict(manifest.packageId, manifest.version);
    }

    // R-P3 (0002): denormalized search columns, derived from THIS manifest.
    // The upsert keeps the latest version's projection fresh; keywords are
    // lowercased so the /-/v1/search keywords filter can use containment.
    // unpublished_at: null also lifts a whole-package tombstone (§8.2) — the
    // namespace owner reviving their package with a NEW version; the
    // withdrawn (id, version) rows still 409 above, and the name was never
    // released (the packages row and its owner survive the tombstone).
    const searchColumns = {
      title: manifestString(doc, 'name'),
      description: manifestString(doc, 'description'),
      keywords: lowercasedKeywordsJsonb(doc),
      author: manifest.packageId.split('.')[0] ?? '',
    };
    await db
      .insertInto('packages')
      .values({
        id: manifest.packageId,
        owner_user_id: user.id,
        visibility,
        ...searchColumns,
      })
      .onConflict((oc) =>
        // First publish decides visibility/owner; later publishes only touch
        // updated_at (the owner is the namespace owner by construction, §4.1).
        oc.column('id').doUpdateSet({
          updated_at: new Date(),
          ...searchColumns,
          unpublished_at: null,
        }),
      )
      .execute();

    // latest tag recompute = highest semver of all LIVE versions (§7.3 step
    // 9; R-P3: tombstoned versions cannot become latest).
    const versions = await db
      .selectFrom('package_versions')
      .select('version')
      .where('package_id', '=', manifest.packageId)
      .where('unpublished_at', 'is', null)
      .execute();
    const latest = pickLatestVersion(versions.map((v) => v.version));
    if (latest !== null) {
      await db
        .insertInto('dist_tags')
        .values({ package_id: manifest.packageId, tag: 'latest', version: latest })
        .onConflict((oc) => oc.columns(['package_id', 'tag']).doUpdateSet({ version: latest }))
        .execute();
    }

    await db
      .insertInto('audit_log')
      .values({
        actor: user.id,
        action: 'publish',
        subject: `${manifest.packageId}@${manifest.version}`,
        detail: { visibility, sha256, size, fileCount } as JsonObject,
      })
      .execute();
  }
}

/** projects manifest.dependencies/services/engines into a jsonb payload ({} default). */
function manifestObjectJsonb(doc: ManifestDocument, key: string): JsonObject {
  const value = doc[key];
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as JsonObject;
  }
  return {};
}

/** Lowercased keyword array for the 0002 search column (jsonb array). */
function lowercasedKeywordsJsonb(doc: ManifestDocument): JsonObject {
  // JSON.stringify before insert: node-postgres renders plain JS arrays as
  // Postgres array literals (`{a,b}`), which jsonb columns reject — the
  // wire form for a jsonb array value is the JSON text.
  return JSON.stringify(
    manifestStringArray(doc, 'keywords').map((k) => k.toLowerCase()),
  ) as unknown as JsonObject;
}
