import { CanActivate, ExecutionContext, HttpException, Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import type { Kysely } from 'kysely';
import { DB } from '../../db';
import { AUTH, type AppAuth } from './auth';

interface AuthUserRow {
  id: string;
  role: string | null;
  banned: boolean | null;
}

/**
 * RG-1-4: Bearer → api-key → role=admin guard for the /admin/* surface
 * (R-P3 admin module). Usage:
 *
 *   import { AuthModule, RequireAdminGuard } from '../auth';
 *   @Module({ imports: [AuthModule], controllers: [AdminController] }) // AuthModule exports AUTH
 *   @Controller('/admin')
 *   class AdminController {
 *     @UseGuards(RequireAdminGuard)
 *     @Get('users')
 *     list() { ... }
 *   }
 *
 * DI note (P0 规约): the guard resolves AUTH via explicit @Inject (tsx emits
 * no design:paramtypes metadata), so AuthModule must be imported by the
 * consuming module — DB is global (DbModule) and needs no import.
 *
 * Contract bodies (§7): 401 unauthorized (missing/unknown key) · 403 banned
 * (key owner is banned, §4.1) · 403 forbidden (valid key, role !== admin).
 */
@Injectable()
export class RequireAdminGuard implements CanActivate {
  constructor(
    @Inject(AUTH) private readonly auth: AppAuth,
    @Inject(DB) private readonly db: Kysely<unknown>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    if (!token) throw this.fail(401, 'unauthorized', 'Missing or invalid bearer token');

    const result = await this.auth.api.verifyApiKey({ body: { key: token } });
    if (!result.valid || !result.key) {
      throw this.fail(401, 'unauthorized', 'Missing or invalid bearer token');
    }

    const db = this.db as Kysely<{ user: AuthUserRow }>;
    const user = await db
      .selectFrom('user')
      .select(['id', 'role', 'banned'])
      .where('id', '=', result.key.referenceId)
      .executeTakeFirst();
    if (!user) throw this.fail(401, 'unauthorized', 'Missing or invalid bearer token');
    if (user.banned) throw this.fail(403, 'banned', 'This account has been banned');
    if (user.role !== 'admin') {
      throw this.fail(403, 'forbidden', 'Admin role required');
    }
    return true;
  }

  private fail(status: number, code: string, message: string): HttpException {
    return new HttpException({ error: { code, message } }, status);
  }
}
