/**
 * Version helpers for the publish pipeline (latest tag recompute, §7.3 step
 * 9) and the packument projection (§7.2 derived fields).
 */
import semver from 'semver';
import type { ManifestDocument } from './manifest-schema';

/**
 * The highest semver of a version list (§7.3: "latest tag 重算=最高 semver").
 * All published versions are semver-validated at publish time, so ordering
 * is total; ties are impossible (same version twice is 409). Returns null
 * for an empty list (defensive: callers treat that as "no latest").
 */
export function pickLatestVersion(versions: string[]): string | null {
  const valid = versions.filter((v) => semver.valid(v) !== null);
  if (valid.length === 0) return null;
  return semver.sort(valid)[valid.length - 1] as string;
}

/** Versions sorted newest-first for the packument `versions` map. */
export function sortVersionsDesc(versions: string[]): string[] {
  return semver.sort(versions.filter((v) => semver.valid(v) !== null)).reverse();
}

/**
 * `minModVersion` packument field (§7.2): derived server-side from
 * engines.neomacros as its lowest satisfying version; null when undeclared
 * or when the range has no minimum (e.g. `*`).
 */
export function deriveMinModVersion(manifest: ManifestDocument): string | null {
  const engines = manifest['engines'];
  if (typeof engines !== 'object' || engines === null) return null;
  const neo = (engines as ManifestDocument)['neomacros'];
  if (typeof neo !== 'string' || neo.trim().length === 0) return null;
  return semver.minVersion(neo.trim())?.toString() ?? null;
}

/**
 * `mcVersions` packument field (§7.2): engines.minecraft normalized to a
 * string array (string -> [string], absent -> []).
 */
export function deriveMcVersions(manifest: ManifestDocument): string[] {
  const engines = manifest['engines'];
  if (typeof engines !== 'object' || engines === null) return [];
  const mc = (engines as ManifestDocument)['minecraft'];
  if (typeof mc === 'string' && mc.length > 0) return [mc];
  if (Array.isArray(mc)) {
    return mc.filter((v): v is string => typeof v === 'string' && v.length > 0);
  }
  return [];
}

/** Optional string field projection of a manifest. */
export function manifestString(manifest: ManifestDocument, key: string): string {
  const value = manifest[key];
  return typeof value === 'string' ? value : '';
}

/** Optional array-of-strings field projection of a manifest. */
export function manifestStringArray(manifest: ManifestDocument, key: string): string[] {
  const value = manifest[key];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

/** Optional object field projection of a manifest (dependencies/services). */
export function manifestObject(manifest: ManifestDocument, key: string): Record<string, unknown> {
  const value = manifest[key];
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}
