import { Body, Controller, Get, HttpCode, HttpException, HttpStatus, Inject, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { Request } from 'express';
import { DB } from '../../db';
import { AUTH, USERNAME_PATTERN, type AppAuth } from './auth';
import { ContractRateLimitGuard } from './rate-limit.guard';

/** Shape of better-auth's `user` table (account domain, better-auth owned). */
interface AuthUserRow {
  id: string;
  username: string | null;
  displayUsername: string | null;
  displayName: string | null;
  role: string | null;
  banned: boolean | null;
}

/**
 * RG-1-1 endpoints:
 *  - GET /-/v1/username-available?username= → {available:boolean}
 *    (editor sign-up form real-time check; invalid format and taken names
 *    both report false).
 *  - POST /-/v1/me/username {username} → the ONE-TIME rename window (§4.1):
 *    allowed only while the caller owns zero packages (namespace identity is
 *    frozen once something is published under it). Writes the better-auth
 *    user row directly — the username plugin's immutableUsername blocks
 *    changes through better-auth's own user-update endpoint, by design.
 */
@Controller()
export class UsernameController {
  constructor(
    @Inject(AUTH) private readonly auth: AppAuth,
    @Inject(DB) private readonly db: Kysely<unknown>,
  ) {}

  @Get('/-/v1/username-available')
  async available(@Query('username') raw: string | undefined): Promise<{ available: boolean }> {
    const username = typeof raw === 'string' ? raw.trim() : '';
    if (!USERNAME_PATTERN.test(username)) return { available: false };
    const db = this.db as Kysely<{ user: { id: string; username: string | null } }>;
    const row = await db
      .selectFrom('user')
      .select('id')
      .where('username', '=', username)
      .executeTakeFirst();
    return { available: !row };
  }

  @Post('/-/v1/me/username')
  @HttpCode(HttpStatus.OK) // contract: 200, not Nest's default 201
  @UseGuards(ContractRateLimitGuard)
  async rename(@Req() req: Request, @Body() body: { username?: unknown }): Promise<{
    username: string;
  }> {
    const token = this.readBearer(req);
    if (!token) throw this.fail(401, 'unauthorized', 'Missing or invalid bearer token');

    const result = await this.auth.api.verifyApiKey({ body: { key: token } });
    if (!result.valid || !result.key) {
      throw this.fail(401, 'unauthorized', 'Missing or invalid bearer token');
    }
    const db = this.db as Kysely<{
      user: AuthUserRow;
      packages: { id: string; owner_user_id: string };
    }>;
    const user = await db
      .selectFrom('user')
      .selectAll()
      .where('id', '=', result.key.referenceId)
      .executeTakeFirst();
    if (!user) throw this.fail(401, 'unauthorized', 'Missing or invalid bearer token');
    if (user.banned) throw this.fail(403, 'banned', 'This account has been banned');

    const username = typeof body?.username === 'string' ? body.username.trim() : '';
    if (!USERNAME_PATTERN.test(username)) {
      throw this.fail(400, 'invalid_username', 'username must match ^[a-z0-9_]{1,64}$');
    }

    const taken = await db
      .selectFrom('user')
      .select('id')
      .where('username', '=', username)
      .where('id', '!=', user.id)
      .executeTakeFirst();
    if (taken) {
      throw this.fail(409, 'username_taken', 'That username is already in use');
    }

    // 首次改名窗口 (§4.1)：名下已有包 → 命名空间已冻结。
    const owned = await db
      .selectFrom('packages')
      .select('id')
      .where('owner_user_id', '=', user.id)
      .limit(1)
      .executeTakeFirst();
    if (owned) {
      throw this.fail(
        409,
        'rename_window_closed',
        'username can only be changed while no packages exist under the namespace',
      );
    }

    // username + displayUsername 一起改，保持 username 插件两列语义一致。
    await db
      .updateTable('user')
      .set({ username, displayUsername: username })
      .where('id', '=', user.id)
      .execute();
    return { username };
  }

  private readBearer(req: Request): string {
    const header = req.headers.authorization;
    return header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  }

  private fail(status: number, code: string, message: string): HttpException {
    return new HttpException({ error: { code, message } }, status);
  }
}
