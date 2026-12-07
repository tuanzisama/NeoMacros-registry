import { Module } from '@nestjs/common';
import { createS3Client, readStorageEnv, S3_CLIENT, STORAGE_ENV, type StorageEnv } from './s3-env';
import { StorageService } from './storage.service';

/**
 * R-P2 (RG-2-1/2-2): S3-compatible tarball storage (docs/registry-design.md
 * §6.2 layout tarballs/<id>/<ver>.tar.gz). The client is created from S3_*
 * environment variables (see s3-env.ts for why it does not flow through
 * appConfig); when they are absent the module still loads and
 * StorageService answers 503 storage_unavailable on use.
 */
@Module({
  providers: [
    {
      provide: STORAGE_ENV,
      useFactory: (): StorageEnv | null => readStorageEnv(),
    },
    {
      provide: S3_CLIENT,
      inject: [STORAGE_ENV],
      useFactory: (env: StorageEnv | null) => (env ? createS3Client(env) : null),
    },
    StorageService,
  ],
  exports: [S3_CLIENT, StorageService],
})
export class StorageModule {}
