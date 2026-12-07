/**
 * SearchService — R-P3 (RG-3-1) discovery reads (§7.1):
 *   GET /-/v1/search                     pg_trgm relevance + downloads weight,
 *                                        four sorts, size/from pagination
 *   GET /users/:username/packages        public cards of one namespace
 *   GET /-/v1/me/packages                owner's packages incl. private
 *   GET /-/v1/downloads/point/last-week/:id  downloads_daily 7-day sum
 *
 * Search reads the denormalized packages columns (0002_search_index.sql):
 * title/description/keywords/author are projections of the latest version's
 * manifest, refreshed by the publish path. Only PUBLIC packages with a
 * `latest` dist-tag are catalog-visible: private packages never leak
 * (§7.1) and tombstoned packages (latest cleared, §8.2) are excluded — a
 * strict card always carries latestVersion (the mod parser rejects the
 * whole response otherwise, RegistrySearch.java).
 *
 * Query text runs as raw parameterized SQL through the shared Kysely
 * instance: the relevance expression (similarity + GREATEST + weight) and
 * the trgm `%` / ILIKE candidate match have no portable query-builder form.
 */
import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import { apiError } from '../../common/api-error';
import { PACKAGE_ID_PATTERN, SLUG_PATTERN } from '../../common/manifest-constants';
import { DB } from '../../db';
import { asRegistryDb, bigintToNumber, utcDay, type RegistryDb } from '../packages/db-views';
import type { AuthedUser } from '../packages/bearer';
import { PackagesReadService } from '../packages/packages-read.service';
import type { DistTagRow, PackageRow, PackageVersionRow } from '../packages/read-rows';

export type SearchSort = 'relevance' | 'downloads' | 'updated' | 'newest';
export const SORTS: readonly SearchSort[] = ['relevance', 'downloads', 'updated', 'newest'] as const;
export const SEARCH_SIZE_DEFAULT = 20;
export const SEARCH_SIZE_MAX = 100;
export const SEARCH_Q_MAX_CHARS = 256;
export const SEARCH_KEYWORDS_MAX = 20;
export const SEARCH_PAGE_MAX = 10_000;

/** Catalog card — shape-frozen to the mod parser (RegistrySearch.java). */
export interface SearchCard {
  id: string;
  title: string;
  author: string;
  description: string;
  keywords: string[];
  downloads: number;
  updatedAt: string;
  /** REQUIRED: strict consumers reject the response when missing. */
  latestVersion: string;
  deprecated: string | null;
  /** Editor-compat aliases (ignored by the mod parser). */
  version: string;
  license: string;
  visibility: 'public';
}

export interface SearchPage {
  objects: { package: SearchCard }[];
  total: number;
}

export interface SearchQueryParams {
  q?: unknown;
  keywords?: unknown;
  author?: unknown;
  sort?: unknown;
  size?: unknown;
  from?: unknown;
}

interface ParsedSearch {
  q: string;
  keywords: string[];
  author: string;
  sort: SearchSort;
  size: number;
  from: number;
}

interface SearchRow {
  id: string;
  author: string | null;
  title: string | null;
  description: string | null;
  keywords: unknown;
  downloads_total: string;
  updated_at: Date;
  created_at: Date;
  version: string;
  deprecated: string | null;
  license: string | null;
}

/** "我的包" entry — shape aligned with editor types (MePackage). */
export interface MePackageVersionEntry {
  version: string;
  releasedAt: string;
  deprecated: string | null;
  canUnpublish: boolean;
  unpublishedAt?: string;
  sha256: string;
  size: number;
}

export interface MePackage {
  id: string;
  title: string;
  description: string;
  visibility: 'public' | 'private';
  downloads: number;
  deprecatedMessage: string | null;
  createdAt: string;
  updatedAt: string;
  unpublishedAt?: string;
  'dist-tags': Record<string, string>;
  versions: MePackageVersionEntry[];
}

export interface DownloadsPoint {
  downloads: number;
  start: string;
  end: string;
  package: string;
}

/** owner unpublish window (§8.2) — same constant as GovernanceService. */
const UNPUBLISH_WINDOW_MS = 72 * 3600 * 1000;

@Injectable()
export class SearchService {
  constructor(
    @Inject(DB) private readonly db: Kysely<unknown>,
    @Inject(PackagesReadService) private readonly read: PackagesReadService,
  ) {}

