import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from './utils';
import type { BlobStore } from './services/blobStore';
import { buildTestApp, type TestApp } from './testing/app';
import { sql } from './testing/sql';

/** 内存存储，可注入故障，用来验证「对象存储与数据库两阶段写」的一致性处理 */
class MemoryBlobStore implements BlobStore {
  objects = new Map<string, Buffer>();
  failDelete = false;
  async put(key: string, data: Buffer): Promise<void> {
    this.objects.set(key, data);
  }
  async get(key: string): Promise<{ stream: Readable; size: number }> {
    const o = this.objects.get(key);
    if (!o) throw new AppError('文件已丢失（存储里找不到该文件）', 404, 'FILE_MISSING');
    return { stream: Readable.from([o]), size: o.length };
  }
  async delete(key: string): Promise<void> {
    if (this.failDelete) throw new Error('OSS 暂时不可用');
    this.objects.delete(key);
  }
}

let ctx: TestApp;
let store: MemoryBlobStore;

beforeEach(async () => {
  store = new MemoryBlobStore();
  ctx = await buildTestApp({ blobStore: store });
});
afterEach(async () => {
  await ctx.dispose();
  vi.restoreAllMocks();
});

const post = (url: string, payload: unknown) => ctx.app.inject({ method: 'POST', url, payload: payload as object });

function multipart(file: Buffer, filename: string, mime: string) {
  const boundary = '----fmstore';
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`);
  return {
    payload: Buffer.concat([head, file, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }
  };
}

let seq = 0;
async function makeTx(): Promise<string> {
  const acc = (await post('/api/accounts', { name: `账户${++seq}`, type: 'bank', bankName: '行', accountNo: '1', openingBalance: 0, openedOn: '2000-01-01' })).json() as { id: string };
  const tx = await post('/api/transactions', { occurredOn: '2026-05-01', type: 'expense', amount: 1000, accountId: acc.id });
  return (tx.json() as { id: string }).id;
}
const upload = (txId: string, data: Buffer, name = 'a.txt', mime = 'text/plain') =>
  ctx.app.inject({ method: 'POST', url: `/api/transactions/${txId}/attachments`, ...multipart(data, name, mime) });

describe('附件走 BlobStore', () => {
  it('上传写入存储（键 = stored_name），下载从存储读出并带安全响应头', async () => {
    const id = await makeTx();
    const res = await upload(id, Buffer.from('hello'), '发票.png', 'image/png');
    expect(res.statusCode).toBe(201);
    const att = res.json() as { id: string };
    const row = (await sql(ctx.db, 'SELECT stored_name FROM tx_attachment WHERE id = ?').get(att.id)) as { stored_name: string };
    expect(store.objects.get(row.stored_name)?.toString()).toBe('hello');

    const dl = await ctx.app.inject({ url: `/api/attachments/${att.id}/file` });
    expect(dl.statusCode).toBe(200);
    expect(dl.body).toBe('hello');
    expect(dl.headers['x-content-type-options']).toBe('nosniff');
  });

  it('元数据写入失败时回收已上传的对象，不留孤儿文件', async () => {
    const id = await makeTx();
    // 让事务内的审计写入失败：把 audit_log 表改名模拟数据库故障
    await sql(ctx.db, 'ALTER TABLE audit_log RENAME TO audit_log_x').run();
    try {
      const res = await upload(id, Buffer.from('boom'));
      expect(res.statusCode).toBe(500);
    } finally {
      await sql(ctx.db, 'ALTER TABLE audit_log_x RENAME TO audit_log').run();
    }
    expect(store.objects.size).toBe(0);
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx_attachment').get()).toEqual({ n: 0 });
  });

  it('存储里的对象丢失时下载返回 404 FILE_MISSING', async () => {
    const id = await makeTx();
    const att = (await upload(id, Buffer.from('x'))).json() as { id: string };
    store.objects.clear();
    const res = await ctx.app.inject({ url: `/api/attachments/${att.id}/file` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'FILE_MISSING' });
  });

  it('删除流水后对象被清理；清理失败不影响删除结果（只记日志）', async () => {
    const a = await makeTx();
    const b = await makeTx();
    await upload(a, Buffer.from('aaa'));
    await upload(b, Buffer.from('bbb'));
    expect(store.objects.size).toBe(2);

    expect((await ctx.app.inject({ method: 'DELETE', url: `/api/transactions/${a}` })).statusCode).toBe(200);
    expect(store.objects.size).toBe(1);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    store.failDelete = true;
    expect((await ctx.app.inject({ method: 'DELETE', url: `/api/transactions/${b}` })).statusCode).toBe(200);
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx WHERE id = ?').get(b)).toEqual({ n: 0 });
    expect(errSpy).toHaveBeenCalled();
    expect(store.objects.size).toBe(1); // 清理失败，对象残留但业务数据已正确删除
  });

  it('软删除附件不动存储里的对象', async () => {
    const id = await makeTx();
    const att = (await upload(id, Buffer.from('keep'))).json() as { id: string };
    expect((await post(`/api/attachments/${att.id}/remove`, {})).statusCode).toBe(200);
    expect(store.objects.size).toBe(1);
  });

  it('批次附件同样走存储：上传、下载', async () => {
    const batch = (await post('/api/batches', { batchNo: 1 })).json() as { id: string };
    const res = await ctx.app.inject({ method: 'POST', url: `/api/batches/${batch.id}/attachments`, ...multipart(Buffer.from('合同'), '合同.pdf', 'application/pdf') });
    expect(res.statusCode).toBe(201);
    expect(store.objects.size).toBe(1);
    const att = res.json() as { id: string };
    const dl = await ctx.app.inject({ url: `/api/batch-attachments/${att.id}/file` });
    expect(dl.statusCode).toBe(200);
    expect(dl.body).toBe('合同');
  });
});
