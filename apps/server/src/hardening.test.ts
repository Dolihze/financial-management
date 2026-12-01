import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { DEV_JWT_SECRET } from './config';
import { BODY_LIMIT_BYTES, genRequestId, LOG_REDACT_PATHS, SERVER_TIMEOUTS } from './hardening';
import { createTestDb, type TestDb } from './testing/pg';

let t: TestDb;
let base = '';
let close: () => Promise<void>;
let server: import('node:http').Server;
let token = '';

beforeAll(async () => {
  t = await createTestDb();
  const built = await buildApp(
    {
      host: '127.0.0.1', port: 0, databaseUrl: t.url, jwtSecret: DEV_JWT_SECRET, secureCookie: false, trustProxy: false, corsOrigins: [],
      bootstrapAdmin: { username: 'boss', password: 'Boss123456' }
    },
    { db: t.db }
  );
  await built.app.listen({ host: '127.0.0.1', port: 0 });
  server = built.app.server;
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  close = async () => {
    await built.app.close();
    await t.dispose();
  };
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'boss', password: 'Boss123456' })
  });
  token = ((await login.json()) as { accessToken: string }).accessToken;
});
afterAll(async () => {
  await close();
});

const auth = () => ({ authorization: `Bearer ${token}` });

describe('超时配置真正作用到 Node 服务器', () => {
  it('keepAlive / headers / request / connection 超时与设计值一致，且满足 Node 的约束与 Nginx 对齐', () => {
    expect(server.keepAliveTimeout).toBe(SERVER_TIMEOUTS.keepAliveTimeout);
    expect(server.headersTimeout).toBe(SERVER_TIMEOUTS.headersTimeout);
    expect(server.requestTimeout).toBe(SERVER_TIMEOUTS.requestTimeout);
    // headersTimeout 必须大于 keepAliveTimeout（Node 的要求）
    expect(SERVER_TIMEOUTS.headersTimeout).toBeGreaterThan(SERVER_TIMEOUTS.keepAliveTimeout);
    // 必须大于 Nginx 的 proxy_read_timeout（120s），否则后端会先于 Nginx 断开造成 502
    expect(SERVER_TIMEOUTS.requestTimeout).toBeGreaterThan(120_000);
    // 必须大于常见云负载均衡 60s 的空闲超时，避免复用已被后端关闭的连接
    expect(SERVER_TIMEOUTS.keepAliveTimeout).toBeGreaterThan(60_000);
  });
});

