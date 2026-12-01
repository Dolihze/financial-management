import { afterEach, describe, expect, it } from 'vitest';
import { MAX_FAILED_ATTEMPTS } from './auth/authService';
import { buildTestApp, TEST_PASSWORD, type TestApp } from './testing/app';
import { sql } from './testing/sql';

let ctx: TestApp;
afterEach(async () => {
  await ctx.dispose();
});

const anon = (o: Parameters<TestApp['injectAs']>[1]) => ctx.injectAs(null, o);
const login = (username: string, password: string, ip?: string) =>
  anon({ method: 'POST', url: '/api/auth/login', payload: { username, password }, ...(ip ? { remoteAddress: ip } : {}) });

describe('登录：按 IP 限流', () => {
  it('同一 IP 超过上限返回 429 + Retry-After，限流发生在密码校验之前；换 IP 不受影响', async () => {
    ctx = await buildTestApp({ authRateLimit: { loginMax: 3, refreshMax: 60, windowMs: 60_000 } });
    for (let i = 0; i < 3; i++) expect((await login('nobody', 'x', '10.0.0.1')).statusCode).toBe(401);
    const limited = await login('nobody', 'x', '10.0.0.1');
    expect(limited.statusCode).toBe(429);
    expect(limited.json().code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    // 被限流的请求不会触发密码校验：连「正确密码」也一样被拒（限流先于认证）
    await ctx.loginAs('accountant', 'zhang');
    expect((await login('zhang', TEST_PASSWORD, '10.0.0.1')).statusCode).toBe(429);
    // 另一个 IP 不受影响
    expect((await login('zhang', TEST_PASSWORD, '10.0.0.2')).statusCode).toBe(200);
  });

  it('刷新接口同样按 IP 限流（与登录各自独立计数）', async () => {
    ctx = await buildTestApp({ authRateLimit: { loginMax: 100, refreshMax: 2, windowMs: 60_000 } });
    const refresh = () => anon({ method: 'POST', url: '/api/auth/refresh', payload: {}, remoteAddress: '10.0.0.3' });
    expect((await refresh()).statusCode).toBe(401);
    expect((await refresh()).statusCode).toBe(401);
    expect((await refresh()).statusCode).toBe(429);
    // 登录不受刷新限流影响
    expect((await login('nobody', 'x', '10.0.0.3')).statusCode).toBe(401);
  });

  it('默认限额对正常使用足够宽松（连续登录 / 刷新十几次不被限）', async () => {
    ctx = await buildTestApp();
    await ctx.loginAs('accountant', 'zhang');
    for (let i = 0; i < 12; i++) expect((await login('zhang', TEST_PASSWORD, '10.0.0.4')).statusCode).toBe(200);
  });
});

describe('登录：防用户名枚举', () => {
  it('不存在的用户名连错 N 次后也同样返回 429，与真实用户的表现一致', async () => {
    ctx = await buildTestApp();
    await ctx.loginAs('accountant', 'real');
    const statuses = async (name: string) => {
      const out: number[] = [];
      for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i++) out.push((await login(name, 'WrongPass1', `10.1.0.${i}`)).statusCode);
      return out;
    };
    const real = await statuses('real');
    const ghost = await statuses('ghost');
    // 前 N 次都是 401，之后都是 429：真实与不存在完全一致，攻击者无法借「是否被锁」判断用户名是否存在
    expect(real).toEqual([...Array(MAX_FAILED_ATTEMPTS).fill(401), 429, 429]);
    expect(ghost).toEqual(real);
    const a = (await login('real', 'WrongPass1', '10.1.1.1')).json();
    const b = (await login('ghost', 'WrongPass1', '10.1.1.2')).json();
    expect(b).toEqual(a);
  });

  it('幽灵用户名的锁定按小写合并（大小写变体不能绕过）', async () => {
    ctx = await buildTestApp();
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) await login(i % 2 ? 'GHOST' : 'ghost', 'x', `10.2.0.${i}`);
    expect((await login('Ghost', 'x', '10.2.1.1')).statusCode).toBe(429);
  });
});

describe('管理员手动解锁', () => {
  const lockUser = async (name: string) => {
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) await login(name, 'WrongPass1', `10.3.0.${i}`);
    expect((await login(name, TEST_PASSWORD, '10.3.1.1')).statusCode).toBe(429);
  };
  const listUser = async (name: string) =>
    ((await ctx.injectAs(ctx.adminToken, { url: '/api/users' })).json() as Array<{ id: string; username: string; locked: boolean }>).find((u) => u.username === name)!;

  it('被锁账号在用户列表里标记 locked；管理员解锁后立即可用正确密码登录，并写审计', async () => {
    ctx = await buildTestApp();
    await ctx.loginAs('accountant', 'victim');
    await lockUser('victim');
    const u = await listUser('victim');
    expect(u.locked).toBe(true);

    const res = await ctx.injectAs(ctx.adminToken, { method: 'POST', url: `/api/users/${u.id}/unlock` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ username: 'victim', locked: false });
    expect((await login('victim', TEST_PASSWORD, '10.3.2.1')).statusCode).toBe(200);
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='user' AND action='unlock' AND entity_id=?").get(u.id)).toEqual({ n: 1 });
    expect((await listUser('victim')).locked).toBe(false);
  });

  it('只有管理员能解锁（会计 403，匿名 401）；用户不存在 404', async () => {
    ctx = await buildTestApp();
    const acc = await ctx.loginAs('accountant', 'kuaiji');
    const v = await ctx.loginAs('accountant', 'victim2');
    expect((await ctx.injectAs(acc.token, { method: 'POST', url: `/api/users/${v.userId}/unlock` })).statusCode).toBe(403);
    expect((await anon({ method: 'POST', url: `/api/users/${v.userId}/unlock` })).statusCode).toBe(401);
    expect((await ctx.injectAs(ctx.adminToken, { method: 'POST', url: '/api/users/nope/unlock' })).statusCode).toBe(404);
  });
});