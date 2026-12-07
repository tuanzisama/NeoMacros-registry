import type { Logger } from '@nestjs/common';
import type { Kysely } from 'kysely';

/** Result of an admin bootstrap attempt (RG-1-4). */
export type BootstrapResult = 'promoted' | 'already-admin' | 'missing';

/**
 * RG-1-4: promote ADMIN_BOOTSTRAP_EMAIL to role=admin. The account must
 * already exist (the operator registers first); we never create accounts.
 * Idempotent — safe to run on every boot (onModuleInit).
 */
export async function bootstrapAdminUser(
  db: Kysely<unknown>,
  email: string,
  log?: Pick<Logger, 'log' | 'warn'>,
): Promise<BootstrapResult> {
  const users = db as Kysely<{
    user: { id: string; email: string; role: string | null };
  }>;
  const user = await users
    .selectFrom('user')
    .select(['id', 'role'])
    .where('email', '=', email.toLowerCase())
    .executeTakeFirst();
  if (!user) {
    log?.warn(
      `ADMIN_BOOTSTRAP_EMAIL ${email} does not match any registered user yet; ` +
        'register the account, then restart (or re-run bootstrap) to promote it.',
    );
    return 'missing';
  }
  if (user.role === 'admin') return 'already-admin';
  await users.updateTable('user').set({ role: 'admin' }).where('id', '=', user.id).execute();
  log?.log(`Admin bootstrap: promoted ${email} to role=admin (RG-1-4)`);
  return 'promoted';
}
