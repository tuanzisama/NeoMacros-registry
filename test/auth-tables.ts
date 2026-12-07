import { getMigrations } from 'better-auth/db/migration';
import type { Kysely } from 'kysely';
import { createAuth, type AuthEnv } from '../src/modules/auth/auth';

/**
 * RG-0-2 item 3 — create/repair better-auth's account tables before tests
 * run, using the programmatic migration API (`better-auth/db/migration`) of
 * the better-auth version actually installed in this repo. No CLI spawn, no
 * network fetch, no hand-written DDL; idempotent (no-op when tables exist).
 * CI wiring: call this from jest globalSetup (or the spec's beforeAll as
 * done here) with the CI DATABASE_URL. See plan/reports/RG-P0-auth.md.
 */
export async function ensureAuthTables(db: Kysely<unknown>, env: AuthEnv): Promise<void> {
  const auth = createAuth(db, env);
  const plan = await getMigrations(auth.options);
  await plan.runMigrations();
}
