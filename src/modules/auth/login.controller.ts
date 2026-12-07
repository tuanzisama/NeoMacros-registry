import { Body, Controller, HttpCode, HttpException, HttpStatus, Inject, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { APIError } from 'better-auth';
import { AUTH, type AppAuth } from './auth';
import { ContractRateLimitGuard } from './rate-limit.guard';

/** POST /-/v1/login request body (design §5.2). */
interface LoginBody {
  identifier?: unknown;
  password?: unknown;
}

/** What login consumes from signInEmail/signInUsername results. */
interface CredentialSession {
  token: string;
  user: {
    id: string;
    banned?: boolean | null;
    username?: string | null;
    displayName?: string | null;
  };
}

/**
 * POST /-/v1/login — credential exchange for non-browser clients (§5.2):
 * verifies email/username + password via auth.api.* (no HTTP self-call) and
 * returns a data-plane API key (`neom_…`). Contract bodies (§7):
 * 401 invalid_credentials · 403 banned (§4.1 封禁) · 429 rate_limited
 * (10 per 10 minutes per IP, §8.1).
 */
@Controller()
export class LoginController {
  constructor(@Inject(AUTH) private readonly auth: AppAuth) {}

  @Post('/-/v1/login')
  @HttpCode(HttpStatus.OK) // §5.2: 200, not Nest's default 201
  @UseGuards(ContractRateLimitGuard)
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  async login(@Body() body: LoginBody): Promise<{
    token: string;
    expiresAt: string | null;
    user: { username: string | null; displayName: string | null };
  }> {
    const identifier = typeof body?.identifier === 'string' ? body.identifier.trim() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!identifier || !password) throw this.invalidCredentials();

    let session: CredentialSession;
    try {
      // identifier accepts email or username; "@" picks the lookup path
      // (username plugin 1.7 has no combined-identifier endpoint).
      session = identifier.includes('@')
        ? await this.auth.api.signInEmail({ body: { email: identifier, password } })
        : await this.auth.api.signInUsername({ body: { username: identifier, password } });
    } catch (error) {
      if (error instanceof APIError) throw this.invalidCredentials();
      throw error;
    }

    // 封禁 (§4.1)：已知用户 banned=true → 明确 403 banned（区别于凭据错误）。
    if (session.user.banned) throw this.banned();

    const key = await this.auth.api.createApiKey({
      body: { userId: session.user.id, name: 'credential-exchange' },
    });
    return {
      token: key.key,
      expiresAt: key.expiresAt ? key.expiresAt.toISOString() : null,
      user: {
        username: session.user.username ?? null,
        displayName: session.user.displayName ?? null,
      },
    };
  }

  private invalidCredentials(): HttpException {
    return new HttpException(
      { error: { code: 'invalid_credentials', message: 'Invalid identifier or password' } },
      HttpStatus.UNAUTHORIZED,
    );
  }

  private banned(): HttpException {
    return new HttpException(
      { error: { code: 'banned', message: 'This account has been banned' } },
      HttpStatus.FORBIDDEN,
    );
  }
}
