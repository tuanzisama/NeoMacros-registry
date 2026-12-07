/**
 * Bearer api-key authentication for the packages/dist-tags endpoints
 * (§7.3 step 1: "Bearer token → 用户"; §7.1 private-package gates).
 *
 * Consumes the better-auth instance exported from src/modules/auth/auth.ts
 * (P0 artifact — NOT modified here): `auth.api.verifyApiKey({ key })`
 * resolves the `neom_…` data-plane key; its owner lives in
 * `key.referenceId` in @better-auth/api-key 1.7.29 (see RG-P0-auth report).
 * The user row is then loaded from the better-auth `user` table so callers
 * get username (namespace identity, §4.1) and the banned flag.
 */
import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { apiError } from '../../common/api-error';
import { DB } from '../../db';
import { AUTH, type AppAuth } from '../auth/auth';
import type { AuthUserRow, RegistryDb } from './db-views';
import { asRegistryDb } from './db-views';

export interface AuthedUser {
  id: string;
  username: string;
  displayName: string | null;
  role: string;
  banned: boolean;
}

export function bearerToken(authorization: string | undefined): string | null {
  const header = authorization;
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}

@Injectable()
export class BearerAuthService {
  constructor(
    @Inject(AUTH) private readonly auth: AppAuth,
    @Inject(DB) private readonly db: Kysely<unknown>,
  ) {}

  /**
   * Resolves a Bearer api-key to its user. Throws 401 unauthorized when the
   * header is missing, the key is invalid/revoked, or the owner row vanished.
   * The banned flag is returned for the caller to map (publish → 403 banned,
   * reads → 401, mirroring /-/whoami).
   */
  async requireUser(authorization: string | undefined): Promise<AuthedUser> {
    const token = bearerToken(authorization);
    if (token === null) throw apiError.unauthorized();

    const result = await this.auth.api.verifyApiKey({ body: { key: token } });
    // Discriminated union: key is null on every failure (RG-P0 spike).
    if (!result.valid || !result.key) throw apiError.unauthorized();
    const userId = result.key.referenceId;

    const db: RegistryDb = asRegistryDb(this.db);
    const user: AuthUserRow | undefined = await db
      .selectFrom('user')
      .selectAll()
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!user || user.username === null) throw apiError.unauthorized();

    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role ?? 'user',
      banned: user.banned ?? false,
    };
  }

  /** Read-path authentication: anonymous (no header) → null; bad key → 401. */
  async optionalUser(authorization: string | undefined): Promise<AuthedUser | null> {
    if (bearerToken(authorization) === null) return null;
    const user = await this.requireUser(authorization);
    // A banned user's still-valid key behaves like an invalid one on reads.
    if (user.banned) throw apiError.unauthorized();
    return user;
  }
}
