/**
 * RG-2-4 unit tests — manifest publish validation (§7.3 step 3): every
 * neomacro.schema.json rejection and every semantic rejection rule
 * (package-model plan §3.4 table + MacroManifest rules), plus the registry
 * semver-version requirement.
 */
import { HttpException } from '@nestjs/common';
import {
  CHANGELOG_MAX_BYTES,
  MANIFEST_FILE,
  escapesPackage,
} from '../src/common/tarball-contract';
import { validateManifestPart } from '../src/modules/packages/manifest-validator';
import { defaultManifest } from './helpers/build-tarball';

const LIMITS = { maxDependencies: 32 };

function validText(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...defaultManifest(), ...overrides });
}

interface Issue {
  path: string;
  message: string;
}

/** Returns the invalid_manifest issues[] thrown for `text`, or [] when valid. */
function issuesOf(text: string, limitOverride?: { maxDependencies: number }): Issue[] {
  try {
    validateManifestPart(text, limitOverride ?? LIMITS);
    return [];
  } catch (error) {
    expect(error).toBeInstanceOf(HttpException);
    const body = (error as HttpException).getResponse() as {
      error?: { code?: string; detail?: { issues?: Issue[] } };
    };
    expect(body.error?.code).toBe('invalid_manifest');
    return body.error?.detail?.issues ?? [];
  }
}

/** Asserts the validator rejects `text` with a 422 invalid_manifest. */
function expectInvalid(text: string, limitOverride?: { maxDependencies: number }): void {
  const issues = issuesOf(text, limitOverride);
  expect(issues.length).toBeGreaterThan(0);
}

function expectValid(text: string, limitOverride?: { maxDependencies: number }): void {
  expect(issuesOf(text, limitOverride)).toEqual([]);
}

describe('manifest validation — happy path (§7.3 step 3)', () => {
  it('accepts a complete valid manifest', () => {
    expectValid(validText());
  });

  it('accepts a minimal manifest (only required fields)', () => {
    expectValid(JSON.stringify({ package_id: 'a.b', name: 'b', version: '1.0.0', author: 'a' }));
  });
});

describe('manifest validation — Schema rejections (neomacro.schema.json)', () => {
  it('rejects missing required fields (package_id/name/version/author)', () => {
    for (const field of ['package_id', 'name', 'version', 'author'] as const) {
      const doc = defaultManifest();
      delete doc[field];
      expectInvalid(JSON.stringify(doc));
    }
  });

  it('rejects unknown top-level fields (additionalProperties: false)', () => {
    expectInvalid(validText({ keys: ['a'] }));
    expectInvalid(validText({ triggers: { x: 1 } }));
  });

  it('rejects slug violations (uppercase, hyphen, >64 chars, empty)', () => {
    expectInvalid(validText({ name: 'Coord-HUD' }));
    expectInvalid(validText({ name: 'coord-hud' }));
    expectInvalid(validText({ name: 'c'.repeat(65) }));
    expectInvalid(validText({ name: '' }));
  });

  it('rejects invalid package_id patterns', () => {
    expectInvalid(validText({ package_id: 'nodot' }));
    expectInvalid(validText({ package_id: 'tester.Demo' }));
    expectInvalid(validText({ package_id: 'tester.demo.extra' }));
  });

  it('rejects invalid lifecycle values', () => {
    expectInvalid(validText({ lifecycle: 'auto' }));
    expectInvalid(validText({ lifecycle: 3 }));
  });

  it('rejects bad exports keys and values', () => {
    expectInvalid(validText({ exports: { 'x/y': './lib.js' } })); // key must start with .
    expectInvalid(validText({ exports: { './x': '' } })); // empty target
    expectInvalid(validText({ exports: { './x': 42 } })); // non-string target
  });

  it('rejects bad URIs', () => {
    expectInvalid(validText({ homepage: 'ftp://example.com' }));
    expectInvalid(validText({ supportURL: 'not a url' }));
  });

  it('rejects malformed engines.minecraft shapes', () => {
    expectInvalid(validText({ engines: { neomacros: '>=0.9.0', minecraft: [] } })); // minItems 1
    expectInvalid(validText({ engines: { minecraft: '26.*', neomacros: 1 } }));
    expectInvalid(validText({ engines: { minecraft: ['26.*', '26.*'] } })); // uniqueItems
  });

  it('rejects non-string permissions/keywords items and duplicate entries', () => {
    expectInvalid(validText({ permissions: [1] }));
    expectInvalid(validText({ keywords: ['a', 'a'] }));
  });

  it('rejects malformed dependency values (long form without version, wrong types)', () => {
    expectInvalid(validText({ dependencies: { 'other.lib': { url: 'https://x.test' } } }));
    expectInvalid(validText({ dependencies: { 'other.lib': 5 } }));
    expectInvalid(validText({ dependencies: { 'not-an-id': '^1.0.0' } }));
  });

  it('rejects non-JSON text', () => {
    expectInvalid('{ not json');
  });
});

