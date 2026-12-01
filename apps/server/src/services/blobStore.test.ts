import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { S3Client } from '@aws-sdk/client-s3';
import { afterAll, describe, expect, it } from 'vitest';
import { LocalBlobStore, S3BlobStore, assertSafeKey, type BlobStore } from './blobStore';

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks);
}

/** 内存版 S3 客户端：只实现 Put / Get / Delete，并记录实际使用的桶与键，用来验证前缀与错误映射 */
function fakeS3(): { client: S3Client; objects: Map<string, { body: Buffer; type: string }>; calls: Array<{ op: string; bucket: string; key: string }> } {
  const objects = new Map<string, { body: Buffer; type: string }>();
  const calls: Array<{ op: string; bucket: string; key: string }> = [];
  const client = {
    async send(cmd: { constructor: { name: string }; input: { Bucket: string; Key: string; Body?: Buffer; ContentType?: string } }) {
      const op = cmd.constructor.name;
      const { Bucket, Key } = cmd.input;
      calls.push({ op, bucket: Bucket, key: Key });
      if (op === 'PutObjectCommand') {
        objects.set(Key, { body: cmd.input.Body!, type: cmd.input.ContentType ?? '' });
        return {};
      }
      if (op === 'GetObjectCommand') {
        const o = objects.get(Key);
        if (!o) throw Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        return { Body: Readable.from([o.body]), ContentLength: o.body.length };
      }
      if (op === 'DeleteObjectCommand') {
        objects.delete(Key);
        return {};
      }
      throw new Error(`未实现的命令 ${op}`);
    }
  } as unknown as S3Client;
  return { client, objects, calls };
}

const dir = mkdtempSync(join(tmpdir(), 'fm-blob-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const stores: Array<[string, () => BlobStore]> = [
  ['LocalBlobStore', () => new LocalBlobStore(dir)],
  ['S3BlobStore', () => new S3BlobStore({ bucket: 'b', region: 'oss-cn-hangzhou', accessKeyId: 'k', secretAccessKey: 's', client: fakeS3().client })]
];

describe.each(stores)('%s 契约', (_name, make) => {
  it('put 之后 get 读到相同内容与大小', async () => {
    const s = make();
    const data = Buffer.from('发票内容 abc');
    await s.put('a1.png', data, 'image/png');
    const { stream, size } = await s.get('a1.png');
    expect(size).toBe(data.length);
    expect((await readAll(stream)).equals(data)).toBe(true);
  });

  it('读取不存在的对象 → 404 FILE_MISSING', async () => {
    await expect(make().get('nope.png')).rejects.toMatchObject({ statusCode: 404, code: 'FILE_MISSING' });
  });

  it('delete 后读不到；删除不存在的对象不报错（幂等）', async () => {
    const s = make();
    await s.put('d1.pdf', Buffer.from('x'), 'application/pdf');
    await s.delete('d1.pdf');
    await expect(s.get('d1.pdf')).rejects.toMatchObject({ code: 'FILE_MISSING' });
    await expect(s.delete('d1.pdf')).resolves.toBeUndefined();
    await expect(s.delete('never-existed.pdf')).resolves.toBeUndefined();
  });

  it('拒绝带路径成分的键', async () => {
    const s = make();
    for (const bad of ['../x', 'a/b', 'a\\b', '', '.hidden', '..', 'a..b']) {
      await expect(s.put(bad, Buffer.from('x'), 'text/plain')).rejects.toThrow('非法的存储键');
    }
  });
});

describe('S3BlobStore 细节', () => {
  it('对象键带前缀（自动补 /），并写入 ContentType', async () => {
    const f = fakeS3();
    const s = new S3BlobStore({ bucket: 'bkt', region: 'r', accessKeyId: 'k', secretAccessKey: 's', prefix: '/fm-prod', client: f.client });
    await s.put('x1.png', Buffer.from('1'), 'image/png');
    expect([...f.objects.keys()]).toEqual(['fm-prod/x1.png']);
    expect(f.objects.get('fm-prod/x1.png')!.type).toBe('image/png');
    await s.get('x1.png');
    await s.delete('x1.png');
    expect(f.calls.map((c) => [c.op, c.bucket, c.key])).toEqual([
      ['PutObjectCommand', 'bkt', 'fm-prod/x1.png'],
      ['GetObjectCommand', 'bkt', 'fm-prod/x1.png'],
      ['DeleteObjectCommand', 'bkt', 'fm-prod/x1.png']
    ]);
  });

  it('非「不存在」类错误原样抛出，不会被吞成 FILE_MISSING', async () => {
    const client = {
      send: async () => {
        throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
      }
    } as unknown as S3Client;
    const s = new S3BlobStore({ bucket: 'b', region: 'r', accessKeyId: 'k', secretAccessKey: 's', client });
    await expect(s.get('a.png')).rejects.toMatchObject({ name: 'AccessDenied' });
    await expect(s.delete('a.png')).rejects.toMatchObject({ name: 'AccessDenied' });
    await expect(s.put('a.png', Buffer.from('x'), 'text/plain')).rejects.toMatchObject({ name: 'AccessDenied' });
  });

  it('真实 S3Client 可用 endpoint / 虚拟主机风格构造（不发请求）', () => {
    expect(
      () => new S3BlobStore({ bucket: 'b', region: 'oss-cn-hangzhou', endpoint: 'https://oss-cn-hangzhou.aliyuncs.com', accessKeyId: 'k', secretAccessKey: 's' })
    ).not.toThrow();
  });
});

describe('assertSafeKey', () => {
  it('接受 uuid + 扩展名', () => {
    expect(() => assertSafeKey('0b9d5c1e-1111-4222-8333-444455556666.pdf')).not.toThrow();
  });
});
