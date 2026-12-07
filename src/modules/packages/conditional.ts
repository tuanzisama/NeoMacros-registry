/**
 * Conditional-request helpers (§7.5): ETag parsing/304 and the cache
 * headers per resource kind.
 *   - packument: Cache-Control public, max-age=60; ETag from updated_at
 *   - version:   Cache-Control public, max-age=31536000, immutable (versions
 *                are immutable); ETag = sha256
 *   - tarball:   ETag = sha256 + immutable (§7.5)
 * Private resources downgrade to `private, no-store` (never CDN-cached).
 */
import type { Response } from 'express';

/** Strong ETag value in quoted form. */
export function strongETag(value: string): string {
  return `"${value}"`;
}

/**
 * Whether an If-None-Match header matches the (quoted) etag per RFC 7232.
 * Quote-insensitive: clients that echo the bare value without quotes (a
 * common bug) still match — the comparison normalizes both sides.
 */
export function ifNoneMatchSatisfied(ifNoneMatch: string | undefined, etag: string): boolean {
  if (ifNoneMatch === undefined) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed.length === 0) return false;
  if (trimmed === '*') return true;
  const bare = stripQuotes(etag);
  return trimmed.split(',').some((candidate) => {
    let c = candidate.trim();
    if (c.startsWith('W/')) c = c.slice(2);
    return stripQuotes(c) === bare;
  });
}

function stripQuotes(value: string): string {
  return value.startsWith('"') && value.endsWith('"') && value.length >= 2
    ? value.slice(1, -1)
    : value;
}

/**
 * Sends 304 when If-None-Match matches, else writes the JSON body.
 * `shared` false (private) → Cache-Control private, no-store.
 * @returns true when a 304 was sent.
 */
export function sendConditionalJson(
  res: Response,
  ifNoneMatch: string | undefined,
  etag: string,
  cacheControl: string,
  shared: boolean,
  body: unknown,
): boolean {
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', shared ? cacheControl : 'private, no-store');
  if (ifNoneMatchSatisfied(ifNoneMatch, etag)) {
    res.status(304);
    res.end();
    return true;
  }
  res.status(200).json(body);
  return true;
}