describe('manifest validation — semantic rejections (§3.4 / MacroManifest rules)', () => {
  it('rejects package_id != <author>.<name>', () => {
    expectInvalid(validText({ package_id: 'someoneelse.demo' }));
  });

  it('rejects dependency keys that are not valid package_ids', () => {
    expectInvalid(validText({ dependencies: { lib: '^1.0.0' } }));
    expectInvalid(validText({ services: { 'X.Y': '^1.0.0' } }));
  });

  it('rejects self-referencing dependencies and services', () => {
    expectInvalid(validText({ dependencies: { 'tester.demo': '^1.0.0' } }));
    expectInvalid(validText({ services: { 'tester.demo': '^1.0.0' } }));
  });

  it('rejects unparseable ranges (short and long form)', () => {
    expectInvalid(validText({ dependencies: { 'other.lib': 'not-a-range' } }));
    expectInvalid(validText({ services: { 'other.lib': { version: 'abc' } } }));
  });

  it('rejects blank ranges', () => {
    expectInvalid(validText({ dependencies: { 'other.lib': '   ' } }));
    expectInvalid(validText({ services: { 'other.lib': { version: ' ' } } }));
  });

  it('rejects engines.neomacros that are not ranges', () => {
    expectInvalid(validText({ engines: { neomacros: 'bananas' } }));
    expectInvalid(validText({ engines: { neomacros: '' } }));
  });

  it('rejects combined dependencies+services over the limit (§8.1)', () => {
    const deps: Record<string, string> = {};
    for (let i = 0; i < 20; i++) deps[`tester.lib_${i}`] = '^1.0.0';
    const services: Record<string, string> = {};
    for (let i = 0; i < 13; i++) services[`tester.svc_${i}`] = '*';
    expectInvalid(validText({ dependencies: deps, services: services }));
    // ...but exactly 32 passes:
    const services2: Record<string, string> = {};
    for (let i = 0; i < 12; i++) services2[`tester.svc_${i}`] = '*';
    expectValid(validText({ dependencies: deps, services: services2 }));
  });

  it('rejects versions that are not valid semver (registry rule: latest ordering)', () => {
    expectInvalid(validText({ version: 'latest' }));
    expectInvalid(validText({ version: '1' }));
    expectInvalid(validText({ version: '0.9' })); // partial x.y — npm-style strict semver required
    expectInvalid(validText({ version: '1.0.0.0' }));
    expectInvalid(validText({ version: '  ' }));
  });

  it('accepts strict semver versions including prereleases', () => {
    expectValid(validText({ version: '1.2.0-beta.1' }));
    expectValid(validText({ version: '0.9.0' }));
  });
});

describe('exports path containment (validated during unpack review — helpers)', () => {
  it('flags paths escaping the package', () => {
    expect(escapesPackage('../out.js')).toBe(true);
    expect(escapesPackage('a/../../out.js')).toBe(true);
    expect(escapesPackage('/abs.js')).toBe(true);
    expect(escapesPackage('C:/abs.js')).toBe(true);
  });

  it('allows in-package relative paths incl. ./ and nested dirs', () => {
    expect(escapesPackage('lib/util.js')).toBe(false);
    expect(escapesPackage('./lib/util.js')).toBe(false);
    expect(escapesPackage('./a/../b.js')).toBe(false);
  });
});

describe('manifest part byte caps', () => {
  it('rejects a manifest over the 64 KiB cap', () => {
    expectInvalid(validText({ description: 'x'.repeat(70 * 1024) }));
  });

  it('exposes the manifest constants used by the pipeline', () => {
    expect(MANIFEST_FILE).toBe('neomacro.json');
    expect(CHANGELOG_MAX_BYTES).toBe(64 * 1024);
  });
});
