/**
 * RG-2-4 unit tests — the dist-tags `latest` recompute (§7.3 step 9,
 * "latest tag 重算=最高 semver") and the packument derived fields (§7.2).
 */
import { buildVersionObject, tarballUrl } from '../src/modules/packages/packument';
import { deriveMcVersions, deriveMinModVersion, pickLatestVersion, sortVersionsDesc } from '../src/modules/packages/version-utils';
import { defaultManifest } from './helpers/build-tarball';
import type { PackageRow, PackageVersionRow } from '../src/modules/packages/read-rows';

describe('pickLatestVersion — highest semver wins (§7.3 step 9)', () => {
  it('returns the highest semver among published versions', () => {
    expect(pickLatestVersion(['1.2.0', '0.9.0', '1.10.0', '1.9.0'])).toBe('1.10.0');
  });

  it('orders numerically, not lexically (9.x < 10.x)', () => {
    expect(pickLatestVersion(['0.9.0', '0.10.0'])).toBe('0.10.0');
    expect(pickLatestVersion(['9.0.0', '10.0.0'])).toBe('10.0.0');
  });

  it('treats prereleases as lower than the release of the same core', () => {
    expect(pickLatestVersion(['1.1.0-beta.1', '1.1.0'])).toBe('1.1.0');
    expect(pickLatestVersion(['1.1.0-beta.1', '1.0.0'])).toBe('1.1.0-beta.1');
  });

  it('returns null for an empty list', () => {
    expect(pickLatestVersion([])).toBeNull();
  });

  it('tolerates entries that fail semver.valid by ignoring them', () => {
    // All published versions are semver-validated at publish; the filter is
    // purely defensive for tombstones/admin rows from other writers.
    expect(pickLatestVersion(['1.0.0', 'garbage'])).toBe('1.0.0');
    expect(pickLatestVersion(['garbage'])).toBeNull();
  });
});

describe('sortVersionsDesc — packument versions map ordering', () => {
  it('sorts newest first', () => {
    expect(sortVersionsDesc(['1.0.0', '1.2.0', '0.9.0', '1.1.0'])).toEqual([
      '1.2.0',
      '1.1.0',
      '1.0.0',
      '0.9.0',
    ]);
  });
});

describe('packument derived fields (§7.2)', () => {
  const pkg = {
    id: 'tuanzi.coord_hud',
    owner_user_id: 'u1',
    visibility: 'public',
    deprecated_message: null,
    downloads_total: '1234',
    created_at: new Date('2026-12-01T00:00:00Z'),
    updated_at: new Date('2026-12-06T00:00:00Z'),
  } as PackageRow;

  const row = (manifest: Record<string, unknown>, overrides: Partial<PackageVersionRow> = {}) =>
    ({
      package_id: 'tuanzi.coord_hud',
      version: manifest['version'],
      manifest,
      dependencies: {},
      services: {},
      engines: {},
      changelog: 'Initial release',
      readme: '# Readme\n',
      sha256: 'a'.repeat(64),
      size: 2048,
      file_count: 3,
      published_at: new Date('2026-12-05T00:00:00Z'),
      published_by: 'u1',
      deprecated_message: null,
      ...overrides,
    }) as PackageVersionRow;

  it('derives minModVersion from engines.neomacros lower bound', () => {
    expect(deriveMinModVersion(defaultManifest())).toBe('0.9.0');
    expect(deriveMinModVersion({ engines: { neomacros: '>=0.9.0 <0.11.0' } })).toBe('0.9.0');
    expect(deriveMinModVersion({})).toBeNull();
    // '*' admits everything → the minimum is 0.0.0 (display-only field).
    expect(deriveMinModVersion({ engines: { neomacros: '*' } })).toBe('0.0.0');
  });

  it('normalizes mcVersions (string -> [string])', () => {
    expect(deriveMcVersions(defaultManifest())).toEqual(['26.*']);
    expect(deriveMcVersions({ engines: { minecraft: ['1.21.6', '26.*'] } })).toEqual(['1.21.6', '26.*']);
    expect(deriveMcVersions({})).toEqual([]);
  });

  it('builds the §7.2 version object shape', () => {
    const manifest = defaultManifest('tuanzi.coord_hud', '1.2.0');
    const object = buildVersionObject(pkg, row(manifest), 'https://registry.test');
    expect(object).toEqual({
      version: '1.2.0',
      engines: { neomacros: '>=0.9.0', minecraft: '26.*' },
      minModVersion: '0.9.0',
      mcVersions: ['26.*'],
      permissions: ['command'],
      dependencies: {},
      services: {},
      changelog: 'Initial release',
      releasedAt: '2026-12-05T00:00:00.000Z',
      deprecated: null,
      dist: {
        tarball: 'https://registry.test/packages/tuanzi.coord_hud/-/tuanzi.coord_hud-1.2.0.tar.gz',
        sha256: 'a'.repeat(64),
        size: 2048,
        fileCount: 3,
      },
    });
  });

  it('exposes the deprecated message when set', () => {
    const object = buildVersionObject(
      pkg,
      row(defaultManifest(), { deprecated_message: 'use 2.0.0' }),
      'https://registry.test',
    );
    expect(object.deprecated).toBe('use 2.0.0');
  });

  it('exposes unpublishedAt only when the version carries a tombstone marker (§8.2)', () => {
    // Absent column (synthetic rows) = live → no marker.
    expect(buildVersionObject(pkg, row(defaultManifest()), 'https://r.test').unpublishedAt).toBeUndefined();
    const tombstoned = buildVersionObject(
      pkg,
      row(defaultManifest(), { unpublished_at: new Date('2026-12-07T00:00:00Z') }),
      'https://r.test',
    );
    expect(tombstoned.unpublishedAt).toBe('2026-12-07T00:00:00.000Z');
    // dist stays intact so strict parsers keep working.
    expect(tombstoned.dist).toBeDefined();
  });

  it('builds the tarball URL in the §7.2 grammar', () => {
    expect(tarballUrl('http://127.0.0.1:3000', 'tuanzi.coord_hud', '1.2.0')).toBe(
      'http://127.0.0.1:3000/packages/tuanzi.coord_hud/-/tuanzi.coord_hud-1.2.0.tar.gz',
    );
  });
});
