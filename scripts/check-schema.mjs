/**
 * Schema drift check (F-R-4): the vendored neomacro.schema.json must stay
 * byte-equivalent (modulo key order) to the canonical copy published by the
 * Docs repo. CI fails loudly on drift or unreachable remote; set
 * SCHEMA_REMOTE_URL to pin a commit instead of a branch in production CI.
 */
import { readFileSync } from 'node:fs';

const remoteUrl =
  process.env.SCHEMA_REMOTE_URL ??
  'https://raw.githubusercontent.com/tuanzisama/NeoMacros-Docs/master/marketplace/neomacro.schema.json';
const localPath = new URL('../src/modules/packages/neomacro.schema.json', import.meta.url);

const sortKeys = (value) => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
};

try {
  const res = await fetch(remoteUrl);
  if (!res.ok) {
    console.error(`schema:check: remote fetch failed (${res.status}) from ${remoteUrl}`);
    process.exit(1);
  }
  const local = sortKeys(JSON.parse(readFileSync(localPath, 'utf8')));
  const remote = sortKeys(JSON.parse(await res.text()));
  if (JSON.stringify(local) !== JSON.stringify(remote)) {
    console.error(
      'schema:check: DRIFT — vendored src/modules/packages/neomacro.schema.json differs from ' +
        remoteUrl +
        '. Re-copy the canonical schema from the Docs repo and adjust validation if fields changed.',
    );
    process.exit(1);
  }
  console.log('schema:check: vendored manifest schema matches the canonical copy.');
} catch (error) {
  console.error('schema:check: failed —', error);
  process.exit(1);
}
