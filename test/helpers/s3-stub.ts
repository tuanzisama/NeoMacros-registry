/**
 * RG-2-4 test infrastructure — a minimal in-process S3-compatible server for
 * the e2e suite's storage endpoint when no real S3 (compose MinIO) is
 * available in the environment. Speaks exactly the subset of the S3 REST API
 * that @aws-sdk/client-s3 (path-style) exercises in this repo:
 *
 *   PUT    /{bucket}/{key}   → 200 + ETag          (PutObject)
 *   GET    /{bucket}/{key}   → 200 + body | 404 NoSuchKey XML (GetObject)
 *   DELETE /{bucket}/{key}   → 204                 (DeleteObject)
 *
 * SigV4 Authorization headers are accepted but not verified (the point is
 * the REGISTRY's storage flow, not AWS's signature suite — the real MinIO
 * path is exercised whenever S3_ENDPOINT is provided). The SDK runs
 * unmodified; only the wire endpoint swaps.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface S3Stub {
  url: string;
  /** Stored object bytes (for assertions). */
  objects: Map<string, Buffer>;
  stop(): Promise<void>;
}

export function startS3Stub(bucket: string): Promise<S3Stub> {
  const objects = new Map<string, Buffer>();

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://stub');
      const parts = url.pathname.slice(1).split('/');
      const reqBucket = parts.shift() ?? '';
      const key = decodeURIComponent(parts.join('/'));

      if (reqBucket !== bucket || key.length === 0) {
        res.writeHead(404, { 'content-type': 'application/xml' });
        res.end('<?xml version="1.0"?><Error><Code>NoSuchBucket</Code></Error>');
        return;
      }

      if (req.method === 'PUT') {
        const body = Buffer.concat(chunks);
        objects.set(key, body);
        res.writeHead(200, { etag: `"${randomEtag()}"`, 'x-amz-request-id': stubRequestId() });
        res.end();
        return;
      }

      if (req.method === 'GET') {
        const body = objects.get(key);
        if (body === undefined) {
          res.writeHead(404, { 'content-type': 'application/xml', 'x-amz-request-id': stubRequestId() });
          res.end('<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>');
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(body.length),
          etag: `"${randomEtag()}"`,
          'x-amz-request-id': stubRequestId(),
        });
        res.end(body);
        return;
      }

      if (req.method === 'DELETE') {
        objects.delete(key);
        res.writeHead(204, { 'x-amz-request-id': stubRequestId() });
        res.end();
        return;
      }

      res.writeHead(400);
      res.end();
    });
    req.on('error', () => {
      res.destroy();
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        objects,
        stop: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function randomEtag(): string {
  return Array.from({ length: 16 }, () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, '0'),
  ).join('');
}

function stubRequestId(): string {
  return Math.random().toString(16).slice(2, 18).padEnd(16, '0');
}
