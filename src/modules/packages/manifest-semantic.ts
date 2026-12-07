/**
 * Manifest semantic validation beyond the JSON Schema (§7.3 step 3b, §7.4
 * "语义校验…在 registry 侧用独立实现"). Rule list ported 1:1 from the mod
 * `MacroManifest` parser and the package-model plan §3.4 校验表:
 *   - package_id must equal `<author>.<name>`
 *   - dependency/service keys must be valid package_ids and not self-references
 *   - every version range must parse as an npm semver range (node-semver)
 *   - dependencies + services combined count is capped (§8.1, mod maxDependencyCount)
 *   - engines.neomacros must be a parseable range; minecraft is shape-checked
 *     by the Schema
 *   - the registry additionally requires `version` to be valid semver, because
 *     dist-tags `latest` is recomputed by semver ordering on every publish
 *     (§7.3 step 9) and the version lands in the tarball URL path.
 *
 * The Schema already enforces: slug syntax, lifecycle enum, exports key
 * pattern, URI formats, minecraft wildcard shape. Export path containment
 * ("exports 路径不越包") is checked during the unpack review (§7.3 step 7)
 * against the real archive files.
 */
import semver from 'semver';
import { PACKAGE_ID_PATTERN } from '../../common/manifest-constants';
import type { ManifestDocument, ManifestIssue } from './manifest-schema';

/** One semantic validator instance's limits (from app config §8.1). */
export interface SemanticLimits {
  /** Max combined dependencies + services entries. */
  maxDependencies: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A dependency value: short form (range string) or long form {version, url}. */
function dependencyRange(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (isPlainObject(value) && typeof value['version'] === 'string') return value['version'];
  return null;
}

/**
 * Runs every semantic rule; returns all violations ([] when valid). The
 * document is expected to have passed the JSON Schema already.
 */
export function validateManifestSemantics(
  doc: ManifestDocument,
  limits: SemanticLimits,
): ManifestIssue[] {
  const issues: ManifestIssue[] = [];
  const add = (path: string, message: string): void => {
    issues.push({ path, message });
  };

  const packageId = typeof doc['package_id'] === 'string' ? doc['package_id'] : '';
  const author = typeof doc['author'] === 'string' ? doc['author'] : '';
  const name = typeof doc['name'] === 'string' ? doc['name'] : '';

  // Rule: package_id === '<author>.<name>' (MacroManifest.from).
  if (packageId && author && name && packageId !== `${author}.${name}`) {
    add(
      'package_id',
      `package_id '${packageId}' does not match '<author>.<name>' ('${author}.${name}')`,
    );
  }

  // Registry-side rule: version must be valid semver (see file header).
  const versionRaw = typeof doc['version'] === 'string' ? doc['version'] : '';
  const version = versionRaw.trim();
  if (version.length === 0) {
    add('version', "field 'version' must not be empty");
  } else if (semver.valid(version) === null) {
    add(
      'version',
      `'${versionRaw}' is not a valid semver version — the registry computes` +
        ' the latest tag by semver ordering',
    );
  }

  // Dependency maps (dependencies + services share MacroManifest rules).
  let depCount = 0;
  for (const field of ['dependencies', 'services'] as const) {
    const map = doc[field];
    if (map === undefined) continue;
    if (!isPlainObject(map)) continue; // Schema already rejects.
    depCount += Object.keys(map).length;
    for (const [key, value] of Object.entries(map)) {
      if (!PACKAGE_ID_PATTERN.test(key)) {
        add(field, `${field} key '${key}' must be a <author>.<name> package id`);
        continue;
      }
      if (key === packageId) {
        add(field, `${field} must not reference the package itself ('${key}')`);
      }
      const range = dependencyRange(value);
      if (range === null) continue; // Schema already rejects wrong shapes.
      const trimmed = range.trim();
      if (trimmed.length === 0) {
        add(field, `'${key}': range must not be empty`);
      } else if (semver.validRange(trimmed) === null) {
        add(
          field,
          `'${key}': '${range}' is not a valid range` +
            ' (npm semver: ^1.2.0, ~1.2, >=1.0.0 <2.0.0, 1.x, *)',
        );
      }
    }
  }

  // Rule: combined dependency count cap (§8.1).
  if (depCount > limits.maxDependencies) {
    add(
      'dependencies',
      `dependencies and services combined must not exceed ${limits.maxDependencies} entries (got ${depCount})`,
    );
  }

  // Rule: engines.neomacros range.
  const engines = doc['engines'];
  if (isPlainObject(engines)) {
    const neo = engines['neomacros'];
    if (typeof neo === 'string') {
      const trimmed = neo.trim();
      if (trimmed.length === 0) {
        add('engines', "'engines.neomacros' range must not be empty");
      } else if (semver.validRange(trimmed) === null) {
        add(
          'engines',
          `'engines.neomacros': '${neo}' is not a valid range` +
            ' (npm semver: ^1.2.0, ~1.2, >=1.0.0 <2.0.0, 1.x, *)',
        );
      }
    }
  }

  return issues;
}
