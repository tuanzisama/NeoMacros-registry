import { MemoryTarballStore } from '../src/modules/storage/memory-store';
import { selectTarballStore } from '../src/modules/storage/tarball-store';

describe('tarball store driver selection', () => {
  const memory = new MemoryTarballStore();
  const s3 = {
    env: {
      endpoint: 'http://127.0.0.1:9000',
      region: 'us-east-1',
      bucket: 'b',
      accessKeyId: 'k',
      secretAccessKey: 's',
      forcePathStyle: true,
    },
    client: {} as never,
  };

  it('memory driver wins when explicitly selected', () => {
    const store = selectTarballStore('memory', s3, memory);
    expect(store).toEqual({ kind: 'memory', store: memory });
  });

  it('falls back to s3 when s3 env is present and no driver is set', () => {
    const store = selectTarballStore(undefined, s3, memory);
    expect(store).toEqual({ kind: 's3', client: s3.client, bucket: 'b' });
  });

  it('returns null when neither memory driver nor s3 env exists', () => {
    expect(selectTarballStore(undefined, null, memory)).toBeNull();
    expect(selectTarballStore('', null, memory)).toBeNull();
  });
});

describe('MemoryTarballStore', () => {
  it('round-trips a tarball and reports absence', async () => {
    const store = new MemoryTarballStore();
    await expect(store.get('tarballs/a.b/1.0.0.tar.gz')).resolves.toBeNull();

    const body = Buffer.from('tarball-bytes');
    await store.put('tarballs/a.b/1.0.0.tar.gz', body);
    const got = await store.get('tarballs/a.b/1.0.0.tar.gz');
    expect(got).not.toBeNull();
    expect(got?.contentLength).toBe(body.length);
    const chunks: Buffer[] = [];
    for await (const chunk of got!.stream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('tarball-bytes');

    await store.delete('tarballs/a.b/1.0.0.tar.gz');
    await expect(store.get('tarballs/a.b/1.0.0.tar.gz')).resolves.toBeNull();
    expect(store.size).toBe(0);
  });
});
