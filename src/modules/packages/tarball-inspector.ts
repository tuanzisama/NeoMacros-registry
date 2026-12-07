/**
 * Server-side tarball inspection (§7.3 steps 6+7) — a TypeScript port of the
 * mod unpacker's security invariants (`TarGzPackageExtractor`), so the
 * registry never accepts an archive the client would refuse (B-R5):
 *
 *   - gzip decompression with a hard output cap (gzip-bomb protection)
 *   - corrupt tar/tar.gz rejected
 *   - symlinks, hardlinks, devices, FIFOs rejected
 *   - per-entry path validation (no traversal, no backslashes, no unsafe
 *     segments — validateArchivePath)
 *   - extension whitelist (TEXT ∪ ASSET, see common/tarball-contract.ts)
 *   - entry-count cap and decompressed-size cap
 *   - single top-level directory unwrap (or manifest at archive root)
 *   - AppleDouble metadata entries (`._*`, `__MACOSX/`) ignored
 *   - duplicate entries rejected
 *
 * Manifest cross-checks against the uploaded manifest part (step 7):
 *   - neomacro.json must exist at the (unwrapped) root
 *   - its parsed JSON must equal the manifest part field-by-field
 *   - `main` / default `index.js` entry and every `exports` target must exist
 *     inside the package, and must not escape it
 */
import { gunzipSync } from 'node:zlib';
import { TarReaderSync } from 'tar';
import { ApiError, apiError } from '../../common/api-error';
import {
  ALLOWED_EXTENSIONS,
  MANIFEST_FILE,
  README_CANDIDATES,
  README_MAX_BYTES,
  escapesPackage,
  extensionOf,
  jsonEquals,
  stripLeadingDotSlash,
  validateArchivePath,
} from '../../common/tarball-contract';
import type { ManifestDocument } from './manifest-schema';

/** Tar entry types accepted as regular files (tar v8 EntryTypeName). */
const FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);
/** Metadata entry types the parser surfaces for completeness; silently skipped. */
const META_TYPES = new Set([
  'ExtendedHeader',
  'GlobalExtendedHeader',
  'NextFileHasLongPath',
  'NextFileHasLongLinkpath',
  'OldGnuLongPath',
]);

export interface TarballLimits {
  /** Max decompressed bytes (same value as the compressed cap, per the mod). */
  maxBytes: number;
  /** Max regular-file entries. */
  maxFiles: number;
}

export interface InspectedTarball {
  /** Package-relative (unwrapped) path -> file bytes. */
  files: Map<string, Buffer>;
  /** Number of kept regular files == files.size. */
  fileCount: number;
  /** Parsed neomacro.json from the archive. */
  manifest: ManifestDocument;
  /** Root README.md text, or null when absent (§7.2 packument readme). */
  readme: string | null;
}

const invalidTarball = (message: string): ApiError => apiError.invalidTarball(message);
const manifestMismatch = (message: string): ApiError => apiError.manifestMismatch(message);

/**
 * Structural pass (step 6 + the archive half of step 7): decompress, walk
 * every entry, enforce caps/path/type/extension rules, unwrap the single
 * top-level directory, and locate neomacro.json + README.md.
 */
function readArchive(buffer: Buffer, limits: TarballLimits): {
  files: Map<string, Buffer>;
  readme: string | null;
} {
  let raw: Buffer;
  try {
    raw = gunzipSync(buffer, { maxOutputLength: limits.maxBytes });
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    if (e.code === 'ERR_BUFFER_TOO_LARGE') {
      throw invalidTarball(`decompressed archive exceeds the maximum size of ${limits.maxBytes} bytes`);
    }
    throw invalidTarball('invalid or corrupt tar.gz archive');
  }

  const rawFiles = new Map<string, Buffer>();
  let totalDecompressed = 0;
  let reader: TarReaderSync;
  try {
    reader = new TarReaderSync(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  } catch {
    throw invalidTarball('invalid or corrupt tar.gz archive');
  }

  try {
    for (const entry of reader) {
      const type = entry.type;
      if (type === 'Directory') continue; // mod skips type '5'
      if (META_TYPES.has(type)) continue; // consumed by the parser; not surfaced normally
      if (type === 'Link' || type === 'SymbolicLink') {
        throw invalidTarball(`symlinks and hardlinks are forbidden in script packages: ${entry.path}`);
      }
      if (!FILE_TYPES.has(type)) {
        throw invalidTarball(`unsupported tar entry type '${type}' for: ${entry.path}`);
      }

      // Regular file: enforce caps before buffering the body.
      if (rawFiles.size >= limits.maxFiles) {
        throw invalidTarball(`archive exceeds maximum file count of ${limits.maxFiles}`);
      }
      totalDecompressed += entry.size;
      if (totalDecompressed > limits.maxBytes) {
        throw invalidTarball(
          `extracted archive exceeds maximum size of ${limits.maxBytes} bytes`,
        );
      }

      const body = Buffer.from(reader.readBody(entry) ?? new Uint8Array(0));
      const cleaned = stripLeadingDotSlash(entry.path);

      // Ignore macOS AppleDouble metadata entries (mod behaviour).
      const slash = cleaned.lastIndexOf('/');
      const base = slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
      if (base.startsWith('._') || cleaned.startsWith('__MACOSX/')) continue;

      if (rawFiles.has(cleaned)) throw invalidTarball(`duplicate tar entry: ${cleaned}`);
      rawFiles.set(cleaned, body);
    }
  } finally {
    reader.return?.();
  }

  if (rawFiles.size === 0) throw invalidTarball('archive contains no files');

  // Single top-level directory unwrap (mod unwrapSingleTopDirectory).
  const unwrapped = unwrapSingleTopDirectory(rawFiles);

  // Path + extension validation on the final (unwrapped) paths.
  const files = new Map<string, Buffer>();
  for (const [rawPath, content] of unwrapped) {
    const normalized = validateArchivePath(rawPath);
    if (normalized === null) throw invalidTarball(`illegal path in archive: ${rawPath}`);
    const ext = extensionOf(normalized);
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      throw invalidTarball(`file extension not allowed in script package: ${normalized}`);
    }
    files.set(normalized, content);
  }

  const readme = findReadme(files);
  return { files, readme };
}

