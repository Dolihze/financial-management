import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { DEV_JWT_SECRET } from './config';
import { createTestDb, type TestDb } from './testing/pg';

/**
 * 部署在反向代理后面时必须开启 trustProxy（FM_TRUST_PROXY=1），req.ip 才是真实客户端；
 * 没有代理时必须关闭，否则任何客户端都能用 X-Forwarded-For 伪造来源 IP。
 */
let t: TestDb | null = null;
afterEach(async () => {
  await t?.dispose();
  t = null;
});

async function ipSeenBy(trustProxy: boolean): Promise<string> {
  t = await createTestDb();
  const { app } = await buildApp(
    { host: '127.0.0.1', port: 0, databaseUrl: t.url, jwtSecret: DEV_JWT_SECRET, secureCookie: false, trustProxy, corsOrigins: [] },
    { db: t.db }
  );
  try {
    app.get('/__ip', { config: { access: 'public' } }, async (req) => ({ ip: req.ip }));
    const res = await app.inject({ method: 'GET', url: '/__ip', remoteAddress: '10.0.0.9', headers: { 'x-forwarded-for': '203.0.113.7' } });
    return (res.json() as { ip: string }).ip;
  } finally {
    await app.close();
  }
}

describe('trustProxy', () => {
  it('关闭（默认）：忽略 X-Forwarded-For，req.ip 是直连地址，伪造头无效', async () => {
    expect(await ipSeenBy(false)).toBe('10.0.0.9');
  });

  it('开启：req.ip 取自 X-Forwarded-For（反向代理后面的真实客户端）', async () => {
    expect(await ipSeenBy(true)).toBe('203.0.113.7');
  });
});