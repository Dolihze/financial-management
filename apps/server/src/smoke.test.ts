import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { DEV_JWT_SECRET } from './config';
import { createTestDb, type TestDb } from './testing/pg';

/**
 * 真实 HTTP 冒烟（监听真实端口，用 fetch 访问，不走 inject）：覆盖浏览器会遇到的东西——
 * CORS 预检与带 Cookie 的跨域请求、Set-Cookie 属性、Cookie 里的 refresh、Authorization 头、乐观锁冲突的 HTTP 表现。
 */
let t: TestDb;
let base = '';
let close: () => Promise<void>;
const ORIGIN = 'http://tauri.localhost';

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
  const addr = built.app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
  close = async () => {
    await built.app.close();
    await t.dispose();
  };
});
afterAll(async () => {
  await close();
});

const json = (token: string | null, extra: Record<string, string> = {}) => ({
  'content-type': 'application/json',
  origin: ORIGIN,
  ...(token ? { authorization: `Bearer ${token}` } : {}),
  ...extra
});

describe('真实 HTTP 冒烟', () => {
  it('跨域预检允许 Authorization 头与 PATCH/DELETE，并允许带凭据', async () => {
    const res = await fetch(`${base}/api/accounts/x`, {
      method: 'OPTIONS',
      headers: { origin: ORIGIN, 'access-control-request-method': 'PATCH', 'access-control-request-headers': 'authorization,content-type' }
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(res.headers.get('access-control-allow-methods')).toMatch(/PATCH/);
    expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toMatch(/authorization/);
    expect(res.headers.get('access-control-allow-methods')).toMatch(/DELETE/);
  });

  it('引导管理员登录 -> Set-Cookie 属性正确 -> 用 Cookie 刷新 -> 业务请求 -> 乐观锁冲突 409 -> 登出后 refresh 失效', async () => {
    // 匿名访问业务接口 401
    expect((await fetch(`${base}/api/accounts`, { headers: { origin: ORIGIN } })).status).toBe(401);

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: json(null), body: JSON.stringify({ username: 'boss', password: 'Boss123456' })
    });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/fm_refresh=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    expect(setCookie).toMatch(/Path=\/api\/auth/i);
    expect(setCookie).not.toMatch(/Max-Age|Expires/i); // 会话 Cookie：关闭浏览器即失效
    expect(setCookie).not.toMatch(/Secure/i); // 本机 http 开发
    const cookie = setCookie.split(';')[0]!;
    const body = (await login.json()) as { accessToken: string; user: { role: string }; refreshToken?: string };
    expect(body.user.role).toBe('admin');
    expect(body.refreshToken).toBeUndefined();

    // 用 Cookie 刷新（浏览器会自动带；这里手工带）
    const refreshed = await fetch(`${base}/api/auth/refresh`, { method: 'POST', headers: json(null, { cookie }), body: '{}' });
    expect(refreshed.status).toBe(200);
    const token = ((await refreshed.json()) as { accessToken: string }).accessToken;
    const cookie2 = (refreshed.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect(cookie2).not.toBe(cookie); // 轮换

    // 业务请求 + 乐观锁
    const created = await fetch(`${base}/api/accounts`, {
      method: 'POST', headers: json(token), body: JSON.stringify({ name: '冒烟账户', type: 'alipay' })
    });
    expect(created.status).toBe(201);
    const acc = (await created.json()) as { id: string; version: number };
    const patch = (version: number, note: string) =>
      fetch(`${base}/api/accounts/${acc.id}`, { method: 'PATCH', headers: json(token), body: JSON.stringify({ note, version }) });
    expect((await patch(acc.version, '甲')).status).toBe(200);
    const conflict = await patch(acc.version, '乙');
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { code: string }).code).toBe('VERSION_CONFLICT');

    // 缺 version：400
    const noVersion = await fetch(`${base}/api/accounts/${acc.id}`, { method: 'PATCH', headers: json(token), body: JSON.stringify({ note: '丙' }) });
    expect(noVersion.status).toBe(400);

    // 旧 Cookie（已被轮换）重放 -> 401，并导致整条会话失效
    expect((await fetch(`${base}/api/auth/refresh`, { method: 'POST', headers: json(null, { cookie }), body: '{}' })).status).toBe(401);
    expect((await fetch(`${base}/api/auth/refresh`, { method: 'POST', headers: json(null, { cookie: cookie2 }), body: '{}' })).status).toBe(401);
    // 重放检测撤销了整条会话：尚未过期的 access token 也随之失效（每个请求都校验会话是否有效）
    expect((await fetch(`${base}/api/auth/me`, { headers: json(token) })).status).toBe(401);
  });

  it('会话被撤销后，尚未过期的 access token 也立刻失效（每个请求都校验会话）', async () => {
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: json(null), body: JSON.stringify({ username: 'boss', password: 'Boss123456' }) });
    const token = ((await login.json()) as { accessToken: string }).accessToken;
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect((await fetch(`${base}/api/auth/me`, { headers: json(token) })).status).toBe(200);
    const out = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: json(null, { cookie }), body: '{}' });
    expect(out.status).toBe(200);
    expect((await fetch(`${base}/api/auth/me`, { headers: json(token) })).status).toBe(401);
  });
});

