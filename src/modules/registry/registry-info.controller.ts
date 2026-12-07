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
 * Capability history: `distTags` opened in R-P2 (RG-2-3); `search` and
 * `deprecate` opened in R-P3 (RG-3-1/RG-3-2). Flags stay hard-wired so older
 * clients keep refusing half-implemented features instead of guessing.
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
        search: true, // GET /-/v1/search + /users/:u/packages + me/packages (R-P3, RG-3-1)
        distTags: true, // GET/PUT /-/package/:id/dist-tags shipped in R-P2 (RG-2-3)
        deprecate: true, // POST /-/package/:id/deprecate + unpublish (R-P3, RG-3-2)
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
