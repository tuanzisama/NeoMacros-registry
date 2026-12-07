import { betterAuth } from 'better-auth';
import { username } from 'better-auth/plugins';
import { apiKey } from '@better-auth/api-key';
import type { Kysely } from 'kysely';

/** Injection token for the better-auth instance (BetterAuthInstance). */
export const AUTH = Symbol('AUTH');

/** Env slice needed to build the auth instance (resolved via ConfigService). */
export interface AuthEnv {
  betterAuthSecret: string;
  betterAuthUrl: string;
  githubClientId: string | null;
  githubClientSecret: string | null;
}

/**
 * username syntax = package_id author segment (design §4.1, mod
 * MacroManifest SLUG_PATTERN): lowercase slug, 1-64 chars.
 */
export const USERNAME_PATTERN = /^[a-z0-9_]{1,64}$/;

/** Data-plane key format per design §5.1: neom_<40 chars>. */
export const API_KEY_PREFIX = 'neom_';
export const API_KEY_LENGTH = 40;

/**
 * The better-auth instance for the registry account domain (design §4/§5):
 * Kysely adapter over the shared pool, email+password, username plugin
 * (identifier = namespace slug, immutable), api-key plugin for the Bearer
 * data plane, and GitHub OAuth only when credentials are configured.
 */
export function createAuth(db: Kysely<unknown>, env: AuthEnv) {
  return betterAuth({
    database: { db, type: 'postgres' },
    secret: env.betterAuthSecret,
    baseURL: env.betterAuthUrl,
    emailAndPassword: { enabled: true },
    user: {
      additionalFields: {
        displayName: { type: 'string', required: false },
        role: { type: 'string', defaultValue: 'user', input: false },
        banned: { type: 'boolean', defaultValue: false, input: false },
      },
    },
    plugins: [
      username({
        minUsernameLength: 1,
        maxUsernameLength: 64,
        usernameValidator: (value) => USERNAME_PATTERN.test(value),
        immutableUsername: true,
      }),
      // Sole data-plane credential (§5.1): keys are `neom_` + 40 alphanumerics
      // (plugin charset is a-zA-Z0-9, so not literally hex — see RG-P0 report).
      apiKey({ defaultPrefix: API_KEY_PREFIX, defaultKeyLength: API_KEY_LENGTH }),
    ],
    socialProviders:
      env.githubClientId && env.githubClientSecret
        ? { github: { clientId: env.githubClientId, clientSecret: env.githubClientSecret } }
        : {},
  });
}

export type AppAuth = ReturnType<typeof createAuth>;