describe('CORS 白名单（生产形态：Secure Cookie + 额外来源）', () => {
  let t2: TestDb;
  let base2 = '';
  let close2: () => Promise<void>;
  const WEB = 'https://fm.example.com';

  beforeAll(async () => {
    t2 = await createTestDb();
    const built = await buildApp(
      { host: '127.0.0.1', port: 0, databaseUrl: t2.url, jwtSecret: DEV_JWT_SECRET, secureCookie: true, trustProxy: false, corsOrigins: [WEB] },
      { db: t2.db }
    );
    await built.app.listen({ host: '127.0.0.1', port: 0 });
    base2 = `http://127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
    close2 = async () => {
      await built.app.close();
      await t2.dispose();
    };
  });
  afterAll(async () => {
    await close2();
  });

  const preflight = (origin: string) =>
    fetch(`${base2}/api/accounts/x`, {
      method: 'OPTIONS',
      headers: { origin, 'access-control-request-method': 'PATCH', 'access-control-request-headers': 'authorization,content-type' }
    });

  it('白名单内的来源（内置 Tauri 两种 + FM_CORS_ORIGINS）：预检通过并回显该来源、允许凭据', async () => {
    for (const origin of ['http://tauri.localhost', 'tauri://localhost', WEB]) {
      const res = await preflight(origin);
      expect(res.status, origin).toBe(204);
      expect(res.headers.get('access-control-allow-origin'), origin).toBe(origin);
      expect(res.headers.get('access-control-allow-credentials'), origin).toBe('true');
    }
  });

  it('白名单外的来源（含生产环境下的 vite 开发来源）：响应里没有任何 CORS 头，浏览器会拦截', async () => {
    for (const origin of ['https://evil.example.com', 'https://fm.example.com.evil.com', 'http://127.0.0.1:1420', 'null']) {
      const res = await preflight(origin);
      expect(res.headers.get('access-control-allow-origin'), origin).toBeNull();
      expect(res.headers.get('access-control-allow-credentials'), origin).toBeNull();
    }
    // 实际请求同样不带 CORS 头（接口本身仍按认证规则返回 401，CORS 不是认证）
    const real = await fetch(`${base2}/api/accounts`, { headers: { origin: 'https://evil.example.com' } });
    expect(real.status).toBe(401);
    expect(real.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('没有 Origin 头的请求（同源 / curl / 健康检查）不受影响', async () => {
    const res = await fetch(`${base2}/api/health`);
    expect(res.status).toBe(200);
  });

});
