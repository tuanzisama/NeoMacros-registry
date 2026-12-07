/**
 * Entry point for `@better-auth/cli` (RG-0-2 item 3).
 *
 * The CLI locates an `auth` export in this file (default search paths are
 * `./*`, `./utils`, `./lib` and their `src/` variants; overridden here so the
 * instance can live in src/modules/auth). Usage:
 *
 *   DATABASE_URL=postgres://… BETTER_AUTH_SECRET=… \
 *     pnpm dlx @better-auth/cli@latest migrate --config auth.ts --yes
 *
 * Prefer the programmatic path (better-auth/db/migration → getMigrations,
 * used by test/auth-tables.ts) — it runs the better-auth version actually
 * installed in this repo, while the CLI bundles its own core. See
 * plan/reports/RG-P0-auth.md.
 */
import { createDb, createPool } from './src/db';
import { createAuth, type AuthEnv } from './src/modules/auth/auth';

const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error('DATABASE_URL is required by the better-auth CLI entry (auth.ts)');
}

const env: AuthEnv = {
  betterAuthSecret:
    process.env.BETTER_AUTH_SECRET ?? 'cli-placeholder-secret-0123456789abcdef',
  betterAuthUrl: process.env.BETTER_AUTH_URL ?? 'http://127.0.0.1:3000',
  githubClientId: process.env.GITHUB_CLIENT_ID ?? null,
  githubClientSecret: process.env.GITHUB_CLIENT_SECRET ?? null,
};

export const auth = createAuth(createDb(createPool(url)), env);
