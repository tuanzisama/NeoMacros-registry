import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module';
import { StorageModule } from '../storage/storage.module';
import { BearerAuthService } from './bearer';
import { DistTagsController } from './dist-tags.controller';
import { DistTagsService } from './dist-tags.service';
import { DownloadCounter } from './download-counter';
import { PackagesController } from './packages.controller';
import { PackagesReadService } from './packages-read.service';
import { PublishService } from './publish.service';
import { REGISTRY_LIMITS, type RegistryLimits } from './registry-limits';

/**
 * R-P2 (RG-2-1…RG-2-4): publish pipeline (§7.3), packument/version/tarball
 * reads (§7.2/§7.5), dist-tags, immutability. See plan/reports/RG-P2.md.
 */
@Module({
  imports: [AuthModule, StorageModule],
  controllers: [PackagesController, DistTagsController],
  providers: [
    BearerAuthService,
    PublishService,
    PackagesReadService,
    DistTagsService,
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
})
export class PackagesModule {}
