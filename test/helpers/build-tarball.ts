/**
 * RG-2-4 test infrastructure — build `.tar.gz` packages in-memory, on the
 * "打包原样字节" principle of the mod test helper (TarGzPackageExtractor
 * .createTarGz / MarketplaceApiIntegrationTest stubs). Produces both valid
 * publish payloads and the malicious-archive counterexamples the publish
 * pipeline must reject (traversal paths, symlinks, double top-level dirs,
 * entry-count overflow, manifest mismatch, oversize).
 *
 * Zero-dependency POSIX ustar writer with PAX extended headers for long or
 * non-ASCII paths — same layout the mod's writer produces.
 */
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const BLOCK_SIZE = 512;

export type TarEntryType = 'file' | 'directory' | 'symlink' | 'hardlink';

export interface TarEntrySpec {
  /** Archive path as-is (may be malicious — traversal, backslash, etc.). */
  path: string;
  type?: TarEntryType;
  content?: string | Buffer;
  /** Link target for symlink/hardlink entries. */
  linkName?: string;
}

/** Builds a deterministic ustar .tar.gz from entry specs. */
export function createTarGz(entries: TarEntrySpec[]): Buffer {
  const tarChunks: Buffer[] = [];
  for (const entry of entries) {
    const content =
      entry.type === 'file' || entry.type === undefined
        ? Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content ?? '', 'utf8')
        : Buffer.alloc(0);
    const pathBytes = Buffer.from(entry.path, 'utf8');
    const pureAscii = isPureAscii(entry.path);
    if (pathBytes.length > 100 || !pureAscii) {
      // PAX extended header carrying the real path.
      const paxPayload = encodePaxRecord('path', entry.path);
      tarChunks.push(
        tarHeader(`PaxHeaders/${Math.abs(hashCode(entry.path))}`, paxPayload.length, 'x'),
        padded(paxPayload),
      );
      tarChunks.push(
        tarHeader(`entry_${Math.abs(hashCode(entry.path))}`, content.length, entryTypeFlag(entry)),
        padded(content),
      );
    } else {
      tarChunks.push(tarHeader(entry.path, content.length, entryTypeFlag(entry), entry.linkName));
      tarChunks.push(padded(content)); // empty for size-0 entries
    }
  }
  // End-of-archive marker: two zero blocks.
  tarChunks.push(Buffer.alloc(BLOCK_SIZE * 2));
  return gzipSync(Buffer.concat(tarChunks));
}

function entryTypeFlag(entry: TarEntrySpec): string {
  switch (entry.type) {
    case 'directory':
      return '5';
    case 'symlink':
      return '2';
    case 'hardlink':
      return '1';
    default:
      return '0';
  }
}

