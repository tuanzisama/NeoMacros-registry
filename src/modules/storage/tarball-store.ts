/**
 * Tarball store driver selection (docs/deploy.md):
 *  - STORAGE_DRIVER=memory        → in-process store (dev only, data lost on restart)
 *  - otherwise, with S3_* set     → S3-compatible client (MinIO dev / R2 / OSS)
 *  - otherwise                    → null; StorageService answers 503 storage_unavailable
 */
import type { S3Client } from '@aws-sdk/client-s3';
import type { MemoryTarballStore } from './memory-store';
import type { StorageEnv } from './s3-env';

export const TARBALL_STORE = Symbol('TARBALL_STORE');

export type TarballStore =
  | { kind: 's3'; client: S3Client; bucket: string }
  | { kind: 'memory'; store: MemoryTarballStore };

export function selectTarballStore(
  driver: string | undefined,
  s3: { env: StorageEnv; client: S3Client } | null,
  memory: MemoryTarballStore,
): TarballStore | null {
  if (driver === 'memory') return { kind: 'memory', store: memory };
  if (s3) return { kind: 's3', client: s3.client, bucket: s3.env.bucket };
  return null;
}
