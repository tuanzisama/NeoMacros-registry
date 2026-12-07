/**
 * Combined manifest validation entry point for publish step 3 (§7.3):
 * JSON-parses the manifest part, checks the byte cap, then runs the Schema
 * (neomacro.schema.json) and the semantic rules. Throws the protocol's
 * 422 invalid_manifest + issues[] on the first failure mode.
 */
import { apiError } from '../../common/api-error';
import { MANIFEST_MAX_BYTES } from '../../common/tarball-contract';
import type { SemanticLimits } from './manifest-semantic';
import { validateManifestSemantics } from './manifest-semantic';
import type { ManifestDocument, ManifestIssue } from './manifest-schema';
import { validateManifestSchema } from './manifest-schema';

export interface ValidatedManifest {
  doc: ManifestDocument;
  packageId: string;
  version: string;
  author: string;
}

/**
 * Parses + validates the manifest part.
 * @param manifestText the raw multipart `manifest` field
 * @throws 422 invalid_manifest (+issues[]) when absent, oversized, not JSON,
 *         Schema-invalid, or semantically invalid.
 */
export function validateManifestPart(
  manifestText: string | undefined,
  limits: SemanticLimits,
): ValidatedManifest {
  if (manifestText === undefined) {
    throw apiError.invalidManifest('manifest part is required', [
      { path: '', message: 'the multipart field "manifest" is missing' },
    ]);
  }
  const issues: ManifestIssue[] = [];
  const byteLength = Buffer.byteLength(manifestText, 'utf8');
  if (byteLength > MANIFEST_MAX_BYTES) {
    throw apiError.invalidManifest(
      `manifest exceeds the ${MANIFEST_MAX_BYTES} byte limit`,
      [{ path: '', message: `manifest is ${byteLength} bytes (limit ${MANIFEST_MAX_BYTES})` }],
    );
  }

  let doc: unknown;
  try {
    doc = JSON.parse(manifestText);
  } catch (error) {
    throw apiError.invalidManifest('manifest is not valid JSON', [
      { path: '', message: `JSON parse failed: ${(error as Error).message}` },
    ]);
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw apiError.invalidManifest('manifest must be a JSON object', [
      { path: '', message: 'the manifest must be a JSON object' },
    ]);
  }

  const manifest = doc as ManifestDocument;
  issues.push(...validateManifestSchema(manifest));
  if (issues.length > 0) {
    throw apiError.invalidManifest('manifest does not match neomacro.schema.json', issues);
  }

  issues.push(...validateManifestSemantics(manifest, limits));
  if (issues.length > 0) {
    throw apiError.invalidManifest('manifest failed semantic validation', issues);
  }

  return {
    doc: manifest,
    packageId: manifest['package_id'] as string,
    version: (manifest['version'] as string).trim(),
    author: manifest['author'] as string,
  };
}
