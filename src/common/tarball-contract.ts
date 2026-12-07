/**
 * Package-tarball contract shared by the publish pipeline (RG-2-1 step 6/7)
 * and the tests (RG-2-4). The rules mirror the mod unpacker
 * `TarGzPackageExtractor` 1:1 so the registry never accepts an archive the
 * client would refuse to install (design §8.1 / B-R5 "双端一份口径").
 *
 * Source of truth (mod repo, 2026-12-07):
 *   neomacros/core/src/main/java/ink/tuanzi/neomacros/core/marketplace/TarGzPackageExtractor.java
 *   neomacros/core/src/main/java/ink/tuanzi/neomacros/core/module/manifest/MacroManifest.java
 */
import { MANIFEST_FILE } from './manifest-constants';

/** Manifest file name inside the archive (mod ManifestParser.FILE_NAME). */
export { MANIFEST_FILE };

/** Case-insensitive readme candidates at the archive root (§7.2 readme). */
export const README_CANDIDATES = ['readme.md'] as const;

/**
 * Text files viewable in the Editor code-review pane
 * (TarGzPackageExtractor.TEXT_EXTENSIONS).
 */
export const TEXT_EXTENSIONS: readonly string[] = [
  'js', 'mjs', 'cjs', 'yml', 'yaml', 'json', 'md', 'txt', 'properties', 'lang',
];

/**
 * Safe static media files permitted alongside text files
 * (TarGzPackageExtractor.ASSET_EXTENSIONS).
 */
export const ASSET_EXTENSIONS: readonly string[] = [
  'png', 'jpg', 'jpeg', 'webp', 'ogg', 'wav',
];

/** Full publish whitelist: TEXT ∪ ASSET (lowercase, extension without dot). */
export const ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([...TEXT_EXTENSIONS, ...ASSET_EXTENSIONS]);

/** manifest part cap (§8.1 "manifest 上限 64 KiB"). */
export const MANIFEST_MAX_BYTES = 64 * 1024;

/** readme cap (§8.1 / B-R7 "readme ≤ 256 KiB", 超限拒绝发布). */
export const README_MAX_BYTES = 256 * 1024;

/**
 * changelog cap. §8.1 sets no explicit limit; 64 KiB (same as the manifest)
 * is the registry-side sanity bound (reported in RG-P2.md).
 */
export const CHANGELOG_MAX_BYTES = 64 * 1024;

/** Lowercased extension (without dot) of a package-relative path; '' if none. */
export function extensionOf(path: string): string {
  const slash = path.lastIndexOf('/');
  const fileName = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = fileName.lastIndexOf('.');
  return dot < 0 ? '' : fileName.slice(dot + 1).toLowerCase();
}

/** Mod `stripLeadingDotSlash`: repeatedly strip a leading "./". */
export function stripLeadingDotSlash(raw: string): string {
  let p = raw;
  while (p.startsWith('./')) p = p.slice(2);
  return p;
}

/**
 * Port of TarGzPackageExtractor.validateAndNormalizePath — rejects absolute
 * paths, backslashes, empty/`.`/`..` segments, trailing dot/space segments,
 * control characters and Windows-reserved punctuation. Returns the
 * normalized path or null when the path is unsafe.
 */
export function validateArchivePath(rawPath: string): string | null {
  if (!rawPath) return null;
  if (rawPath.startsWith('/') || rawPath.includes('\\')) return null;
  const segments = rawPath.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..' || seg.endsWith('.') || seg.endsWith(' ')) {
      return null;
    }
    for (let i = 0; i < seg.length; i++) {
      const c = seg.charCodeAt(i);
      if (c < 0x20 || c === 0x7f || ':*?"<>|\\'.includes(seg[i] as string)) return null;
    }
  }
  return segments.join('/');
}

/**
 * Port of MacroManifest.escapesPackage — whether a package-relative path
 * points outside the package folder (used for manifest `main`/`exports`
 * targets during the unpack review, §7.3 step 7).
 */
export function escapesPackage(relative: string): boolean {
  const normalized = relative.replace(/\\/g, '/').trim();
  if (normalized.startsWith('/') || normalized.includes(':/') || normalized.startsWith('\\\\')) {
    return true;
  }
  let depth = 0;
  for (const segment of normalized.split('/')) {
    if (segment.length === 0 || segment === '.') continue;
    if (segment === '..') {
      depth--;
      if (depth < 0) return true;
    } else {
      depth++;
    }
  }
  return false;
}

/** Deterministic JSON with object keys sorted — canonical form for "逐字段一致" comparison. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}

/** Field-by-field equality of two JSON documents, ignoring key order. */
export function jsonEquals(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** sha256 of bytes as lowercase 64-char hex. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer as ArrayBuffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
