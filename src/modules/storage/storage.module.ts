import { Module } from '@nestjs/common';
import { MemoryTarballStore } from './memory-store';
import { createS3Client, readStorageEnv, S3_CLIENT, STORAGE_ENV, type StorageEnv } from './s3-env';
import { selectTarballStore, TARBALL_STORE, type TarballStore } from './tarball-store';
import { StorageService } from './storage.service';

/**
 * R-P2 (RG-2-1/2-2): tarball storage (docs/registry-design.md §6.2 layout
 * tarballs/<id>/<ver>.tar.gz). Driver selection (docs/deploy.md):
 *  - STORAGE_DRIVER=memory → in-process store (dev only, lost on restart)
 *  - S3_* env present      → S3-compatible client (MinIO dev / R2 / OSS)
 *  - neither               → null; StorageService answers 503 storage_unavailable
 * so suites that only exercise DB-backed endpoints keep working without an
 * object store. S3_* variables are read from process.env directly (see
 * s3-env.ts for why they do not flow through appConfig).
 */
@Module({
  providers: [
    {
      provide: STORAGE_ENV,
      useFactory: (): StorageEnv | null => readStorageEnv(),
    },
    MemoryTarballStore,
    {
      provide: TARBALL_STORE,
      inject: [STORAGE_ENV, MemoryTarballStore],
      useFactory: (
        env: StorageEnv | null,
        memory: MemoryTarballStore,
      ): TarballStore | null => {
        const s3 = env ? { env, client: createS3Client(env) } : null;
        return selectTarballStore(process.env.STORAGE_DRIVER?.trim(), s3, memory);
      },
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
