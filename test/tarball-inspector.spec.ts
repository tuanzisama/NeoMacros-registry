/**
 * RG-2-4 unit tests — the tarball inspector (publish steps 6+7). Builds the
 * valid archive and every malicious counterexample in memory via
 * test/helpers/build-tarball.ts and asserts the §7.3 failure codes.
 */
import { ApiError } from '../src/common/api-error';
import { ALLOWED_EXTENSIONS, TEXT_EXTENSIONS, ASSET_EXTENSIONS } from '../src/common/tarball-contract';
import { inspectTarball } from '../src/modules/packages/tarball-inspector';
import {
  buildValidPackage,
  corruptTarball,
  createTarGz,
  defaultManifest,
  doubleTopDirTarball,
  hardlinkTarball,
  manyFilesTarball,
  oversizeTarball,
  symlinkTarball,
  traversalTarball,
} from './helpers/build-tarball';

const LIMITS = { maxBytes: 10 * 1024 * 1024, maxFiles: 200 };

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error(`expected ApiError with code ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe(code);
  }
}

const manifestDoc = () => defaultManifest() as Record<string, unknown>;

describe('tarball inspector — whitelist constants (B-R5 shared table)', () => {
  it('matches the mod TarGzPackageExtractor TEXT/ASSET tables', () => {
    expect([...TEXT_EXTENSIONS].sort()).toEqual(
      ['cjs', 'js', 'json', 'lang', 'md', 'mjs', 'properties', 'txt', 'yml', 'yaml'].sort(),
    );
    expect([...ASSET_EXTENSIONS].sort()).toEqual(['jpeg', 'jpg', 'ogg', 'png', 'wav', 'webp'].sort());
    expect(ALLOWED_EXTENSIONS.size).toBe(TEXT_EXTENSIONS.length + ASSET_EXTENSIONS.length);
  });
});

describe('tarball inspector — valid archives (§7.3 step 7)', () => {
  it('inspects a root-manifest archive and extracts readme + fileCount', () => {
    const pkg = buildValidPackage({ packageId: 'tester.demo', version: '1.0.0' });
    const inspected = inspectTarball(pkg.tarball, pkg.manifest, 'tester.demo', LIMITS);
    expect(inspected.fileCount).toBe(3); // neomacro.json + index.js + README.md
    expect(inspected.readme).toContain('# Demo');
    expect(inspected.files.has('neomacro.json')).toBe(true);
    expect(inspected.files.has('index.js')).toBe(true);
    expect(inspected.files.has('README.md')).toBe(true);
    expect(inspected.manifest).toEqual(pkg.manifest);
  });

  it('unwraps a single top-level directory (mod unwrap semantics)', () => {
    const pkg = buildValidPackage({ layout: 'tester.demo-1.0.0' });
    const inspected = inspectTarball(pkg.tarball, pkg.manifest, 'tester.demo', LIMITS);
    expect(inspected.files.has('neomacro.json')).toBe(true);
    expect(inspected.readme).toContain('# Demo');
  });

  it('supports long paths via PAX headers', () => {
    const longName = `${'d'.repeat(120)}.js`;
    const pkg = buildValidPackage({ files: { [longName]: '// deep\n' } });
    const inspected = inspectTarball(pkg.tarball, pkg.manifest, 'tester.demo', LIMITS);
    expect(inspected.files.has(longName)).toBe(true);
  });

  it('ignores macOS AppleDouble metadata entries', () => {
    const pkg = buildValidPackage({ files: { '._hidden.js': 'junk' } });
    const inspected = inspectTarball(pkg.tarball, pkg.manifest, 'tester.demo', LIMITS);
    expect(inspected.files.has('._hidden.js')).toBe(false);
    expect(inspected.fileCount).toBe(3); // manifest + index.js + README.md
  });

  it('rejects duplicate archive entries', () => {
    const tarball = createTarGz([
      { path: 'neomacro.json', content: '{}' },
      { path: 'index.js', content: '// a\n' },
      { path: 'index.js', content: '// b\n' },
    ]);
    expectCode(
      () => inspectTarball(tarball, { package_id: 'x' } as Record<string, unknown>, 'x', LIMITS),
      'invalid_tarball',
    );
  });
});

describe('tarball inspector — manifest cross-checks (manifest_mismatch)', () => {
  it('rejects when the archive manifest differs field-by-field from the part', () => {
    const pkg = buildValidPackage();
    const tampered = { ...pkg.manifest, version: '9.9.9' };
    expectCode(
      () => inspectTarball(pkg.tarball, tampered, 'tester.demo', LIMITS),
      'manifest_mismatch',
    );
  });

  it('rejects when the archive manifest is not valid JSON', () => {
    const tarball = createTarGz([
      { path: 'neomacro.json', content: '{broken' },
      { path: 'index.js', content: '// ok\n' },
    ]);
    expectCode(
      () => inspectTarball(tarball, manifestDoc(), 'tester.demo', LIMITS),
      'manifest_mismatch',
    );
  });

  it('rejects a wrong package_id inside the archive', () => {
    const pkg = buildValidPackage();
    expectCode(
      () => inspectTarball(pkg.tarball, pkg.manifest, 'someoneelse.demo', LIMITS),
      'manifest_mismatch',
    );
  });

  it('rejects a missing entry file (no main, no index.js)', () => {
    const pkg = buildValidPackage({ indexJs: false });
    expectCode(
      () => inspectTarball(pkg.tarball, pkg.manifest, 'tester.demo', LIMITS),
      'manifest_mismatch',
    );
  });

  it('rejects a declared main that does not exist', () => {
    const pkg = buildValidPackage({ manifestOverrides: { main: 'missing.js' } });
    expectCode(
      () => inspectTarball(pkg.tarball, pkg.manifest, 'tester.demo', LIMITS),
      'manifest_mismatch',
    );
  });

  it('accepts a declared main that exists', () => {
    const pkg = buildValidPackage({ manifestOverrides: { main: 'entry.js' }, files: { 'entry.js': '// e\n' } });
    const inspected = inspectTarball(pkg.tarball, pkg.manifest, 'tester.demo', LIMITS);
    expect(inspected.files.has('entry.js')).toBe(true);
  });

  it('rejects exports targets that do not exist', () => {
    const pkg = buildValidPackage({ manifestOverrides: { exports: { './lib': 'nope.js' } } });
    expectCode(
      () => inspectTarball(pkg.tarball, pkg.manifest, 'tester.demo', LIMITS),
      'manifest_mismatch',
    );
  });

  it('rejects exports targets that escape the package folder', () => {
    const pkg = buildValidPackage({ manifestOverrides: { exports: { './lib': '../evil.js' } } });
    expectCode(
      () => inspectTarball(pkg.tarball, pkg.manifest, 'tester.demo', LIMITS),
      'manifest_mismatch',
    );
  });

  it('rejects an archive without neomacro.json at its root', () => {
    const tarball = createTarGz([{ path: 'index.js', content: '// only\n' }]);
    expectCode(
      () => inspectTarball(tarball, manifestDoc(), 'tester.demo', LIMITS),
      'invalid_tarball',
    );
  });
});

describe('tarball inspector — malicious archives (invalid_tarball)', () => {
  it('rejects two top-level directories (no root manifest)', () => {
    const pkg = buildValidPackage();
    const tarball = doubleTopDirTarball(pkg.manifestText);
    expectCode(
      () => inspectTarball(tarball, pkg.manifest, 'tester.demo', LIMITS),
      'invalid_tarball',
    );
  });

  it('rejects path traversal entries', () => {
    const pkg = buildValidPackage();
    const tarball = traversalTarball(pkg.manifestText);
    expectCode(
      () => inspectTarball(tarball, pkg.manifest, 'tester.demo', LIMITS),
      'invalid_tarball',
    );
  });

  it('rejects symlink entries', () => {
    const pkg = buildValidPackage();
    const tarball = symlinkTarball(pkg.manifestText);
    expectCode(
      () => inspectTarball(tarball, pkg.manifest, 'tester.demo', LIMITS),
      'invalid_tarball',
    );
  });

  it('rejects hardlink entries', () => {
    const pkg = buildValidPackage();
    const tarball = hardlinkTarball(pkg.manifestText);
    expectCode(
      () => inspectTarball(tarball, pkg.manifest, 'tester.demo', LIMITS),
      'invalid_tarball',
    );
  });

  it('rejects disallowed file extensions', () => {
    const pkg = buildValidPackage({ files: { 'payload.exe': 'MZ...' } });
    expectCode(
      () => inspectTarball(pkg.tarball, pkg.manifest, 'tester.demo', LIMITS),
      'invalid_tarball',
    );
  });

  it('rejects archives over the entry-count cap', () => {
    const tarball = manyFilesTarball(201);
    expectCode(
      () => inspectTarball(tarball, { package_id: 'x' } as Record<string, unknown>, 'x', LIMITS),
      'invalid_tarball',
    );
  });

  it('rejects archives whose decompressed size exceeds the cap', () => {
    const tarball = oversizeTarball(1024 * 1024);
    expectCode(
      () => inspectTarball(tarball, { package_id: 'x' } as Record<string, unknown>, 'x', {
        maxBytes: 256 * 1024,
        maxFiles: 200,
      }),
      'invalid_tarball',
    );
  });

  it('rejects corrupt gzip streams', () => {
    expectCode(
      () => inspectTarball(corruptTarball(), manifestDoc(), 'tester.demo', LIMITS),
      'invalid_tarball',
    );
  });

  it('rejects empty archives', () => {
    expectCode(
      () => inspectTarball(createTarGz([]), manifestDoc(), 'tester.demo', LIMITS),
      'invalid_tarball',
    );
  });
});
