import { Inject, Logger, Module, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import type { Kysely } from 'kysely';
import { DB } from '../../db';
import { AUTH, createAuth, type AuthEnv } from './auth';
import { bootstrapAdminUser } from './admin-bootstrap';
import { LoginController } from './login.controller';
import { UsernameController } from './username.controller';
import { WhoamiController } from './whoami.controller';

/**
 * RG-1 账号与鉴权 module (design §4/§5):
 *  - better-auth instance (Kysely adapter) + express mount (src/main.ts [AUTH-MOUNT])
 *  - POST /-/v1/login — credential exchange (10/10min/IP, banned → 403)
 *  - GET  /-/whoami   — Bearer api-key introspection (banned → 403)
 *  - GET  /-/v1/username-available — RG-1-1 namespace check
 *  - POST /-/v1/me/username       — one-time rename window (RG-1-1)
 *  - onModuleInit     — ADMIN_BOOTSTRAP_EMAIL promotion (RG-1-4)
 * Exports: AUTH (better-auth instance). RequireAdminGuard (RG-1-4) is used
 * via `@UseGuards(RequireAdminGuard)` in the consuming module — Nest
 * instantiates it from that module's injector, so just import AuthModule
 * (for the AUTH token); the guard needs no registration.
 * Throttler is NOT global — import ThrottlerModule yourself for additional
 * guarded routes (login route: 10/10min/IP via ContractRateLimitGuard).
 */
@Module({
  imports: [ThrottlerModule.forRoot({ throttlers: [{ name: 'default', ttl: 600_000, limit: 10 }] })],
  controllers: [LoginController, WhoamiController, UsernameController],
  providers: [
    {
      provide: AUTH,
      inject: [ConfigService, DB],
      useFactory: (cfg: ConfigService, db: Kysely<unknown>) => {
        const env: AuthEnv = {
          betterAuthSecret: cfg.getOrThrow<string>('betterAuthSecret'),
          betterAuthUrl: cfg.get<string>('betterAuthUrl') ?? 'http://127.0.0.1:3000',
          trustedOrigins: cfg.get<string[]>('corsOrigins') ?? [],
          githubClientId: cfg.get<string | null>('githubClientId') ?? null,
          githubClientSecret: cfg.get<string | null>('githubClientSecret') ?? null,
        };
        return createAuth(db, env);
      },
    },
  ],
  exports: [AUTH],
})
export class AuthModule implements OnModuleInit {
  private readonly logger = new Logger(AuthModule.name);

  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(DB) private readonly db: Kysely<unknown>,
  ) {}

  /** RG-1-4: promote ADMIN_BOOTSTRAP_EMAIL when that account exists. */
  async onModuleInit(): Promise<void> {
    const email = this.config.get<string | null>('adminBootstrapEmail');
    if (!email) return;
    await bootstrapAdminUser(this.db, email, this.logger);
  }
}