describe('响应头与请求 ID', () => {
  it('API 响应带 no-store / nosniff / no-referrer / X-Request-Id', async () => {
    const res = await fetch(`${base}/api/accounts`, { headers: auth() });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('错误响应（401 / 404）同样带这些头，不会因为走了错误处理而丢失', async () => {
    const anon = await fetch(`${base}/api/accounts`);
    expect(anon.status).toBe(401);
    expect(anon.headers.get('cache-control')).toBe('no-store');
    expect(anon.headers.get('x-request-id')).toBeTruthy();
    const nf = await fetch(`${base}/api/nope`, { headers: auth() });
    expect(nf.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('上游传来的安全 X-Request-Id 原样沿用并回给客户端；不安全的被丢弃重新生成', async () => {
    const ok = await fetch(`${base}/api/health`, { headers: { 'x-request-id': 'lb-trace-12345678' } });
    expect(ok.headers.get('x-request-id')).toBe('lb-trace-12345678');
    const bad = await fetch(`${base}/api/health`, { headers: { 'x-request-id': 'a b\tc' } });
    expect(bad.headers.get('x-request-id')).not.toBe('a b\tc');
    expect(bad.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    // 每个请求的 ID 互不相同
    const a = (await fetch(`${base}/api/health`)).headers.get('x-request-id');
    const b = (await fetch(`${base}/api/health`)).headers.get('x-request-id');
    expect(a).not.toBe(b);
  });

  it('genRequestId：长度 / 字符校验', () => {
    expect(genRequestId('abcdefgh')).toBe('abcdefgh');
    expect(genRequestId('short')).not.toBe('short');
    expect(genRequestId('x'.repeat(65))).not.toBe('x'.repeat(65));
    expect(genRequestId('has space here')).not.toContain(' ');
    expect(genRequestId('line\nbreak-injection')).not.toContain('\n');
    expect(genRequestId(undefined)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('附件下载自己显式设置的缓存策略不被统一的 no-store 覆盖', async () => {
    const acc = (await (await fetch(`${base}/api/accounts`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ name: '缓存账户', type: 'alipay' }) })).json()) as { id: string };
    const tx = (await (await fetch(`${base}/api/transactions`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ occurredOn: '2026-05-01', type: 'expense', amount: 100, accountId: acc.id }) })).json()) as { id: string };
    const body = '--B\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--B--\r\n';
    const up = await fetch(`${base}/api/transactions/${tx.id}/attachments`, { method: 'POST', headers: { ...auth(), 'content-type': 'multipart/form-data; boundary=B' }, body });
    const att = (await up.json()) as { id: string };
    const dl = await fetch(`${base}/api/attachments/${att.id}/file`, { headers: auth() });
    expect(dl.status).toBe(200);
    expect(dl.headers.get('cache-control')).toMatch(/^private/); // 路由自己的设置原样保留
    expect(dl.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dl.headers.get('x-request-id')).toBeTruthy();
  });
});
describe('请求体大小限制', () => {
  it('JSON 请求体超过上限 → 被拒绝（413 或连接被重置），不会被当成正常请求处理', async () => {
    const big = JSON.stringify({ name: 'x'.repeat(BODY_LIMIT_BYTES + 10), type: 'alipay' });
    // Fastify 在读 body 之前就按 Content-Length 判 413 并关闭连接；客户端还在发送大请求体时，
    // 可能先收到 413，也可能直接遇到连接重置（在 fetch 或读取响应时抛出），两者都是「被拒绝」
    const outcome = await fetch(`${base}/api/accounts`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: big })
      .then((r) => r.status)
      .catch((e: { cause?: { code?: string } }) => e.cause?.code ?? 'ERR');
    expect([413, 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']).toContain(outcome);
    // 关键：这条超大请求没有被处理——账户没被创建
    const list = (await (await fetch(`${base}/api/accounts`, { headers: auth() })).json()) as Array<{ name: string }>;
    expect(list.some((a) => a.name.startsWith('xxxxxxxxxx'))).toBe(false);
  });
  it('正常大小的 JSON 不受影响', async () => {
    const res = await fetch(`${base}/api/accounts`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ name: '正常账户', type: 'alipay' }) });
    expect(res.status).toBe(201);
  });
});

describe('multipart 限制', () => {
  const part = (name: string, filename: string, content: string) =>
    `--B\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n`;
  const makeTx = async () => {
    const acc = (await (await fetch(`${base}/api/accounts`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ name: `附件账户${Math.random()}`, type: 'alipay' }) })).json()) as { id: string };
    return ((await (await fetch(`${base}/api/transactions`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ occurredOn: '2026-05-01', type: 'expense', amount: 100, accountId: acc.id }) })).json()) as { id: string }).id;
  };
  const send = (txId: string, body: string) =>
    fetch(`${base}/api/transactions/${txId}/attachments`, { method: 'POST', headers: { ...auth(), 'content-type': 'multipart/form-data; boundary=B' }, body });

  it('一次请求带多个文件：只处理第一个，多余的被忽略、不会入库', async () => {
    const txId = await makeTx();
    const res = await send(txId, part('file', 'a.txt', 'aaa') + part('file', 'b.txt', 'bbb') + '--B--\r\n');
    expect(res.status).toBe(201);
    const list = (await (await fetch(`${base}/api/transactions/${txId}/attachments`, { headers: auth() })).json()) as Array<{ fileName: string }>;
    expect(list.map((x) => x.fileName)).toEqual(['a.txt']);
  });

  it('multipart 数量限制已收紧为 1 个文件（防止用大量分片拖垮解析）', async () => {
    const { MULTIPART_LIMITS } = await import('./hardening');
    expect(MULTIPART_LIMITS.files).toBe(1);
    expect(MULTIPART_LIMITS.parts).toBeLessThanOrEqual(12);
    expect(MULTIPART_LIMITS.fileSize).toBe(20 * 1024 * 1024);
  });
});
describe('日志脱敏路径', () => {
  it('覆盖授权头、Cookie、密码与 refresh token 字段', () => {
    for (const p of ['req.headers.authorization', 'req.headers.cookie', 'req.body.password', 'req.body.refreshToken', 'newPassword', 'refreshToken']) {
      expect(LOG_REDACT_PATHS).toContain(p);
    }
  });
});