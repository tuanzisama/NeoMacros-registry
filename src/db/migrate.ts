/**
 * Kysely migrator CLI (pnpm db:migrate).
 * Applies src/db/migrations/*.ts in filename order to DATABASE_URL.
 * Runs under tsx (dev) — the same file works from dist/*.js in production builds.
 */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator, type Migration, type MigrationResult } from 'kysely/migration';
import { Pool } from 'pg';

export class TsFileMigrationProvider {
  constructor(private readonly migrationFolder: string) {}

  async getMigrations(): Promise<Record<string, Migration>> {
    const files = (await readdir(this.migrationFolder))
      .filter((f) => /\.(ts|js)$/.test(f) && !f.endsWith('.d.ts'))
      .sort();
    const migrations: Record<string, Migration> = {};
    for (const file of files) {
      const url = pathToFileURL(path.join(this.migrationFolder, file)).href;
      const mod = (await import(url)) as Record<string, unknown> & { default?: unknown };
      const migration = (mod.up ? mod : mod.default) as Migration;
      migrations[file.replace(/\.(ts|js)$/, '')] = migration;
    }
    return migrations;
  }
}

const MIGRATION_FOLDER = path.join(__dirname, 'migrations');

/** Reusable for tests / boot-time migration checks. Idempotent. */
export async function migrateToLatest(db: Kysely<unknown>): Promise<MigrationResult[]> {
  const migrator = new Migrator({ db, provider: new TsFileMigrationProvider(MIGRATION_FOLDER) });
  const { error, results } = await migrator.migrateToLatest();
  if (error) throw error;
  return results ?? [];
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error('db:migrate: DATABASE_URL is not set (see .env.example)');
    process.exitCode = 1;
    return;
  }

  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl, max: 1 }) }),
  });

  try {
    const applied = await migrateToLatest(db);
    for (const result of applied) {
      console.log(`db:migrate: ${result.migrationName} (${result.direction}) -> ${result.status}`);
    }
  } catch (error) {
    console.error('db:migrate failed:', error);
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}

// Keep the CLI body out of test runs; tests import migrateToLatest instead.
if (process.env['JEST_WORKER_ID'] === undefined) {
  void main();
}
