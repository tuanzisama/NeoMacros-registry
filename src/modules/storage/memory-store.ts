/**
 * In-process tarball store (STORAGE_DRIVER=memory) — dev convenience when no
 * S3-compatible endpoint is reachable (e.g. local Docker dev where MinIO
 * images cannot be pulled). Same interface as the S3 path; contents live for
 * the process lifetime only. Never use in production.
 */
import { Readable } from 'node:stream';

export interface StoredTarball {
  stream: Readable;
  contentLength: number;
}

export class MemoryTarballStore {
  private readonly objects = new Map<string, Buffer>();

  async put(key: string, body: Buffer): Promise<void> {
    this.objects.set(key, body);
  }

  async get(key: string): Promise<StoredTarball | null> {
    const buffer = this.objects.get(key);
    if (buffer === undefined) return null;
    return { stream: Readable.from(buffer), contentLength: buffer.length };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  get size(): number {
    return this.objects.size;
  }
}