/** One 512-byte ustar header with checksum. */
function tarHeader(name: string, size: number, typeFlag: string, linkName = ''): Buffer {
  const header = Buffer.alloc(BLOCK_SIZE, 0);
  header.write(name.slice(0, 100), 0, 100, 'ascii');
  header.write('0000644\0', 100, 'ascii'); // mode
  header.write('0000000\0', 108, 'ascii'); // uid
  header.write('0000000\0', 116, 'ascii'); // gid
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write('00000000000\0', 136, 'ascii'); // mtime
  header.write('        ', 148, 'ascii'); // checksum placeholder (spaces)
  header.write(typeFlag, 156, 'ascii');
  header.write(linkName.slice(0, 100), 157, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  let sum = 0;
  for (const b of header) sum += b;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

function padded(data: Buffer): Buffer {
  const remainder = data.length % BLOCK_SIZE;
  if (remainder === 0) return data;
  return Buffer.concat([data, Buffer.alloc(BLOCK_SIZE - remainder)]);
}

/** `length + " key=value\n"` PAX record. */
function encodePaxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`, 'utf8');
  let totalLen = body.length + String(body.length).length;
  while (totalLen !== body.length + String(totalLen).length) {
    totalLen = body.length + String(totalLen).length;
  }
  return Buffer.concat([Buffer.from(String(totalLen), 'ascii'), body]);
}

function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return h;
}

function isPureAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

// ---- package-level builders -----------------------------------------------

export interface BuiltPackage {
  /** The manifest document as an object. */
  manifest: Record<string, unknown>;
  /** The manifest as text (the multipart `manifest` field). */
  manifestText: string;
  /** The tarball bytes (the multipart `tarball` file). */
  tarball: Buffer;
}

export interface ValidPackageOptions {
  packageId?: string;
  version?: string;
  /** Extra files inside the package (paths relative to the package root). */
  files?: Record<string, string | Buffer>;
  /** Include a root README.md (default true). */
  readme?: string | false;
  /** Archive layout: 'root' (manifest at archive root) or a top directory name. */
  layout?: string;
  /** Overrides merged into the manifest (can make it deliberately invalid). */
  manifestOverrides?: Record<string, unknown>;
  /** Include index.js entry (default true). */
  indexJs?: string | false;
}

/** The default valid manifest used across tests. */
export function defaultManifest(packageId = 'tester.demo', version = '1.0.0'): Record<string, unknown> {
  const [author, name] = packageId.split('.');
  return {
    package_id: packageId,
    name,
    version,
    author,
    description: 'Test package',
    license: 'MIT',
    lifecycle: 'world',
    engines: { neomacros: '>=0.9.0', minecraft: '26.*' },
    permissions: ['command'],
    keywords: ['test'],
  };
}

/**
 * A valid publish payload: manifest (JSON text) + tarball (neomacro.json,
 * index.js, README.md, optional extra files, optionally wrapped in a single
 * top-level directory).
 */
export function buildValidPackage(options: ValidPackageOptions = {}): BuiltPackage {
  const packageId = options.packageId ?? 'tester.demo';
  const version = options.version ?? '1.0.0';
  const manifest = {
    ...defaultManifest(packageId, version),
    ...options.manifestOverrides,
  };
  const manifestText = JSON.stringify(manifest, null, 2);

  const fileSpecs: TarEntrySpec[] = [];
  const prefix = options.layout === undefined || options.layout === 'root' ? '' : `${options.layout}/`;
  fileSpecs.push({
    path: `${prefix}neomacro.json`,
    content: manifestText,
  });
  const indexJs = options.indexJs === false ? undefined : (options.indexJs ?? '// demo entry\n');
  if (indexJs !== undefined) fileSpecs.push({ path: `${prefix}index.js`, content: indexJs });
  if (options.readme !== false) {
    fileSpecs.push({
      path: `${prefix}README.md`,
      content: options.readme ?? '# Demo\n\nTest readme.\n',
    });
  }
  for (const [path, content] of Object.entries(options.files ?? {})) {
    fileSpecs.push({ path: `${prefix}${path}`, content });
  }
  return { manifest, manifestText, tarball: createTarGz(fileSpecs) };
}

/** A tarball whose decompressed content exceeds `minBytes` (random → incompressible). */
export function oversizeTarball(minBytes: number): Buffer {
  const big = randomBytes(minBytes + 64 * 1024);
  return createTarGz([{ path: 'neomacro.json', content: '{}' }, { path: 'blob.bin', content: big }]);
}

/** N regular files (for the entry-count cap counterexample). */
export function manyFilesTarball(count: number): Buffer {
  const entries: TarEntrySpec[] = [{ path: 'neomacro.json', content: '{}' }];
  for (let i = 0; i < count; i++) {
    entries.push({ path: `f${String(i).padStart(4, '0')}.js`, content: `// file ${i}\n` });
  }
  return createTarGz(entries);
}

/** An archive with entries under two different top-level directories. */
export function doubleTopDirTarball(manifestText: string): Buffer {
  return createTarGz([
    { path: 'pkg_a/neomacro.json', content: manifestText },
    { path: 'pkg_a/index.js', content: '// a\n' },
    { path: 'pkg_b/stray.js', content: '// b\n' },
  ]);
}

/** Path traversal entry next to a valid root manifest. */
export function traversalTarball(manifestText: string): Buffer {
  return createTarGz([
    { path: 'neomacro.json', content: manifestText },
    { path: 'index.js', content: '// ok\n' },
    { path: '../escaped.js', content: 'evil\n' },
  ]);
}

/** A symlink entry (typeflag '2'), which the mod/registry must refuse. */
export function symlinkTarball(manifestText: string): Buffer {
  return createTarGz([
    { path: 'neomacro.json', content: manifestText },
    { path: 'index.js', content: '// ok\n' },
    { path: 'link.js', type: 'symlink', linkName: 'index.js', content: '' },
  ]);
}

/** A hardlink entry (typeflag '1'). */
export function hardlinkTarball(manifestText: string): Buffer {
  return createTarGz([
    { path: 'neomacro.json', content: manifestText },
    { path: 'index.js', content: '// ok\n' },
    { path: 'dup.js', type: 'hardlink', linkName: 'index.js', content: '' },
  ]);
}

/** Corrupt bytes claiming to be gzip. */
export function corruptTarball(): Buffer {
  return Buffer.from('this is not a gzip stream');
}
