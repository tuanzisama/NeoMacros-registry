import { Controller, Get, HttpException, HttpStatus, Inject, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { Kysely } from 'kysely';
import { DB } from '../../db';
import { AUTH, type AppAuth } from './auth';

/** Shape of better-auth's `user` table (account domain, better-auth owned). */
interface AuthUserRow {
  id: string;
  username: string | null;
  displayName: string | null;
  role: string | null;
  banned: boolean | null;
}

/**
 * GET /-/whoami — Bearer API-key introspection (§5.3/§7.1): mod checks source
 * token validity and ownership. Only api-key plugin keys (`neom_…`) are
 * valid; session tokens and garbage both yield the §7 contract body
 * {"error":{"code":"unauthorized"}}.
 */
@Controller()
export class WhoamiController {
  constructor(
    @Inject(AUTH) private readonly auth: AppAuth,
    @Inject(DB) private readonly db: Kysely<unknown>,
  ) {}

  @Get('/-/whoami')
  async whoami(@Req() req: Request): Promise<{
    user: { username: string | null; displayName: string | null; role: string };
  }> {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    if (!token) throw this.unauthorized();

    const result = await this.auth.api.verifyApiKey({ body: { key: token } });
    // verifyApiKey is a discriminated union: key is null on every failure.
    if (!result.valid || !result.key) throw this.unauthorized();
    // Owner id lives in `referenceId` in 1.7.29 (userId/organizationId by
    // config; default is the user id — docs still say `userId`, see report).
    const userId = result.key.referenceId;

    const db = this.db as Kysely<{ user: AuthUserRow }>;
    const user = await db
      .selectFrom('user')
      .selectAll()
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!user || user.banned) throw this.unauthorized();

    return {
      user: {
        username: user.username,
        displayName: user.displayName,
        role: user.role ?? 'user',
      },
    };
  }

  private unauthorized(): HttpException {
    return new HttpException(
      { error: { code: 'unauthorized', message: 'Missing or invalid bearer token' } },
      HttpStatus.UNAUTHORIZED,
    );
  }
}
