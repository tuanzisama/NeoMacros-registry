import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from '../auth/auth.module';
import { StorageModule } from '../storage/storage.module';
import { BearerAuthService } from './bearer';
import { DistTagsController } from './dist-tags.controller';
import { DistTagsService } from './dist-tags.service';
import { DownloadCounter } from './download-counter';
import { GovernanceController } from './governance.controller';
import { GovernanceService } from './governance.service';
import { PackagesController } from './packages.controller';
import { PackagesReadService } from './packages-read.service';
import { PublishService } from './publish.service';
import { REGISTRY_LIMITS, type RegistryLimits } from './registry-limits';

/**
 * R-P2 (RG-2-1…RG-2-4): publish pipeline (§7.3), packument/version/tarball
 * reads (§7.2/§7.5), dist-tags, immutability. See plan/reports/RG-P2.md.
 * R-P3 (RG-3-2): governance — deprecate / unpublish / report (§8), see
 * plan/reports/RG-P3.md.
 *
 * The named 'report' throttler (5/day/IP, §8.1) is module-scoped: only the
 * report route uses ContractRateLimitGuard in this module's injector, so it
 * never shares a bucket with the auth (login) or search throttlers.
 */
@Module({
  imports: [
    AuthModule,
    StorageModule,
    ThrottlerModule.forRoot({
      throttlers: [{ name: 'report', ttl: 86_400_000, limit: 5 }],
    }),
  ],
  controllers: [PackagesController, DistTagsController, GovernanceController],
  providers: [
    BearerAuthService,
    PublishService,
    PackagesReadService,
    DistTagsService,
    GovernanceService,
    DownloadCounter,
    {
      provide: REGISTRY_LIMITS,
      inject: [ConfigService],
      useFactory: (cfg: ConfigService): RegistryLimits => ({
        maxTarballMb: cfg.get<number>('maxTarballMb') ?? 10,
        maxFiles: cfg.get<number>('maxFiles') ?? 200,
        maxDependencies: cfg.get<number>('maxDependencies') ?? 32,
        allowPrivatePackages: cfg.get<boolean>('allowPrivatePackages') === true,
      }),
    },
  ],
  exports: [BearerAuthService, PackagesReadService, GovernanceService],
})
export class PackagesModule {}
