/**
 * StorageService — tarball persistence (§6.2): layout
 * `tarballs/<package_id>/<version>.tar.gz`, Content-Type application/gzip.
 * Publish PUTs before the DB transaction (§7.3 step 9) and compensates with
 * deleteTarball when the transaction fails; reads are server-proxied streams
 * (B-R4; `?redirect=1` presigned variant reserved). Backed by the selected
 * TarballStore driver (S3-compatible or in-process memory — see
 * tarball-store.ts); null driver answers 503 storage_unavailable.
 */
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { Injectable, Inject, Logger } from '@nestjs/common';
import type { Readable } from 'node:stream';
import { apiError } from '../../common/api-error';
import { tarballKey } from '../../common/manifest-constants';
import { TARBALL_STORE, type TarballStore } from './tarball-store';

export interface TarballObject {
  stream: Readable;
  contentLength: number | undefined;
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);

  constructor(@Inject(TARBALL_STORE) private readonly store: TarballStore | null) {}

  private requireStore(): NonNullable<TarballStore> {
    if (this.store === null) {
      throw apiError.storageUnavailable();
    }
    return this.store;
  }

  get configured(): boolean {
    return this.store !== null;
  }

  /** PUT tarballs/<id>/<ver>.tar.gz (§6.2). */
  async putTarball(packageId: string, version: string, body: Buffer): Promise<void> {
    const store = this.requireStore();
    const key = tarballKey(packageId, version);
    if (store.kind === 'memory') {
      await store.store.put(key, body);
      return;
    }
    await store.client.send(
      new PutObjectCommand({
        Bucket: store.bucket,
        Key: key,
        Body: body,
        ContentType: 'application/gzip',
      }),
    );
  }

  /** Streaming GET for server-proxied download (§6.2). Null when the key is absent. */
  async getTarball(packageId: string, version: string): Promise<TarballObject | null> {
    const store = this.requireStore();
    const key = tarballKey(packageId, version);
    if (store.kind === 'memory') {
      return store.store.get(key);
    }
    try {
      const res = await store.client.send(
        new GetObjectCommand({ Bucket: store.bucket, Key: key }),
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
    if (this.store === null) return;
    const key = tarballKey(packageId, version);
    if (this.store.kind === 'memory') {
      await this.store.store.delete(key);
      return;
    }
    try {
      await this.store.client.send(
        new DeleteObjectCommand({
          Bucket: this.store.bucket,
          Key: key,
        }),
      );
    } catch (error) {
      this.logger.warn(`deleteTarball failed for ${packageId}@${version}: ${(error as Error).message}`);
    }
  }
}