  // ---- /-/v1/search -----------------------------------------------------------

  async search(params: SearchQueryParams): Promise<SearchPage> {
    const parsed = this.parseParams(params);
    const where = this.buildWhere(parsed);

    const totalRows = await sql<{ total: number }>`
      SELECT count(*)::int AS total
      FROM packages AS p
      JOIN dist_tags AS t ON t.package_id = p.id AND t.tag = 'latest'
      JOIN package_versions AS v ON v.package_id = t.package_id AND v.version = t.version
      WHERE ${where}
    `.execute(this.db);
    const total = Number(totalRows.rows[0]?.total ?? 0);
    if (total === 0) return { objects: [], total: 0 };

    const rows = await sql<SearchRow>`
      SELECT
        p.id, p.author, p.title, p.description, p.keywords,
        p.downloads_total, p.updated_at, p.created_at,
        v.version, v.deprecated_message AS deprecated,
        v.manifest ->> 'license' AS license
      FROM packages AS p
      JOIN dist_tags AS t ON t.package_id = p.id AND t.tag = 'latest'
      JOIN package_versions AS v ON v.package_id = t.package_id AND v.version = t.version
      WHERE ${where}
      ORDER BY ${this.orderFor(parsed)}
      LIMIT ${parsed.size} OFFSET ${parsed.from}
    `.execute(this.db);

    return { objects: rows.rows.map((row) => ({ package: this.cardOf(row) })), total };
  }

  /** GET /users/:username/packages — public cards of one namespace, recency order. */
  async userPackages(usernameRaw: string): Promise<SearchPage> {
    const username = usernameRaw.trim().toLowerCase();
    if (!SLUG_PATTERN.test(username)) return { objects: [], total: 0 };

    const rows = await sql<SearchRow>`
      SELECT
        p.id, p.author, p.title, p.description, p.keywords,
        p.downloads_total, p.updated_at, p.created_at,
        v.version, v.deprecated_message AS deprecated,
        v.manifest ->> 'license' AS license
      FROM packages AS p
      JOIN dist_tags AS t ON t.package_id = p.id AND t.tag = 'latest'
      JOIN package_versions AS v ON v.package_id = t.package_id AND v.version = t.version
      WHERE p.visibility = 'public' AND p.author = ${username}
      ORDER BY p.updated_at DESC, p.id ASC
      LIMIT ${SEARCH_SIZE_MAX}
    `.execute(this.db);

    return { objects: rows.rows.map((row) => ({ package: this.cardOf(row) })), total: rows.rows.length };
  }

  // ---- /-/v1/me/packages -------------------------------------------------------

  /** The caller's own packages — private included, tombstones included. */
  async myPackages(user: AuthedUser): Promise<MePackage[]> {
    const db: RegistryDb = asRegistryDb(this.db);
    const pkgRows: PackageRow[] = await db
      .selectFrom('packages')
      .selectAll()
      .where('owner_user_id', '=', user.id)
      .orderBy('created_at', 'desc')
      .execute();
    if (pkgRows.length === 0) return [];

    const ids = pkgRows.map((p) => p.id);
    const tagRows: DistTagRow[] = await db
      .selectFrom('dist_tags')
      .selectAll()
      .where('package_id', 'in', ids)
      .execute();
    const versionRows: PackageVersionRow[] = await db
      .selectFrom('package_versions')
      .selectAll()
      .where('package_id', 'in', ids)
      .execute();

    const tagsByPkg = new Map<string, DistTagRow[]>();
    for (const tag of tagRows) {
      const list = tagsByPkg.get(tag.package_id) ?? [];
      list.push(tag);
      tagsByPkg.set(tag.package_id, list);
    }
    const versionsByPkg = new Map<string, PackageVersionRow[]>();
    for (const row of versionRows) {
      const list = versionsByPkg.get(row.package_id) ?? [];
      list.push(row);
      versionsByPkg.set(row.package_id, list);
    }

    const now = Date.now();
    return pkgRows.map((pkg) => {
      const tags = (tagsByPkg.get(pkg.id) ?? []).slice().sort((a, b) => a.tag.localeCompare(b.tag));
      const distTags: Record<string, string> = {};
      for (const tag of tags) distTags[tag.tag] = tag.version;

      const versions = (versionsByPkg.get(pkg.id) ?? [])
        .slice()
        .sort((a, b) => b.published_at.getTime() - a.published_at.getTime())
        .map((row): MePackageVersionEntry => {
          const entry: MePackageVersionEntry = {
            version: row.version,
            releasedAt: row.published_at.toISOString(),
            deprecated: row.deprecated_message ?? null,
            canUnpublish:
              row.unpublished_at === null &&
              row.published_at.getTime() > now - UNPUBLISH_WINDOW_MS,
            sha256: row.sha256,
            size: row.size,
          };
          if (row.unpublished_at !== null) entry.unpublishedAt = row.unpublished_at.toISOString();
          return entry;
        });

      const result: MePackage = {
        id: pkg.id,
        title: pkg.title ?? pkg.id.split('.')[1] ?? '',
        description: pkg.description ?? '',
        visibility: pkg.visibility,
        downloads: bigintToNumber(pkg.downloads_total),
        deprecatedMessage: pkg.deprecated_message ?? null,
        createdAt: pkg.created_at.toISOString(),
        updatedAt: pkg.updated_at.toISOString(),
        'dist-tags': distTags,
        versions,
      };
      if (pkg.unpublished_at !== null) result.unpublishedAt = pkg.unpublished_at.toISOString();
      return result;
    });
  }

