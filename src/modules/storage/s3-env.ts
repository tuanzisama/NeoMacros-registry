/**
 * S3 storage environment (docs/registry-design.md §12).
 *
 * NOTE: `src/config/configuration.ts` (appConfig) does not carry an S3 slice
 * in P0, and that file is outside R-P2's ownership — the storage module
 * therefore reads the S3_* variables from process.env directly (ConfigModule
 * loads .env into process.env, so both `.env` files and real environment
 * variables work). Missing S3_* does NOT crash the app: the client is
 * created lazily-null and StorageService answers 503 storage_unavailable,
 * so suites that only exercise DB-backed endpoints keep working without an
 * object store.
 */
import { S3Client } from '@aws-sdk/client-s3';

/** Injection token: parsed S3_* environment (null = storage not configured). */
export const STORAGE_ENV = Symbol('STORAGE_ENV');
/** Injection token: the S3Client (null = storage not configured). */
export const S3_CLIENT = Symbol('S3_CLIENT');

export interface StorageEnv {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Path-style addressing (required for MinIO/R2-style endpoints). */
  forcePathStyle: boolean;
}

/** Read + validate S3_* env; null when storage is not configured. */
export function readStorageEnv(): StorageEnv | null {
  const endpoint = process.env.S3_ENDPOINT?.trim() ?? '';
  const bucket = process.env.S3_BUCKET?.trim() ?? '';
  const accessKeyId = process.env.S3_ACCESS_KEY_ID?.trim() ?? '';
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY?.trim() ?? '';
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    region: process.env.S3_REGION?.trim() || 'us-east-1',
    forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? 'true').trim() !== 'false',
  };
}

/**
 * S3-compatible client (MinIO dev / R2 / OSS in production, B-R3). Checksum
 * knobs are pinned to WHEN_REQUIRED for broad S3-compatible-server
 * tolerance (MinIO dev instance).
 */
export function createS3Client(env: StorageEnv): S3Client {
  return new S3Client({
    endpoint: env.endpoint,
    region: env.region,
    credentials: { accessKeyId: env.accessKeyId, secretAccessKey: env.secretAccessKey },
    forcePathStyle: env.forcePathStyle,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}
