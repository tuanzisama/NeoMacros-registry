import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';

/** Injection token for the shared Kysely instance. */
export const DB = Symbol('DB');
/** Injection token for the shared pg Pool (health checks, graceful close). */
export const PG_POOL = Symbol('PG_POOL');

export type AnyDb = Kysely<unknown>;

export function createPool(connectionString: string): Pool {
  return new Pool({ connectionString, max: 10 });
}

export function createDb(pool: Pool): AnyDb {
  return new Kysely({ dialect: new PostgresDialect({ pool }) });
}

export async function pingDb(pool: Pool): Promise<boolean> {
  try {
    await pool.query('select 1');
    return true;
  } catch {
    return false;
  }
}
