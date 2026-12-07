/**
 * App-wide env contract (docs/registry-design.md §12 / .env.example).
 * Loaded once via ConfigModule.forRoot({ load: [appConfig] }); access via ConfigService.
 */
export interface AppEnv {
  port: number;
  databaseUrl: string;
  betterAuthSecret: string;
  betterAuthUrl: string;
  registryName: string;
  allowPrivatePackages: boolean;
  corsOrigins: string[];
  maxTarballMb: number;
  maxFiles: number;
  maxDependencies: number;
  adminBootstrapEmail: string | null;
  githubClientId: string | null;
  githubClientSecret: string | null;
}

function intFrom(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function str(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function appConfig(): Record<string, unknown> {
  const required = (name: string, value: string | undefined): string => {
    if (!value || !value.trim()) throw new Error(`Missing required env ${name}`);
    return value.trim();
  };

  const port = intFrom(process.env.PORT, 3000);

  return {
    port,
    databaseUrl: required('DATABASE_URL', process.env.DATABASE_URL),
    betterAuthSecret: required('BETTER_AUTH_SECRET', process.env.BETTER_AUTH_SECRET),
    betterAuthUrl: process.env.BETTER_AUTH_URL?.trim() ?? `http://127.0.0.1:${port}`,
    registryName: process.env.REGISTRY_NAME?.trim() ?? 'NeoMacros Registry',
    allowPrivatePackages: (process.env.ALLOW_PRIVATE_PACKAGES ?? 'false').trim() === 'true',
    corsOrigins: (process.env.CORS_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
    maxTarballMb: intFrom(process.env.MAX_TARBALL_MB, 10),
    maxFiles: intFrom(process.env.MAX_FILES, 200),
    maxDependencies: intFrom(process.env.MAX_DEPENDENCIES, 32),
    adminBootstrapEmail: str(process.env.ADMIN_BOOTSTRAP_EMAIL),
    githubClientId: str(process.env.GITHUB_CLIENT_ID),
    githubClientSecret: str(process.env.GITHUB_CLIENT_SECRET),
  };
}

export default appConfig;