  // ---- /-/v1/downloads/point/last-week/:id -------------------------------------

  /** npm-style 7-day point total over downloads_daily (UTC days, inclusive). */
  async downloadsPointLastWeek(packageId: string): Promise<DownloadsPoint> {
    if (!PACKAGE_ID_PATTERN.test(packageId)) {
      throw apiError.notFound(`Package ${packageId} not found`);
    }
    // Visibility gate (§7.1): anonymous view — private packages 404 like any
    // other read (防枚举).
    const pkg = await this.read.loadVisiblePackage(packageId, null);
    if (pkg === null) throw apiError.notFound(`Package ${packageId} not found`);

    const end = utcDay();
    const start = utcDay(new Date(Date.now() - 6 * 86_400_000));
    const rows = await sql<{ total: string }>`
      SELECT COALESCE(SUM(dd.count), 0) AS total
      FROM downloads_daily AS dd
      WHERE dd.package_id = ${pkg.id}
        AND dd.day >= ${start}::date AND dd.day <= ${end}::date
    `.execute(this.db);

    return {
      downloads: bigintToNumber(rows.rows[0]?.total ?? '0'),
      start,
      end,
      package: pkg.id,
    };
  }

  // ---- internals -----------------------------------------------------------------

  /** Query-string validation — violations are 400 invalid_request (+issues). */
  private parseParams(params: SearchQueryParams): ParsedSearch {
    const issues: string[] = [];

    let q = '';
    if (params.q !== undefined && params.q !== null) {
      if (typeof params.q !== 'string') issues.push('q must be a string');
      else {
        q = params.q.trim();
        if (q.length > SEARCH_Q_MAX_CHARS) issues.push(`q exceeds ${SEARCH_Q_MAX_CHARS} characters`);
      }
    }

    let keywords: string[] = [];
    if (params.keywords !== undefined && params.keywords !== null) {
      if (typeof params.keywords !== 'string') {
        issues.push('keywords must be a comma-separated string');
      } else {
        keywords = [...new Set(
          params.keywords.split(',').map((k) => k.trim().toLowerCase()).filter((k) => k.length > 0),
        )];
        if (keywords.length > SEARCH_KEYWORDS_MAX) {
          issues.push(`at most ${SEARCH_KEYWORDS_MAX} keywords are supported`);
        }
        if (keywords.some((k) => k.length > 100)) issues.push('each keyword must be at most 100 characters');
      }
    }

    let author = '';
    if (params.author !== undefined && params.author !== null) {
      if (typeof params.author !== 'string') issues.push('author must be a string');
      else {
        author = params.author.trim().toLowerCase();
        if (author.length > 0 && !SLUG_PATTERN.test(author)) issues.push('author must be a <slug> namespace');
      }
    }

    let sort: SearchSort | undefined;
    if (params.sort !== undefined && params.sort !== null && params.sort !== '') {
      if (typeof params.sort !== 'string' || !(SORTS as readonly string[]).includes(params.sort)) {
        issues.push(`sort must be one of ${SORTS.join('|')}`);
      } else {
        sort = params.sort as SearchSort;
      }
    }

    let size = SEARCH_SIZE_DEFAULT;
    if (params.size !== undefined && params.size !== null && params.size !== '') {
      const parsed = typeof params.size === 'number' ? params.size : Number(String(params.size));
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > SEARCH_SIZE_MAX) {
        issues.push(`size must be an integer between 1 and ${SEARCH_SIZE_MAX}`);
      } else {
        size = parsed;
      }
    }

