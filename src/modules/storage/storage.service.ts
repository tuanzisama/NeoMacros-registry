/**
 * StorageService — tarball persistence in the S3-compatible bucket (§6.2):
 * layout `tarballs/<package_id>/<version>.tar.gz`, Content-Type
 * application/gzip. Publish PUTs before the DB transaction (§7.3 step 9)
 * and compensates with deleteTarball when the transaction fails; reads are
 * server-proxied streams (B-R4; `?redirect=1` presigned variant reserved).
 */
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Injectable, Inject, Logger } from '@nestjs/common';
import type { Readable } from 'node:stream';
import { apiError } from '../../common/api-error';
import { tarballKey } from '../../common/manifest-constants';
import { S3_CLIENT, STORAGE_ENV, type StorageEnv } from './s3-env';

export interface TarballObject {
  stream: Readable;
  contentLength: number | undefined;
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);

  constructor(
    @Inject(S3_CLIENT) private readonly client: S3Client | null,
    @Inject(STORAGE_ENV) private readonly env: StorageEnv | null,
  ) {}

  private requireClient(): { client: S3Client; bucket: string } {
    if (this.client === null || this.env === null) {
      throw apiError.storageUnavailable();
    }
    return { client: this.client, bucket: this.env.bucket };
  }

  get configured(): boolean {
    return this.client !== null && this.env !== null;
  }

  /** PUT tarballs/<id>/<ver>.tar.gz (§6.2). */
  async putTarball(packageId: string, version: string, body: Buffer): Promise<void> {
    const { client, bucket } = this.requireClient();
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: tarballKey(packageId, version),
        Body: body,
        ContentType: 'application/gzip',
      }),
    );
  }

  /** Streaming GET for server-proxied download (§6.2). Null when the key is absent. */
  async getTarball(packageId: string, version: string): Promise<TarballObject | null> {
    const { client, bucket } = this.requireClient();
    try {
      const res = await client.send(
        new GetObjectCommand({ Bucket: bucket, Key: tarballKey(packageId, version) }),
      );
      if (!res.Body) return null;
      return {
        stream: res.Body as Readable,
        contentLength: res.ContentLength,
      };
    } catch (error) {
      const e = error as Error & { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === 'NoSuchKey' || e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) {
        return null;
      }
      throw error;
    }
  }

  /** Best-effort DELETE — used as compensation when the publish transaction fails. */
  async deleteTarball(packageId: string, version: string): Promise<void> {
    if (this.client === null || this.env === null) return;
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.env.bucket,
          Key: tarballKey(packageId, version),
        }),
      );
    } catch (error) {
      this.logger.warn(`deleteTarball failed for ${packageId}@${version}: ${(error as Error).message}`);
    }
  }
}
