import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Kysely } from 'kysely';
import { DB } from '../../db';
import { AUTH, createAuth, type AuthEnv } from './auth';
import { LoginController } from './login.controller';
import { WhoamiController } from './whoami.controller';

/**
 * RG-0-2 (better-auth spike) fills this module:
 *  - better-auth instance (Kysely adapter) + express mount (src/main.ts [AUTH-MOUNT])
 *  - POST /-/v1/login — credential exchange for non-browser clients
 *  - GET  /-/whoami   — Bearer api-key introspection
 * See plan/reports/RG-P0-auth.md.
 */
@Module({
  controllers: [LoginController, WhoamiController],
  providers: [
    {
      provide: AUTH,
      inject: [ConfigService, DB],
      useFactory: (cfg: ConfigService, db: Kysely<unknown>) => {
        const env: AuthEnv = {
          betterAuthSecret: cfg.getOrThrow<string>('betterAuthSecret'),
          betterAuthUrl: cfg.get<string>('betterAuthUrl') ?? 'http://127.0.0.1:3000',
          githubClientId: cfg.get<string | null>('githubClientId') ?? null,
          githubClientSecret: cfg.get<string | null>('githubClientSecret') ?? null,
        };
        return createAuth(db, env);
      },
    },
  ],
  exports: [AUTH],
})
export class AuthModule {}