    let from = 0;
    if (params.from !== undefined && params.from !== null && params.from !== '') {
      const parsed = typeof params.from === 'number' ? params.from : Number(String(params.from));
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > SEARCH_PAGE_MAX) {
        issues.push(`from must be a non-negative integer (at most ${SEARCH_PAGE_MAX})`);
      } else {
        from = parsed;
      }
    }

    if (issues.length > 0) throw apiError.invalidRequest('invalid search parameters: ' + issues.join('; '));

    // §7.1: relevance is the default ranking when a query is present;
    // otherwise popularity.
    const effectiveSort: SearchSort = sort ?? (q.length > 0 ? 'relevance' : 'downloads');
    return { q, keywords, author, sort: effectiveSort, size, from };
  }

  /** Shared WHERE for search + author pages (public, latest-tagged only). */
  private buildWhere(parsed: ParsedSearch): RawBuilder<unknown> {
    const conditions: RawBuilder<unknown>[] = [sql`p.visibility = 'public'`];

    if (parsed.q.length > 0) {
      const like = `%${escapeLike(parsed.q)}%`;
      // Candidate match: trgm similarity (accelerated by the GIN indexes) OR
      // substring ILIKE (exact match, keeps short/CJK queries findable).
      conditions.push(sql`(
        p.title % ${parsed.q}
        OR p.id % ${parsed.q}
        OR COALESCE(p.description, '') % ${parsed.q}
        OR p.title ILIKE ${like}
        OR COALESCE(p.description, '') ILIKE ${like}
        OR p.id ILIKE ${like}
        OR p.keywords::text ILIKE ${like}
      )`);
    }
    if (parsed.keywords.length > 0) {
      conditions.push(sql`p.keywords @> ${JSON.stringify(parsed.keywords)}::jsonb`);
    }
    if (parsed.author.length > 0) {
      conditions.push(sql`p.author = ${parsed.author}`);
    }
    return sql.join(conditions, sql` AND `);
  }

  /** ORDER BY per §7.1 sort. Relevance = trgm similarity + downloads weight. */
  private orderFor(parsed: ParsedSearch): RawBuilder<unknown> {
    switch (parsed.sort) {
      case 'downloads':
        return sql`p.downloads_total DESC, p.id ASC`;
      case 'updated':
        return sql`p.updated_at DESC, p.id ASC`;
      case 'newest':
        return sql`p.created_at DESC, p.id ASC`;
      case 'relevance': {
        if (parsed.q.length === 0) return sql`p.downloads_total DESC, p.id ASC`;
        const kwJson = JSON.stringify([parsed.q.trim().toLowerCase()]);
        return sql`(
          GREATEST(
            similarity(p.title, ${parsed.q}),
            similarity(p.id, ${parsed.q}),
            similarity(COALESCE(p.description, ''), ${parsed.q}) * 0.6
          ) * 2.0
          + CASE WHEN p.keywords @> ${kwJson}::jsonb THEN 0.5 ELSE 0 END
          + ln(1 + p.downloads_total) / 20.0
        ) DESC, p.downloads_total DESC, p.id ASC`;
      }
    }
  }

  /** Catalog card projection (mod RegistrySearch.java contract). */
  private cardOf(row: SearchRow): SearchCard {
    const idParts = row.id.split('.');
    const keywords = Array.isArray(row.keywords)
      ? (row.keywords as unknown[]).filter((k): k is string => typeof k === 'string')
      : [];
    return {
      id: row.id,
      title: row.title ?? idParts.slice(1).join('.') ?? '',
      author: row.author ?? idParts[0] ?? '',
      description: row.description ?? '',
      keywords,
      downloads: bigintToNumber(row.downloads_total),
      updatedAt: row.updated_at.toISOString(),
      latestVersion: row.version,
      deprecated: row.deprecated ?? null,
      version: row.version,
      license: row.license ?? '',
      visibility: 'public',
    };
  }
}

/** LIKE-pattern escaping (backslash is the pattern escape char). */
function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}
