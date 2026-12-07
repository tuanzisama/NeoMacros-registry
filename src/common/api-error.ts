/**
 * Registry error contract helper (docs/registry-design.md §7):
 * every non-2xx response body is
 *   { "error": { "code": "…", "message": "…", "detail"?: … } }
 * with contract-English messages (B-R9). HttpException bodies that Nest
 * would otherwise render (404 route misses, validation pipes, …) are not
 * covered here — domain code throws via this helper so all *protocol*
 * errors share one shape.
 */
import { HttpException } from '@nestjs/common';

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    detail?: unknown;
  };
}

export class ApiError extends HttpException {
  readonly code: string;

  constructor(status: number, code: string, message: string, detail?: unknown) {
    const body: ApiErrorBody = { error: { code, message } };
    if (detail !== undefined) body.error.detail = detail;
    super(body, status);
    this.code = code;
  }
}

/** Convenience factories for the codes the protocol enumerates (§7.3/§7.5). */
export const apiError = {
  unauthorized: (message = 'Missing or invalid bearer token'): ApiError =>
    new ApiError(401, 'unauthorized', message),
  banned: (message = 'User is banned'): ApiError => new ApiError(403, 'banned', message),
  rateLimited: (message = 'Publish rate limit exceeded', detail?: unknown): ApiError =>
    new ApiError(429, 'rate_limited', message, detail),
  invalidManifest: (message: string, issues: unknown[]): ApiError =>
    new ApiError(422, 'invalid_manifest', message, { issues }),
  namespaceMismatch: (author: string, username: string): ApiError =>
    new ApiError(
      403,
      'namespace_mismatch',
      `Package namespace '${author}' does not belong to user '${username}'`,
    ),
  privateDisabled: (): ApiError =>
    new ApiError(422, 'private_disabled', 'Private packages are disabled on this instance'),
  invalidVisibility: (value: unknown): ApiError =>
    new ApiError(
      422,
      'invalid_visibility',
      'visibility must be "public" or "private"',
      { value },
    ),
  sizeExceeded: (message: string): ApiError => new ApiError(413, 'size_exceeded', message),
  invalidTarball: (message: string): ApiError => new ApiError(422, 'invalid_tarball', message),
  manifestMismatch: (message: string): ApiError => new ApiError(422, 'manifest_mismatch', message),
  versionConflict: (packageId: string, version: string): ApiError =>
    new ApiError(
      409,
      'version_conflict',
      `Version ${version} of ${packageId} already exists — versions are immutable`,
    ),
  invalidTags: (message: string, issues: string[]): ApiError =>
    new ApiError(422, 'invalid_tags', message, { issues }),
  /** R-P3 §8.2: unpublish outside the 72h owner window (admin exempt). */
  unpublishedWindow: (publishedAt: Date, windowHours: number): ApiError =>
    new ApiError(
      409,
      'unpublished_window',
      `Version was published more than ${windowHours}h ago — only an admin can unpublish it now`,
      { publishedAt: publishedAt.toISOString(), windowHours },
    ),
  /** R-P3 §8.2: the version is referenced by other versions' ranges. */
  dependedOn: (
    dependents: { packageId: string; version: string; range: string; via: string }[],
  ): ApiError =>
    new ApiError(
      409,
      'depended_on',
      `Version is referenced by ${dependents.length} other version(s)`,
      { dependents },
    ),
  /** R-P3: deprecate targeting versions the package does not have. */
  invalidVersions: (message: string, issues: string[]): ApiError =>
    new ApiError(422, 'invalid_versions', message, { issues }),
  notFound: (message = 'Not found'): ApiError => new ApiError(404, 'not_found', message),
  storageUnavailable: (message = 'Object storage is not configured'): ApiError =>
    new ApiError(503, 'storage_unavailable', message),
  invalidRequest: (message: string): ApiError => new ApiError(400, 'invalid_request', message),
};
