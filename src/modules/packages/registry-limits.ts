/**
 * Injection token for the publish/registry limits resolved from app config
 * (§8.1). Provided by PackagesModule via ConfigService.
 */
export interface RegistryLimits {
  /** Tarball cap in MiB (compressed AND decompressed, §8.1/B-R5). */
  maxTarballMb: number;
  /** Max regular-file entries per archive (§8.1). */
  maxFiles: number;
  /** Max combined dependencies + services (§8.1). */
  maxDependencies: number;
  /** Instance capability gate for private publishes (§1 #3/#9). */
  allowPrivatePackages: boolean;
}

export const REGISTRY_LIMITS = Symbol('REGISTRY_LIMITS');
