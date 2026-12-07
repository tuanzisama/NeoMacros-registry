/**
 * Manifest Schema validation — the vendored neomacro.schema.json is the
 * SINGLE SOURCE OF TRUTH for manifest shape (docs/registry-design.md §7.4).
 *
 * VENDORED FILE PROVENANCE:
 *   src/modules/packages/neomacro.schema.json
 * is a byte-identical copy of
 *   NeoMacros-Docs/marketplace/neomacro.schema.json   (docs repo, B36)
 * synced by copying the docs-repo file over it (JSON has no comments, so
 * this header documents the source and the sync method). Drift checking
 * against the docs repo lands with RG-0 CI / F-R-4 (§13 F-R-4 "registry CI
 * 对 Schema 漂移报警"); until then re-copy manually when B36 changes.
 *
 * The file must NOT be edited in this repo: server-side publish validation
 * (here), the mod install-time validation, and the editor form all share
 * that one document.
 */
import Ajv, { type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import schemaJson from './neomacro.schema.json';

export type ManifestDocument = Record<string, unknown>;

export interface ManifestIssue {
  /** JSON pointer-ish path inside the manifest, '' for document-level issues. */
  path: string;
  message: string;
}

const ajv = new Ajv({ allErrors: true });
addFormats(ajv);

const validateSchema: ValidateFunction = ajv.compile(
  schemaJson as unknown as Parameters<Ajv['compile']>[0],
);

/**
 * Step 3a (§7.3): the manifest document against neomacro.schema.json.
 * Returns the list of schema violations ([] when the document is valid).
 */
export function validateManifestSchema(doc: unknown): ManifestIssue[] {
  if (!validateSchema(doc)) {
    const errors = validateSchema.errors ?? [];
    return errors.map((e) => ({
      path: e.instancePath ? e.instancePath.replace(/^\//, '').replace(/\//g, '.') : e.params?.missingProperty ? String(e.params.missingProperty) : '',
      message: `${e.instancePath || '/'} ${e.message ?? 'is invalid'}`.trim(),
    }));
  }
  return [];
}
