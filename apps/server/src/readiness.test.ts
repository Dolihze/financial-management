import { afterEach, describe, expect, it } from 'vitest';
import { buildTestApp, type TestApp } from './testing/app';

let ctx: TestApp;
afterEach(async () => {
  await ctx.dispose();
});

const anon = (url: string) => ctx.injectAs(null, { url });

/** 把 db.get 换成「抛错」或「永远挂起」，模拟数据库故障 */
function breakDb(mode: 'throw' | 'hang'): () => void {
  const db = ctx.db as unknown as { get: (...a: unknown[]) => Promise<unknown> };
  const orig = db.get;
  db.get = mode === 'throw' ? () => Promise.reject(new Error('connection refused: postgres://u:SECRET@10.0.0.5/db')) : () => new Promise(() => undefined);
  return () => {
    db.get = orig;
  };
}

describe('存活 / 就绪探针', () => {
  it('数据库正常：/api/ready 200，匿名可访问', async () => {
    ctx = await buildTestApp();
    const res = await anon('/api/ready');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });
  });

  it('数据库抛错：/api/ready 503，响应不泄露连接串 / 错误细节；/api/health 仍是 200（存活≠就绪，不会因数据库抖动被重启）', async () => {
    ctx = await buildTestApp();
    const restore = breakDb('throw');
    try {
      const ready = await anon('/api/ready');
      expect(ready.statusCode).toBe(503);
      expect(ready.json()).toEqual({ ok: false, code: 'NOT_READY', message: '服务暂不可用' });
      expect(ready.body).not.toMatch(/SECRET|postgres:|10\.0\.0\.5|refused/);
      expect((await anon('/api/health')).statusCode).toBe(200);
    } finally {
      restore();
    }
    expect((await anon('/api/ready')).statusCode).toBe(200); // 恢复后立刻就绪
  });

  it('数据库挂起（连接池耗尽 / 锁等待）：快速失败返回 503，不会无限挂住探针', async () => {
    ctx = await buildTestApp();
    const restore = breakDb('hang');
    try {
      const t0 = Date.now();
      const res = await anon('/api/ready');
      expect(res.statusCode).toBe(503);
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally {
      restore();
    }
  });

  it('探针不需要登录，也不返回 Set-Cookie / 业务数据', async () => {
    ctx = await buildTestApp();
    const res = await anon('/api/ready');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(Object.keys(res.json()).sort()).toEqual(['ok', 'time']);
  });
});