/** Mod unwrapSingleTopDirectory: strip one common first segment unless a manifest sits at the root. */
function unwrapSingleTopDirectory(files: Map<string, Buffer>): Map<string, Buffer> {
  if (files.has(MANIFEST_FILE)) return files;
  let commonPrefix: string | null = null;
  for (const path of files.keys()) {
    const slash = path.indexOf('/');
    if (slash <= 0) return files;
    const first = path.slice(0, slash);
    if (commonPrefix === null) commonPrefix = first;
    else if (commonPrefix !== first) return files;
  }
  if (commonPrefix === null) return files;
  const skip = commonPrefix.length + 1;
  const unwrapped = new Map<string, Buffer>();
  for (const [path, content] of files) {
    const stripped = path.slice(skip);
    if (stripped.length > 0) unwrapped.set(stripped, content);
  }
  return unwrapped;
}

function findReadme(files: Map<string, Buffer>): string | null {
  for (const candidate of README_CANDIDATES) {
    const found = [...files.keys()].find((p) => p.toLowerCase() === candidate);
    if (found !== undefined) {
      const text = files.get(found)?.toString('utf8') ?? '';
      if (Buffer.byteLength(text, 'utf8') > README_MAX_BYTES) {
        throw invalidTarball(`readme exceeds the ${README_MAX_BYTES} byte limit`);
      }
      return text;
    }
  }
  return null;
}

/**
 * Full publish-time inspection: structural pass + manifest cross-checks.
 * Throws 422 invalid_tarball / manifest_mismatch per §7.3 step 7.
 */
export function inspectTarball(
  tarGz: Buffer,
  manifestDoc: ManifestDocument,
  packageId: string,
  limits: TarballLimits,
): InspectedTarball {
  const { files, readme } = readArchive(tarGz, limits);

  // The archive must carry neomacro.json at its root.
  const manifestEntry = files.get(MANIFEST_FILE);
  if (manifestEntry === undefined) {
    throw invalidTarball(`package is missing ${MANIFEST_FILE} at its root`);
  }
  let archivedManifest: unknown;
  try {
    archivedManifest = JSON.parse(manifestEntry.toString('utf8'));
  } catch {
    throw manifestMismatch(`the ${MANIFEST_FILE} inside the tarball is not valid JSON`);
  }
  // Identity check, mirroring the mod's expectedPackageId comparison.
  const archivedPackageId =
    typeof (archivedManifest as ManifestDocument)['package_id'] === 'string'
      ? (archivedManifest as ManifestDocument)['package_id']
      : '';
  if (archivedPackageId !== packageId) {
    throw manifestMismatch(
      `package manifest package_id '${archivedPackageId}' does not match expected '${packageId}'`,
    );
  }
  // Field-by-field equality with the uploaded manifest part (§7.3 step 7).
  if (!jsonEquals(archivedManifest, manifestDoc)) {
    throw manifestMismatch(
      `the ${MANIFEST_FILE} inside the tarball does not match the uploaded manifest part`,
    );
  }

  // main / entry file must exist (mod resolveEntryPath).
  const mainRaw = typeof manifestDoc['main'] === 'string' ? manifestDoc['main'] : '';
  const main = stripLeadingDotSlash(mainRaw.replace(/\\/g, '/'));
  const entryPath = main.length > 0 ? main : 'index.js';
  if (!files.has(entryPath)) {
    throw manifestMismatch(
      mainRaw.length > 0
        ? `manifest main '${mainRaw}' does not exist in the package`
        : 'package is missing entry file (index.js or manifest main)',
    );
  }

  // exports targets must exist and stay inside the package (MacroManifest.escapesPackage).
  const exportsMap = manifestDoc['exports'];
  if (typeof exportsMap === 'object' && exportsMap !== null && !Array.isArray(exportsMap)) {
    for (const [subpath, target] of Object.entries(exportsMap as Record<string, unknown>)) {
      if (typeof target !== 'string') continue; // Schema rejects earlier.
      if (escapesPackage(target)) {
        throw manifestMismatch(`exports['${subpath}'] escapes the package folder`);
      }
      const normalizedTarget = stripLeadingDotSlash(target.replace(/\\/g, '/'));
      if (!files.has(normalizedTarget)) {
        throw manifestMismatch(
          `exports['${subpath}'] points to '${target}' which does not exist in the package`,
        );
      }
    }
  }

  return { files, fileCount: files.size, manifest: archivedManifest as ManifestDocument, readme };
}
