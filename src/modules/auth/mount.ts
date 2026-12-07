import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Handler, NextFunction, Request, Response } from 'express';
import { toNodeHandler } from 'better-auth/node';
import type { AppAuth } from './auth';

/** Fixed-window limiter settings. */
export interface RateLimitOptions {
  /** Window length in milliseconds. */
  windowMs: number;
  /** Max requests per window per IP. */
  max: number;
}

/** Design §8.1: sign-up 5/hour/IP (better-auth path lives outside Nest). */
export const SIGN_UP_RATE_LIMIT: RateLimitOptions = { windowMs: 3_600_000, max: 5 };

interface WindowCounter {
  count: number;
  windowStart: number;
}

/**
 * Tiny fixed-window in-memory limiter (no extra dependency). Keyed by client
 * IP; one closure per mountBetterAuth call, so tests can mount isolated
 * instances. Single-replica semantics — a multi-replica deployment should
 * swap the store for a shared one (R-P6 deployment concern, see RG-P1.md).
 */
export function createFixedWindowRateLimiter(options: RateLimitOptions): Handler {
  const hits = new Map<string, WindowCounter>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const entry = hits.get(ip);
    if (!entry || now - entry.windowStart >= options.windowMs) {
      hits.set(ip, { count: 1, windowStart: now });
      return next();
    }
    entry.count += 1;
    if (entry.count > options.max) {
      res.status(429).json({
        error: { code: 'rate_limited', message: 'Too many requests, retry later' },
      });
      return;
    }
    next();
  };
}

/**
 * Mount better-auth's node handler at /api/auth (design §7: better-auth owns
 * /api/auth/*). Call it after createNestApplication()/NestFactory.create and
 * BEFORE listen()/init(): Nest 12 registers app.use() middleware immediately
 * while init() adds the JSON parser and the router afterwards, so the handler
 * keeps first access to the raw request stream. better-call's node adapter
 * also re-serializes an already-parsed req.body if the stream was consumed
 * (see plan/reports/RG-P0-auth.md for the raw-body decision).
 *
 * Nest decorators (@nestjs/throttler) cannot see requests served by the raw
 * express handler, so the sign-up limiter (§8.1: 5/hour/IP) is applied here
 * at the express layer; the login limiter is a Nest-side ThrottlerGuard.
 */
export function mountBetterAuth(
  app: NestExpressApplication,
  auth: AppAuth,
  options?: { signUpRateLimit?: RateLimitOptions | false },
): void {
  const signUpLimit = options?.signUpRateLimit ?? SIGN_UP_RATE_LIMIT;
  if (signUpLimit !== false) {
    const limiter = createFixedWindowRateLimiter(signUpLimit);
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method === 'POST' && req.path.startsWith('/api/auth/sign-up/email')) {
        return limiter(req, res, next);
      }
      return next();
    });
  }
  app.use('/api/auth', toNodeHandler(auth));
}
