/**
 * dist-tags maintenance (RG-2-3, §7.1): PUT /-/package/:id/dist-tags by the
 * namespace owner. `latest` is reserved — it is recomputed to the highest
 * semver on every publish (§7.3 step 9) and can never be hand-set. PUT is
 * upsert-style (tags not mentioned are kept; there is no DELETE endpoint in
 * §7.1). Every mutation lands in audit_log (§8.4).
 */
import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { apiError } from '../../common/api-error';
import { DB } from '../../db';
import type { JsonObject } from '../../db/types';
import type { AuthedUser } from './bearer';
import { asRegistryDb, type RegistryDb } from './db-views';

/** Tag grammar: npm-style tag names (what the editor/mod will emit). */
const TAG_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

export interface DistTagsPutResult {
  'dist-tags': Record<string, string>;
}

@Injectable()
export class DistTagsService {
  constructor(@Inject(DB) private readonly db: Kysely<unknown>) {}

  /**
   * PUT {tag: version, …}. Throws per contract:
   *   401 unauthorized — missing/invalid bearer key
   *   403 banned / namespace_mismatch — caller is not the owner
   *   404 not_found — package missing (or private + non-owner)
   *   422 invalid_tags (+issues[]) — bad body, bad tag names, reserved tag,
   *     or a target version that does not exist
   */
  async putDistTags(
    user: AuthedUser,
    packageId: string,
    body: unknown,
    existing: Record<string, string>,
    versions: Set<string>,
  ): Promise<DistTagsPutResult> {
    if (user.banned) throw apiError.banned();
    const author = packageId.split('.')[0] ?? '';
    if (author !== user.username) throw apiError.namespaceMismatch(author, user.username);

    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw apiError.invalidTags('body must be an object mapping tag names to versions', [
        'body must be a JSON object',
      ]);
    }
    const entries = Object.entries(body as Record<string, unknown>);

    const issues: string[] = [];
    for (const [tag, versionValue] of entries) {
      if (tag === 'latest') {
        issues.push(`tag 'latest' is reserved — it follows the highest semver on publish`);
        continue;
      }
      if (!TAG_PATTERN.test(tag)) {
        issues.push(`tag '${tag}' must be 1-100 characters of letters, digits, '.', '_', '-'`);
      }
      if (typeof versionValue !== 'string' || versionValue.length === 0) {
        issues.push(`tag '${tag}' must map to a version string`);
        continue;
      }
      if (!versions.has(versionValue)) {
        issues.push(`version '${versionValue}' does not exist for ${packageId}`);
      }
    }
    if (issues.length > 0) throw apiError.invalidTags('invalid dist-tags payload', issues);

    if (entries.length > 0) {
      await asRegistryDb(this.db).transaction().execute(async (trx) => {
        const db = trx as unknown as RegistryDb;
        for (const [tag, versionValue] of entries) {
          if (typeof versionValue !== 'string') continue;
          await db
            .insertInto('dist_tags')
            .values({ package_id: packageId, tag, version: versionValue })
            .onConflict((oc) =>
              oc.columns(['package_id', 'tag']).doUpdateSet({ version: versionValue }),
            )
            .execute();
        }
        await db
          .insertInto('audit_log')
          .values({
            actor: user.id,
            action: 'tag',
            subject: packageId,
            detail: { tags: entries.reduce<Record<string, string>>((acc, [t, v]) => {
              if (typeof v === 'string') acc[t] = v;
              return acc;
            }, {}) } as JsonObject,
          })
          .execute();
      });
    }

    const result = { ...existing };
    for (const [tag, versionValue] of entries) {
      if (typeof versionValue === 'string') result[tag] = versionValue;
    }
    return { 'dist-tags': result };
  }
}
