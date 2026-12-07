import { Controller, Get, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** Payload shape of GET /-/v1/registry-info (docs/registry-design.md §7.1). */
export interface RegistryInfoResponse {
  schema: 1;
  name: string;
  capabilities: {
    search: boolean;
    distTags: boolean;
    deprecate: boolean;
    privatePackages: boolean;
  };
  authModes: ['bearer', 'anonymous'];
  limits: {
    maxTarballMb: number;
    maxFiles: number;
    maxDependencies: number;
  };
}

/**
 * GET /-/v1/registry-info — capability/limit probe.
 * The mod calls this once when a source is added and caches the result (§9.1).
 *
 * Capabilities are hard-wired to `false` in P0: search (R-P3), dist-tags API
 * and deprecate land in later phases; flip them when their endpoints ship so
 * older clients keep refusing half-implemented features instead of guessing.
 */
@Controller('-/v1')
export class RegistryInfoController {
  // Explicit @Inject: tsx/esbuild (`pnpm dev`) does not emit
  // emitDecoratorMetadata, so type-only constructor DI arrives undefined.
  constructor(@Inject(ConfigService) private readonly config: ConfigService) {}

  @Get('registry-info')
  registryInfo(): RegistryInfoResponse {
    // registryName / limits always have values (appConfig supplies defaults);
    // `?? fallback` only satisfies the ConfigService.get<T>() return type.
    return {
      schema: 1,
      name: this.config.get<string>('registryName') ?? 'NeoMacros Registry',
      capabilities: {
        search: false, // P0: no /-/v1/search yet — opens with R-P3
        distTags: false, // P0: dist-tags endpoints not implemented — opens with R-P3
        deprecate: false, // P0: deprecate endpoint not implemented — opens with R-P3
        privatePackages: this.config.get<boolean>('allowPrivatePackages') === true,
      },
      authModes: ['bearer', 'anonymous'],
      limits: {
        maxTarballMb: this.config.get<number>('maxTarballMb') ?? 10,
        maxFiles: this.config.get<number>('maxFiles') ?? 200,
        maxDependencies: this.config.get<number>('maxDependencies') ?? 32,
      },
    };
  }
}
