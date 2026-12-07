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
  /** Editor origins (CORS_ORIGINS) — better-auth's own origin allowlist. */
  trustedOrigins: string[];
  githubClientId: string | null;
  githubClientSecret: string | null;
}

/**
 * username syntax = package_id author segment (design §4.1, mod
 * MacroManifest SLUG_PATTERN): lowercase slug, 1-64 chars.
 */
export const USERNAME_PATTERN = /^[a-z0-9_]{1,64}$/;

/** Data-plane key format per design §5.1: neom_ + 40 alphanumerics. */
export const API_KEY_PREFIX = 'neom_';
export const API_KEY_LENGTH = 40;

/**
 * GitHub OAuth callback path ACTUALLY registered by better-auth 1.7.29:
 * `{BETTER_AUTH_URL}{basePath}/callback/{providerId}` (default
 * `getOAuthCallbackPath` = `/callback/{id}`; the github provider does not set
 * `callbackPath`). Register exactly this URL as the GitHub OAuth App's
 * "Authorization callback URL". The editor side uses better-auth's redirect
 * flow — GET /api/auth/sign-in/social?provider=github&callbackURL=<editor
 * page> → 302 to GitHub → GitHub calls the path below → better-auth redirects
 * the browser back to callbackURL. See plan/reports/RG-P1.md (RG-1-1): the
 * once-assumed /api/auth/oauth/github/callback does not exist in 1.7.29.
 */
export const GITHUB_CALLBACK_PATH = '/api/auth/callback/github';

/**
 * Slugify a GitHub login (or any fallback string) into a namespace username:
 * lowercase, non [a-z0-9_] → "_", trimmed to 64, empty → "user" (design §4.1).
 */
export function slugifyGithubLogin(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64)
    .replace(/_+$/, '');
  return slug.length > 0 ? slug : 'user';
}

/** Pick the first free username: `base`, then `base_2`…`base_99`, then random. */
export async function pickFreeUsername(db: Kysely<unknown>, base: string): Promise<string> {
  const users = db as Kysely<{ user: { username: string | null } }>;
  const taken = new Set(
    (
      await users
        .selectFrom('user')
        .select('username')
        .where('username', 'is not', null)
        .execute()
    ).map((row) => row.username as string),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; n <= 99; n++) {
    const candidate = `${base}_${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * The better-auth instance for the registry account domain (design §4/§5):
 * Kysely adapter over the shared pool, email+password, username plugin
 * (identifier = namespace slug, immutable; the ONLY rename path is our
 * first-rename window endpoint, which writes the column directly), api-key
 * plugin for the Bearer data plane, and GitHub OAuth only when credentials
 * are configured.
 */
export function createAuth(db: Kysely<unknown>, env: AuthEnv) {
  return betterAuth({
    database: { db, type: 'postgres' },
    secret: env.betterAuthSecret,
    baseURL: env.betterAuthUrl,
    // Editor origins must be in better-auth's allowlist, not just CORS — the
    // browser client posts /api/auth/* with an Origin header and otherwise
    // fails sign-in/sign-up with INVALID_ORIGIN.
    trustedOrigins: env.trustedOrigins,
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
      // Plugin default rate limiting (10 verifyApiKey/day/key) would 401 every
      // Bearer call from the 11th — API-level limits (§8.1) are enforced by our
      // own throttlers instead, so per-key verify limiting is off.
      apiKey({
        defaultPrefix: API_KEY_PREFIX,
        defaultKeyLength: API_KEY_LENGTH,
        rateLimit: { enabled: false },
      }),
    ],
    socialProviders:
      env.githubClientId && env.githubClientSecret
        ? {
            github: {
              clientId: env.githubClientId,
              clientSecret: env.githubClientSecret,
              // First OAuth login auto-creates the account; the namespace
              // username comes from the GitHub handle slugified, with an
              // _2.._99 conflict suffix (design §4.1). Email sign-ups are
              // unaffected (they supply their own username in the body).
              mapProfileToUser: async (profile) => {
                const base = slugifyGithubLogin(
                  (profile as { login?: string }).login ??
                    profile.email?.split('@')[0] ??
                    'user',
                );
                const username = await pickFreeUsername(db, base);
                return { username, displayUsername: username };
              },
            },
          }
        : {},
  });
}

export type AppAuth = ReturnType<typeof createAuth>;
