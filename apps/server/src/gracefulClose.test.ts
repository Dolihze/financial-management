import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from './app';
import { DEV_JWT_SECRET } from './config';
import { createTestDb, type TestDb } from './testing/pg';

/**
 * 真实服务器上验证 app.close() 的优雅关闭语义（POSIX 信号在 Windows 上无法可靠发送，所以直接测 close 本身；
 * 信号 → close 的串联由 lifecycle.test.ts 守着）：
 *   - 在途请求会被等完成，不会被截断；
 *   - 空闲的 keep-alive 连接不会拖慢关闭（forceCloseConnections: 'idle'）；
 *   - 关闭后不再接收新连接。
 */
let t: TestDb;
let built: BuiltApp;
afterEach(async () => {
  await t?.dispose();
});

async function start(): Promise<string> {
  t = await createTestDb();
  built = await buildApp(
    { host: '127.0.0.1', port: 0, databaseUrl: t.url, jwtSecret: DEV_JWT_SECRET, secureCookie: false, trustProxy: false, corsOrigins: [] },
    { db: t.db }
  );
  // 一个故意慢的公开路由，模拟「处理中的请求」
  built.app.get('/__slow', { config: { access: 'public' } }, async () => {
    await new Promise((r) => setTimeout(r, 600));
    return { done: true };
  });
  await built.app.listen({ host: '127.0.0.1', port: 0 });
  return `http://127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
}

describe('优雅关闭（真实服务器）', () => {
  it('关闭时在途请求被等完成，不会被截断', async () => {
    const base = await start();
    const inflight = fetch(`${base}/__slow`).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 100)); // 确保请求已经到达服务器
    const t0 = Date.now();
    await built.app.close();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300); // close 确实等了慢请求
    expect(await inflight).toEqual({ done: true }); // 慢请求拿到了完整响应
  });

  it('空闲的 keep-alive 连接不拖慢关闭（立即断开）', async () => {
    const base = await start();
    // 先发一个请求并保持连接空闲（fetch 默认复用 keep-alive 连接）
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
    const t0 = Date.now();
    await built.app.close();
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('关闭后不再接收新连接', async () => {
    const base = await start();
    await built.app.close();
    await expect(fetch(`${base}/api/health`)).rejects.toThrow();
  });
});