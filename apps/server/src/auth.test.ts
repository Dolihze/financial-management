import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_SESSIONS_PER_USER } from '@fm/shared';
import { MAX_FAILED_ATTEMPTS, ONLINE_WINDOW_MS } from './auth/authService';
import { buildTestApp, TEST_PASSWORD, type TestApp } from './testing/app';
import { sql } from './testing/sql';

let ctx: TestApp;
beforeEach(async () => {
  ctx = await buildTestApp();
});
afterEach(async () => {
  await ctx.dispose();
});

const anon = (o: Parameters<TestApp['injectAs']>[1]) => ctx.injectAs(null, o);
const login = (username: string, password = TEST_PASSWORD, extra: object = {}) =>
  anon({ method: 'POST', url: '/api/auth/login', payload: { username, password, ...extra } });
const cookieOf = (res: { cookies: Array<{ name: string; value: string }> }) => res.cookies.find((c) => c.name === 'fm_refresh')?.value;

describe('登录与令牌', () => {
  it('登录成功返回 access token 与用户信息，refresh token 只放 HttpOnly Cookie（不在响应体里）', async () => {
    await ctx.loginAs('user', 'zhang');
    const res = await login('zhang');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ user: { username: 'zhang', role: 'user' }, expiresIn: 900 });
    expect(typeof body.accessToken).toBe('string');
    expect(body.refreshToken).toBeUndefined();
    const c = res.cookies.find((x) => x.name === 'fm_refresh')!;
    expect(c).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/api/auth' });
    // 密码哈希不会出现在任何响应里
    expect(JSON.stringify(body)).not.toMatch(/scrypt|password/i);
  });

  it('桌面端声明 returnRefreshToken 时，refresh token 只出现在响应体里，不再下发 Cookie（二选一）', async () => {
    await ctx.loginAs('user', 'zhang');
    const res = await login('zhang', TEST_PASSWORD, { returnRefreshToken: true });
    const token = res.json().refreshToken as string;
    expect(typeof token).toBe('string');
    // 没有带值的 Set-Cookie（只可能是清除残留旧 Cookie 的空值）
    expect(cookieOf(res) ?? '').toBe('');

    // 桌面端把 token 放请求体刷新：同样只在响应体里拿到新 token，没有 Cookie
    const refreshed = await anon({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: token } });
    expect(refreshed.statusCode).toBe(200);
    expect(typeof refreshed.json().refreshToken).toBe('string');
    expect(refreshed.json().refreshToken).not.toBe(token); // 轮换
    expect(cookieOf(refreshed) ?? '').toBe('');
  });

  it('Web（不声明 returnRefreshToken）：只下发 Cookie，响应体里没有 refresh token', async () => {
    await ctx.loginAs('user', 'zhang');
    const res = await login('zhang');
    expect(res.json().refreshToken).toBeUndefined();
    expect(cookieOf(res)).toBeTruthy();
    const refreshed = await anon({ method: 'POST', url: '/api/auth/refresh', payload: {}, cookies: { fm_refresh: cookieOf(res)! } });
    expect(refreshed.json().refreshToken).toBeUndefined();
    expect(cookieOf(refreshed)).toBeTruthy();
  });

  it('用户名不区分大小写；错误密码与不存在的用户返回同样的 401（不泄露用户名是否存在）', async () => {
    await ctx.loginAs('user', 'Zhang');
    expect((await login('zHANG')).statusCode).toBe(200);
    const wrongPw = await login('Zhang', 'Wrong12345');
    const noUser = await login('nobody', 'Wrong12345');
    expect([wrongPw.statusCode, noUser.statusCode]).toEqual([401, 401]);
    expect(wrongPw.json()).toEqual(noUser.json());
  });

  it('未登录 / token 无效 / 篡改 token 一律 401；/api/health 与登录接口公开', async () => {
    expect((await anon({ url: '/api/health' })).statusCode).toBe(200);
    expect((await anon({ url: '/api/accounts' })).statusCode).toBe(401);
    expect((await ctx.injectAs('garbage', { url: '/api/accounts' })).statusCode).toBe(401);
    const forged = ctx.adminToken.slice(0, -3) + 'abc';
    expect((await ctx.injectAs(forged, { url: '/api/accounts' })).statusCode).toBe(401);
    expect((await ctx.injectAs(ctx.adminToken, { url: '/api/accounts' })).statusCode).toBe(200);
  });

  it('refresh：换新 token 后旧 refresh 失效；重放旧 refresh 会让整条会话作废（连新的也不能用）', async () => {
    await ctx.loginAs('user', 'zhang');
    const r0 = cookieOf(await login('zhang'))!;
    const refresh = (token: string) => anon({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: token } });

    const first = await refresh(r0);
    expect(first.statusCode).toBe(200);
    const r1 = first.json().refreshToken as string;
    expect(r1).toBeTruthy();
    expect(r1).not.toBe(r0);

    // 旧 token 被重放 -> 401，并且整条会话被撤销
    expect((await refresh(r0)).statusCode).toBe(401);
    expect((await refresh(r1)).statusCode).toBe(401);
  });

  it('refresh 经 Cookie 工作（Web 端）；没有 token 返回 401；登出后 refresh 失效', async () => {
    await ctx.loginAs('user', 'zhang');
    const loginRes = await login('zhang');
    const r0 = cookieOf(loginRes)!;
    const viaCookie = await anon({ method: 'POST', url: '/api/auth/refresh', payload: {}, cookies: { fm_refresh: r0 } });
    expect(viaCookie.statusCode).toBe(200);
    expect((await anon({ method: 'POST', url: '/api/auth/refresh', payload: {} })).statusCode).toBe(401);

    const r1 = cookieOf(viaCookie)!;
    expect((await anon({ method: 'POST', url: '/api/auth/logout', payload: {}, cookies: { fm_refresh: r1 } })).statusCode).toBe(200);
    expect((await anon({ method: 'POST', url: '/api/auth/refresh', payload: {}, cookies: { fm_refresh: r1 } })).statusCode).toBe(401);
  });

  it('同一个 refresh token 并发刷新：恰好一个成功', async () => {
    await ctx.loginAs('user', 'zhang');
    const r0 = cookieOf(await login('zhang'))!;
    const rs = await Promise.all(
      Array.from({ length: 5 }, () => anon({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: r0 } }))
    );
    expect(rs.filter((r) => r.statusCode === 200).length).toBe(1);
    expect(rs.every((r) => r.statusCode === 200 || r.statusCode === 401)).toBe(true);
  });

  it('refresh token 在库里只存哈希，不存明文', async () => {
    await ctx.loginAs('user', 'zhang');
    const r0 = cookieOf(await login('zhang'))!;
    const rows = (await sql(ctx.db, 'SELECT refresh_hash FROM auth_session').all()) as Array<{ refresh_hash: string }>;
    expect(rows.some((r) => r.refresh_hash === r0)).toBe(false);
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.refresh_hash))).toBe(true);
  });
});

describe('在线会话上限（每个账号 5 个）', () => {
  it(`第 ${MAX_SESSIONS_PER_USER + 1} 次登录会挤掉最早的会话，其 token 立即失效，其余仍可用`, async () => {
    await ctx.loginAs('user', 'zhang');
    const tokens: string[] = [];
    for (let i = 0; i < MAX_SESSIONS_PER_USER + 1; i++) {
      tokens.push((await login('zhang')).json().accessToken);
      await new Promise((r) => setTimeout(r, 5)); // 保证 last_used_at 有先后
    }
    const codes = await Promise.all(tokens.map(async (t) => (await ctx.injectAs(t, { url: '/api/auth/me' })).statusCode));
    // loginAs 也登录过一次（创建时拿 token），所以总共 MAX+2 次登录；这里只验证：恰有 MAX 个会话存活，最早的失效，最新的有效
    expect(codes[codes.length - 1]).toBe(200);
    expect(codes[0]).toBe(401);
    const alive = (await sql(ctx.db, "SELECT COUNT(*) AS n FROM auth_session s JOIN app_user u ON u.id = s.user_id WHERE u.username='zhang' AND s.revoked_at IS NULL").get()) as { n: number };
    expect(alive.n).toBe(MAX_SESSIONS_PER_USER);
  });

  it('同一账号同时并发登录很多次：存活会话数仍不超过上限', async () => {
    await ctx.loginAs('user', 'zhang');
    const rs = await Promise.all(Array.from({ length: 12 }, () => login('zhang')));
    expect(rs.every((r) => r.statusCode === 200)).toBe(true);
    const alive = (await sql(ctx.db, "SELECT COUNT(*) AS n FROM auth_session s JOIN app_user u ON u.id = s.user_id WHERE u.username='zhang' AND s.revoked_at IS NULL").get()) as { n: number };
    expect(alive.n).toBeLessThanOrEqual(MAX_SESSIONS_PER_USER);
  });
});

describe('在线设备数（用户管理列表）', () => {
  const onlineOf = async (username: string) =>
    ((await ctx.injectAs(ctx.adminToken, { url: '/api/users' })).json() as Array<{ username: string; sessionCount: number }>).find(
      (u) => u.username === username
    )!.sessionCount;

  it('只统计最近有活动的会话：直接关窗口（没登出）的会话过了窗口期不再计入；登出的立即不计入', async () => {
    await ctx.loginAs('user', 'zhang');
    const a = await login('zhang');
    const b = await login('zhang');
    const c = await login('zhang');
    expect(await onlineOf('zhang')).toBe(4); // loginAs 也登录过一次

    // 模拟其中两个会话的客户端早已关闭：最后活动时间超过窗口
    const stale = new Date(Date.now() - ONLINE_WINDOW_MS - 60_000).toISOString();
    await sql(
      ctx.db,
      `UPDATE auth_session SET last_used_at = ? WHERE id IN (
         SELECT s.id FROM auth_session s JOIN app_user u ON u.id = s.user_id
         WHERE u.username = 'zhang' ORDER BY s.seq LIMIT 2)`
    ).run(stale);
    expect(await onlineOf('zhang')).toBe(2);

    // 仍活跃的会话主动登出：立即不计入
    await anon({ method: 'POST', url: '/api/auth/logout', payload: {}, cookies: { fm_refresh: cookieOf(c)! } });
    expect(await onlineOf('zhang')).toBe(1);
    void a; void b;
  });

  it('过了窗口期的会话没有被撤销：客户端再次用 refresh token 回来仍能恢复登录，并重新计入在线', async () => {
    await ctx.loginAs('user', 'zhang');
    const res = await login('zhang');
    const stale = new Date(Date.now() - ONLINE_WINDOW_MS - 60_000).toISOString();
    await sql(ctx.db, "UPDATE auth_session SET last_used_at = ? WHERE user_id = (SELECT id FROM app_user WHERE username = 'zhang')").run(stale);
    expect(await onlineOf('zhang')).toBe(0);

    const back = await anon({ method: 'POST', url: '/api/auth/refresh', payload: {}, cookies: { fm_refresh: cookieOf(res)! } });
    expect(back.statusCode).toBe(200);
    expect(await onlineOf('zhang')).toBe(1);
  });
});

describe('设备标识（同一设备重复登录只保留一个会话）', () => {
  const DEV_A = 'device-aaaaaaaa-0001';
  const DEV_B = 'device-bbbbbbbb-0002';
  const aliveOf = async (username: string) =>
    (
      (await sql(
        ctx.db,
        "SELECT COUNT(*) AS n FROM auth_session s JOIN app_user u ON u.id = s.user_id WHERE u.username = ? AND s.revoked_at IS NULL"
      ).get(username)) as { n: number }
    ).n;
  /** 清掉某用户 loginAs 创建时留下的会话，只看本用例里的登录（不碰管理员的会话） */
  const clearSessionsOf = (username: string) =>
    sql(ctx.db, 'UPDATE auth_session SET revoked_at = ? WHERE user_id = (SELECT id FROM app_user WHERE username = ?)').run(new Date().toISOString(), username);

  it('同一设备再次登录：旧会话立即撤销（access / refresh 都失效），新会话可用，库里只剩一个有效会话', async () => {
    await ctx.loginAs('user', 'zhang');
    await clearSessionsOf('zhang');
    const first = await login('zhang', TEST_PASSWORD, { deviceId: DEV_A });
    const second = await login('zhang', TEST_PASSWORD, { deviceId: DEV_A });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);

    expect((await ctx.injectAs(first.json().accessToken, { url: '/api/auth/me' })).statusCode).toBe(401);
    expect((await anon({ method: 'POST', url: '/api/auth/refresh', payload: {}, cookies: { fm_refresh: cookieOf(first)! } })).statusCode).toBe(401);
    expect((await ctx.injectAs(second.json().accessToken, { url: '/api/auth/me' })).statusCode).toBe(200);
    expect(await aliveOf('zhang')).toBe(1);
  });

  it('不同设备互不影响；多次重复登录后在线设备数 = 设备数', async () => {
    await ctx.loginAs('user', 'zhang');
    await clearSessionsOf('zhang');
    const a1 = await login('zhang', TEST_PASSWORD, { deviceId: DEV_A });
    const b1 = await login('zhang', TEST_PASSWORD, { deviceId: DEV_B });
    for (let i = 0; i < 4; i++) await login('zhang', TEST_PASSWORD, { deviceId: DEV_A });
    // 设备 B 的会话没被设备 A 的重复登录牵连
    expect((await ctx.injectAs(b1.json().accessToken, { url: '/api/auth/me' })).statusCode).toBe(200);
    expect((await ctx.injectAs(a1.json().accessToken, { url: '/api/auth/me' })).statusCode).toBe(401);
    expect(await aliveOf('zhang')).toBe(2);
    const list = (await ctx.injectAs(ctx.adminToken, { url: '/api/users' })).json() as Array<{ username: string; sessionCount: number }>;
    expect(list.find((u) => u.username === 'zhang')!.sessionCount).toBe(2);
  });

  it('不同账号在同一设备上登录互不影响（去重按「用户 + 设备」）', async () => {
    await ctx.loginAs('user', 'zhang');
    await ctx.loginAs('user', 'li');
    const z = await login('zhang', TEST_PASSWORD, { deviceId: DEV_A });
    await login('li', TEST_PASSWORD, { deviceId: DEV_A });
    expect((await ctx.injectAs(z.json().accessToken, { url: '/api/auth/me' })).statusCode).toBe(200);
  });

  it('不带 deviceId（旧客户端 / localStorage 不可用）：不去重，行为与以前一致', async () => {
    await ctx.loginAs('user', 'zhang');
    await clearSessionsOf('zhang');
    await login('zhang');
    await login('zhang');
    await login('zhang');
    expect(await aliveOf('zhang')).toBe(3);
  });

  it('deviceId 格式不合法：400（限长限字符，不会把任意内容写进库）', async () => {
    await ctx.loginAs('user', 'zhang');
    expect((await login('zhang', TEST_PASSWORD, { deviceId: 'short' })).statusCode).toBe(400);
    expect((await login('zhang', TEST_PASSWORD, { deviceId: 'x'.repeat(65) })).statusCode).toBe(400);
    expect((await login('zhang', TEST_PASSWORD, { deviceId: "abc'; DROP TABLE auth_session;--" })).statusCode).toBe(400);
  });

  it('同一设备并发登录多次：仍只保留一个有效会话', async () => {
    await ctx.loginAs('user', 'zhang');
    await clearSessionsOf('zhang');
    const rs = await Promise.all(Array.from({ length: 8 }, () => login('zhang', TEST_PASSWORD, { deviceId: DEV_A })));
    expect(rs.every((r) => r.statusCode === 200)).toBe(true);
    expect(await aliveOf('zhang')).toBe(1);
  });
});

describe('登录失败锁定', () => {
  it(`连续输错 ${MAX_FAILED_ATTEMPTS} 次后锁定（正确密码也进不去，429）；成功登录会清零计数`, async () => {
    await ctx.loginAs('user', 'zhang');
    for (let i = 0; i < MAX_FAILED_ATTEMPTS - 1; i++) expect((await login('zhang', 'Wrong12345')).statusCode).toBe(401);
    expect((await login('zhang')).statusCode).toBe(200); // 没到上限，成功后清零
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) await login('zhang', 'Wrong12345');
    const locked = await login('zhang');
    expect(locked.statusCode).toBe(429);
    expect(locked.json().code).toBe('ACCOUNT_LOCKED');
  });
});

describe('权限：管理员 / 用户', () => {
  it('用户角色可读写业务数据，但不能管理用户、不能看审计日志（403）', async () => {
    const acc = await ctx.loginAs('user', 'member');
    const mk = await ctx.injectAs(acc.token, {
      method: 'POST', url: '/api/accounts', payload: { name: '普通用户建的', type: 'alipay' }
    });
    expect(mk.statusCode).toBe(201);
    expect((await ctx.injectAs(acc.token, { url: '/api/accounts' })).statusCode).toBe(200);

    expect((await ctx.injectAs(acc.token, { url: '/api/users' })).statusCode).toBe(403);
    expect((await ctx.injectAs(acc.token, { method: 'POST', url: '/api/users', payload: { username: 'x1', role: 'admin', password: TEST_PASSWORD } })).statusCode).toBe(403);
    expect((await ctx.injectAs(acc.token, { url: '/api/audit' })).statusCode).toBe(403);
  });

  it('管理员可管理用户与查看审计，审计里带操作人', async () => {
    const acc = await ctx.loginAs('user', 'member');
    await ctx.injectAs(acc.token, { method: 'POST', url: '/api/accounts', payload: { name: '普通用户建的', type: 'alipay' } });
    const audit = await ctx.injectAs(ctx.adminToken, { url: '/api/audit?entity=account' });
    expect(audit.statusCode).toBe(200);
    expect(audit.json().items[0]).toMatchObject({ entity: 'account', action: 'create', actorId: acc.userId, actorName: 'member' });
  });

  it('业务写入的审计带操作人，业务表 device_id 写操作人的用户 id', async () => {
    const acc = await ctx.loginAs('user', 'member');
    const a = (await ctx.injectAs(acc.token, { method: 'POST', url: '/api/accounts', payload: { name: '操作人账户', type: 'alipay' } })).json() as { id: string };
    expect(await sql(ctx.db, 'SELECT device_id FROM account WHERE id = ?').get(a.id)).toEqual({ device_id: acc.userId });
    expect(await sql(ctx.db, "SELECT actor_id, actor_name, device_id FROM audit_log WHERE entity='account' AND entity_id = ?").get(a.id)).toEqual({
      actor_id: acc.userId, actor_name: 'member', device_id: acc.userId
    });
  });

  it('只读接口之外的每个业务路由都声明了访问级别：未声明的路由会让应用启动失败', async () => {
    const { buildApp } = await import('./app');
    const { installAuth } = await import('./auth/plugin');
    const Fastify = (await import('fastify')).default;
    const bare = Fastify();
    installAuth(bare, ctx.services.auth);
    expect(() => bare.get('/api/forgot', async () => ({ ok: true }))).toThrow(/没有声明访问级别/);
    void buildApp;
    await bare.close();
  });

  it('匿名访问：除健康检查与登录 / 刷新 / 登出外，所有业务路由都返回 401（抽查各资源的读与写）', async () => {
    const probes: Array<[string, string]> = [
      ['GET', '/api/accounts'], ['POST', '/api/accounts'], ['GET', '/api/accounts/x'], ['PATCH', '/api/accounts/x'], ['POST', '/api/accounts/x/archive'],
      ['GET', '/api/transactions'], ['POST', '/api/transactions'], ['PATCH', '/api/transactions/x'], ['DELETE', '/api/transactions/x'],
      ['GET', '/api/transactions/x/attachments'], ['POST', '/api/transactions/x/attachments'], ['GET', '/api/attachments/x/file'],
      ['GET', '/api/batches'], ['POST', '/api/batches'], ['POST', '/api/batches/seal'], ['PATCH', '/api/batches/x'],
      ['GET', '/api/contracts'], ['POST', '/api/contracts'], ['PATCH', '/api/contracts/x'],
      ['GET', '/api/projects'], ['POST', '/api/projects'], ['PATCH', '/api/projects/x'], ['POST', '/api/projects/batch-recalc'],
      ['POST', '/api/projects/import/commit'], ['POST', '/api/imports/commit'], ['GET', '/api/imports'],
      ['GET', '/api/categories'], ['POST', '/api/categories'], ['GET', '/api/counterparties'], ['GET', '/api/regions'],
      ['GET', '/api/overview'], ['GET', '/api/overview/integrity'], ['GET', '/api/users'], ['POST', '/api/users'], ['GET', '/api/audit'],
      ['GET', '/api/auth/me'], ['PATCH', '/api/auth/me'], ['POST', '/api/auth/change-password']
    ];
    const codes = await Promise.all(probes.map(async ([method, url]) => [method, url, (await anon({ method: method as 'GET', url })).statusCode] as const));
    expect(codes.filter(([, , c]) => c !== 401), '这些路由匿名访问没有返回 401').toEqual([]);
  });
});

describe('用户管理', () => {
  const create = (body: object, token = ctx?.adminToken) => ctx.injectAs(token, { method: 'POST', url: '/api/users', payload: body });

  it('新增用户：密码强度校验、用户名唯一（不区分大小写）、角色只能是管理员/用户', async () => {
    expect((await create({ username: 'wang', role: 'user', password: 'short1' })).statusCode).toBe(400);
    expect((await create({ username: 'wang', role: 'user', password: 'onlyletters' })).statusCode).toBe(400);
    expect((await create({ username: 'wang', role: 'cashier', password: TEST_PASSWORD })).statusCode).toBe(400);
    const ok = await create({ username: 'wang', displayName: '小王', role: 'user', password: TEST_PASSWORD });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ username: 'wang', displayName: '小王', role: 'user', active: true, version: 1 });
    expect((await create({ username: 'WANG', role: 'user', password: TEST_PASSWORD })).statusCode).toBe(409);
  });

  it('账号与用户名都唯一（不区分大小写），且共用一个命名空间；登录时账号 / 用户名都可用', async () => {
    const ok = await create({ username: 'wang', displayName: '小王', role: 'user', password: TEST_PASSWORD });
    expect(ok.statusCode).toBe(201);
    const wang = ok.json() as { id: string; version: number };

    // 用户名重复（含大小写不同）：409
    expect((await create({ username: 'li', displayName: '小王', role: 'user', password: TEST_PASSWORD })).statusCode).toBe(409);
    await create({ username: 'zhao', displayName: 'Xiao', role: 'user', password: TEST_PASSWORD });
    expect((await create({ username: 'li', displayName: 'XIAO', role: 'user', password: TEST_PASSWORD })).statusCode).toBe(409);
    // 跨列冲突：新账号 = 别人的用户名；新用户名 = 别人的账号
    expect((await create({ username: '小王', role: 'user', password: TEST_PASSWORD })).statusCode).toBe(409);
    expect((await create({ username: 'li', displayName: 'wang', role: 'user', password: TEST_PASSWORD })).statusCode).toBe(409);
    // 用户名留空默认等于账号，同样参与唯一性
    expect((await create({ username: 'Wang', role: 'user', password: TEST_PASSWORD })).statusCode).toBe(409);

    // 编辑：改成别人的用户名 / 别人的账号 409；改成自己原来的（仅大小写不同）与改成新的都可以
    const patch = (displayName: string) =>
      ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/users/${wang.id}`, payload: { version: wang.version, displayName } });
    expect((await patch('Xiao')).statusCode).toBe(409);
    expect((await patch('zhao')).statusCode).toBe(409);
    const renamed = await patch('大王');
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ username: 'wang', displayName: '大王' });

    // 登录：账号、用户名都行（不区分大小写），都登录到同一个用户；旧用户名不再能登录
    for (const name of ['wang', 'WANG', '大王']) {
      const res = await login(name);
      expect(res.statusCode, name).toBe(200);
      expect(res.json().user).toMatchObject({ username: 'wang', displayName: '大王' });
    }
    expect((await login('小王')).statusCode).toBe(401);
  });

  it('账号与用户名共用字符规则：只能是字母、数字、中文和 _ . -，最长 50；用户名新增时可留空（默认等于账号）', async () => {
    const bad = ['a b', 'a@b', 'a#', '张 三', 'a/b', '<x>'];
    for (const v of bad) {
      expect((await create({ username: v + 'x', role: 'user', password: TEST_PASSWORD })).statusCode, `账号 ${v}`).toBe(400);
      expect((await create({ username: 'ok1', displayName: v, role: 'user', password: TEST_PASSWORD })).statusCode, `用户名 ${v}`).toBe(400);
    }
    expect((await create({ username: 'a'.repeat(51), role: 'user', password: TEST_PASSWORD })).statusCode).toBe(400);
    expect((await create({ username: 'ok1', displayName: '长'.repeat(51), role: 'user', password: TEST_PASSWORD })).statusCode).toBe(400);
    expect((await create({ username: 'a', role: 'user', password: TEST_PASSWORD })).statusCode).toBe(400); // 账号至少 2 个字符

    // 合法：中文 + 字母数字 + _ . -；纯空格视为留空，默认等于账号
    const ok = await create({ username: 'ok.1_a-b', displayName: '张三_01.a-b', role: 'user', password: TEST_PASSWORD });
    expect(ok.statusCode).toBe(201);
    const blank = await create({ username: 'blank1', displayName: '   ', role: 'user', password: TEST_PASSWORD });
    expect(blank.statusCode).toBe(201);
    expect(blank.json()).toMatchObject({ username: 'blank1', displayName: 'blank1' });

    // 编辑用户名同样受限：不合法 400、不能清空
    const u = ok.json() as { id: string; version: number };
    for (const displayName of ['a b', '#x', '', '  ']) {
      const res = await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/users/${u.id}`, payload: { version: u.version, displayName } });
      expect(res.statusCode, JSON.stringify(displayName)).toBe(400);
    }
  });

  it('自助修改用户名：普通用户也可以改自己的；唯一性与字符规则同管理员编辑；账号 / 角色不受影响', async () => {
    const me = await ctx.loginAs('user', 'member');
    await create({ username: 'other', displayName: '别人', role: 'user', password: TEST_PASSWORD });
    const rename = (displayName: unknown, token: string | null = me.token) =>
      ctx.injectAs(token, { method: 'PATCH', url: '/api/auth/me', payload: { displayName } });

    expect((await anon({ method: 'PATCH', url: '/api/auth/me', payload: { displayName: '新名字' } })).statusCode).toBe(401); // 匿名不行
    expect((await rename('别人')).statusCode).toBe(409); // 与他人用户名重复
    expect((await rename('OTHER')).statusCode).toBe(409); // 与他人账号相同（大小写不同）
    for (const bad of ['a b', '#x', '', '   ', '长'.repeat(51)]) {
      expect((await rename(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }

    const ok = await rename('  小明  ');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ id: me.userId, username: 'member', displayName: '小明', role: 'user' });
    expect((await ctx.injectAs(me.token, { url: '/api/auth/me' })).json()).toMatchObject({ username: 'member', displayName: '小明' });
    expect((await rename('小明')).statusCode).toBe(200); // 改成自己当前的名字：幂等
    expect((await rename('MEMBER')).statusCode).toBe(200); // 改成与自己账号同名（仅大小写不同）：允许

    // 只改 displayName：不会借此改角色 / 账号 / 状态
    const hijack = await ctx.injectAs(me.token, {
      method: 'PATCH', url: '/api/auth/me', payload: { displayName: '小明', role: 'admin', username: 'root', active: false }
    });
    expect(hijack.statusCode).toBe(200);
    expect(hijack.json()).toMatchObject({ username: 'member', role: 'user' });

    // 改名后用新用户名可登录并登录到本人；审计里有记录
    const byName = await login('小明');
    expect(byName.statusCode).toBe(200);
    expect(byName.json().user).toMatchObject({ id: me.userId, username: 'member' });
    const audit = (await ctx.injectAs(ctx.adminToken, { url: '/api/audit?entity=user' })).json() as {
      items: Array<{ entityId: string; action: string; actorId: string }>;
    };
    expect(audit.items.some((r) => r.entityId === me.userId && r.action === 'update' && r.actorId === me.userId)).toBe(true);
  });

  it('用户名登录同样受错误次数锁定保护（与账号共用一套计数）', async () => {
    await create({ username: 'wang', displayName: '小王', role: 'user', password: TEST_PASSWORD });
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) expect((await login('小王', 'Wrong-password-1')).statusCode).toBe(401);
    expect((await login('wang')).statusCode).toBe(429);
    expect((await login('小王')).statusCode).toBe(429);
  });

  it('停用用户：已登录的会话立即失效，且无法再登录；不能停用 / 降级最后一个管理员', async () => {
    const acc = await ctx.loginAs('user', 'member');
    const list = (await ctx.injectAs(ctx.adminToken, { url: '/api/users' })).json() as Array<{ id: string; username: string; version: number }>;
    const u = list.find((x) => x.username === 'member')!;
    expect((await ctx.injectAs(acc.token, { url: '/api/auth/me' })).statusCode).toBe(200);

    const off = await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/users/${u.id}`, payload: { version: u.version, active: false } });
    expect(off.statusCode).toBe(200);
    expect((await ctx.injectAs(acc.token, { url: '/api/auth/me' })).statusCode).toBe(401);
    expect((await login('member')).statusCode).toBe(403);

    const admin = list.find((x) => x.username === 'admin')!;
    const last = await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/users/${admin.id}`, payload: { version: admin.version, active: false } });
    expect(last.statusCode).toBe(409);
    expect(last.json().code).toBe('LAST_ADMIN');
    const demote = await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/users/${admin.id}`, payload: { version: admin.version, role: 'user' } });
    expect(demote.json().code).toBe('LAST_ADMIN');
  });

  it('改角色：该用户的所有会话立即下线（refresh 也失效），必须重新登录才拿到新角色的权限', async () => {
    const acc = await ctx.loginAs('user', 'member');
    const refreshToken = (await login('member', TEST_PASSWORD, { returnRefreshToken: true })).json().refreshToken as string;
    const list = (await ctx.injectAs(ctx.adminToken, { url: '/api/users' })).json() as Array<{ id: string; username: string; version: number }>;
    const u = list.find((x) => x.username === 'member')!;
    const res = await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/users/${u.id}`, payload: { version: u.version, role: 'admin' } });
    expect(res.statusCode).toBe(200);
    // 旧 token 立即失效（不是等 15 分钟过期）
    expect((await ctx.injectAs(acc.token, { url: '/api/auth/me' })).statusCode).toBe(401);
    // 旧 refresh 也不能换出新 token：会话已被撤销
    expect((await anon({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken } })).statusCode).toBe(401);
    const alive = (await sql(ctx.db, "SELECT COUNT(*) AS n FROM auth_session WHERE user_id = ? AND revoked_at IS NULL").get(u.id)) as { n: number };
    expect(alive.n).toBe(0);
    // 重新登录后是管理员
    expect((await login('member')).json().user.role).toBe('admin');
  });

  it('两个管理员同时互相降级：至少保留一个有效管理员', async () => {
    const second = await ctx.loginAs('admin', 'admin2');
    const list = (await ctx.injectAs(ctx.adminToken, { url: '/api/users' })).json() as Array<{ id: string; username: string; version: number }>;
    const a1 = list.find((x) => x.username === 'admin')!;
    const a2 = list.find((x) => x.username === 'admin2')!;
    const rs = await Promise.all([
      ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/users/${a2.id}`, payload: { version: a2.version, role: 'user' } }),
      ctx.injectAs(second.token, { method: 'PATCH', url: `/api/users/${a1.id}`, payload: { version: a1.version, role: 'user' } })
    ]);
    void rs;
    const admins = (await sql(ctx.db, "SELECT COUNT(*) AS n FROM app_user WHERE role='admin' AND active=1").get()) as { n: number };
    expect(admins.n).toBeGreaterThanOrEqual(1);
  });

  it('重置密码：旧密码作废、全部会话下线、新密码可登录；改自己的密码需原密码，并保留当前会话', async () => {
    const acc = await ctx.loginAs('user', 'member');
    const list = (await ctx.injectAs(ctx.adminToken, { url: '/api/users' })).json() as Array<{ id: string; username: string; version: number }>;
    const u = list.find((x) => x.username === 'member')!;
    const reset = await ctx.injectAs(ctx.adminToken, { method: 'POST', url: `/api/users/${u.id}/reset-password`, payload: { version: u.version, newPassword: 'NewPass123' } });
    expect(reset.statusCode).toBe(200);
    expect((await ctx.injectAs(acc.token, { url: '/api/auth/me' })).statusCode).toBe(401);
    expect((await login('member', TEST_PASSWORD)).statusCode).toBe(401);
    const again = await login('member', 'NewPass123');
    expect(again.statusCode).toBe(200);

    const tk = again.json().accessToken as string;
    const wrong = await ctx.injectAs(tk, { method: 'POST', url: '/api/auth/change-password', payload: { oldPassword: 'bad', newPassword: 'Another123' } });
    expect(wrong.statusCode).toBe(400);
    const ok = await ctx.injectAs(tk, { method: 'POST', url: '/api/auth/change-password', payload: { oldPassword: 'NewPass123', newPassword: 'Another123' } });
    expect(ok.statusCode).toBe(200);
    expect((await ctx.injectAs(tk, { url: '/api/auth/me' })).statusCode).toBe(200); // 当前会话保留
    expect((await login('member', 'Another123')).statusCode).toBe(200);
  });
});

describe('首个管理员引导', () => {
  it('用户表为空时用环境变量创建管理员；已有用户则不再创建（幂等）', async () => {
    const empty = await buildTestApp();
    try {
      // buildTestApp 已有管理员 admin：再次引导不应新增
      expect(await empty.services.auth.bootstrapAdmin('boss', 'Boss123456')).toBe(false);
      await sql(empty.db, 'DELETE FROM auth_session').run();
      await sql(empty.db, 'DELETE FROM audit_log').run();
      await sql(empty.db, 'DELETE FROM app_user').run();
      expect(await empty.services.auth.bootstrapAdmin('boss', 'Boss123456')).toBe(true);
      expect(await empty.services.auth.bootstrapAdmin('boss2', 'Boss123456')).toBe(false);
      const users = (await sql(empty.db, 'SELECT username, role FROM app_user').all()) as Array<{ username: string; role: string }>;
      expect(users).toEqual([{ username: 'boss', role: 'admin' }]);
      await expect(empty.services.auth.bootstrapAdmin('x', 'weak')).rejects.toThrow(/密码/);
    } finally {
      await empty.dispose();
    }
  });
});

describe('乐观锁（version）', () => {
  const mkAccount = async (name = '锁账户') =>
    (await ctx.app.inject({ method: 'POST', url: '/api/accounts', payload: { name, type: 'alipay', openedOn: '2000-01-01' } })).json() as { id: string; version: number };
  const patchAcc = (id: string, body: object) =>
    ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/accounts/${id}`, payload: body });

  it('响应里带 version，新建为 1，每次修改 +1', async () => {
    const a = await mkAccount();
    expect(a.version).toBe(1);
    const r = await patchAcc(a.id, { note: '改1', version: 1 });
    expect(r.statusCode).toBe(200);
    expect(r.json().version).toBe(2);
    expect((await patchAcc(a.id, { note: '改2', version: 2 })).json().version).toBe(3);
  });

  it('修改 / 归档 / 删除缺少 version：400（不允许绕过乐观锁）；版本过期：409 VERSION_CONFLICT，数据不变', async () => {
    const a = await mkAccount();
    expect((await patchAcc(a.id, { note: 'x' })).statusCode).toBe(400);
    expect((await ctx.injectAs(ctx.adminToken, { method: 'POST', url: `/api/accounts/${a.id}/archive`, payload: {} })).statusCode).toBe(400);

    expect((await patchAcc(a.id, { note: '先到', version: 1 })).statusCode).toBe(200);
    const stale = await patchAcc(a.id, { note: '后到（基于旧版本）', version: 1 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('VERSION_CONFLICT');
    expect(((await ctx.app.inject({ url: `/api/accounts/${a.id}` })).json() as { note: string }).note).toBe('先到');

    const tx = (await ctx.app.inject({ method: 'POST', url: '/api/transactions', payload: { occurredOn: '2026-03-01', type: 'income', amount: 100, accountId: a.id } })).json() as { id: string; version: number };
    expect((await ctx.injectAs(ctx.adminToken, { method: 'DELETE', url: `/api/transactions/${tx.id}` })).statusCode).toBe(400);
    expect((await ctx.injectAs(ctx.adminToken, { method: 'DELETE', url: `/api/transactions/${tx.id}?version=${tx.version + 5}` })).statusCode).toBe(409);
    expect((await ctx.injectAs(ctx.adminToken, { method: 'DELETE', url: `/api/transactions/${tx.id}?version=${tx.version}` })).statusCode).toBe(200);
  });

  it('两个请求带同一个 version 并发修改：恰好一个成功，另一个 409（不是后者悄悄覆盖前者）', async () => {
    const a = await mkAccount();
    const rs = await Promise.all(
      Array.from({ length: 6 }, (_, i) => patchAcc(a.id, { note: `并发${i}`, version: a.version }))
    );
    expect(rs.filter((r) => r.statusCode === 200).length).toBe(1);
    expect(rs.filter((r) => r.statusCode === 409).length).toBe(5);
    expect(rs.filter((r) => r.statusCode === 409).every((r) => r.json().code === 'VERSION_CONFLICT')).toBe(true);
    expect(((await ctx.app.inject({ url: `/api/accounts/${a.id}` })).json() as { version: number }).version).toBe(2);
  });

  it('流水编辑：并发两次基于同一 version 的编辑，只有一次生效，余额只反映成功的那次', async () => {
    const a = await mkAccount('流水锁账户');
    const tx = (await ctx.app.inject({ method: 'POST', url: '/api/transactions', payload: { occurredOn: '2026-03-01', type: 'income', amount: 100, accountId: a.id } })).json() as { id: string; version: number };
    const edit = (amount: number) =>
      ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/transactions/${tx.id}`, payload: { occurredOn: '2026-03-01', type: 'income', amount, accountId: a.id, version: tx.version } });
    const rs = await Promise.all([edit(200), edit(300), edit(400), edit(500)]);
    expect(rs.filter((r) => r.statusCode === 200).length).toBe(1);
    const winner = rs.find((r) => r.statusCode === 200)!.json() as { lines: Array<{ amount: number }> };
    const bal = ((await ctx.app.inject({ url: `/api/accounts/${a.id}` })).json() as { balance: number }).balance;
    expect(bal).toBe(winner.lines[0]!.amount);
  });

  it('项目 / 合同 / 批次 / 分类 / 往来单位的修改同样强制 version', async () => {
    const batch = (await ctx.app.inject({ method: 'POST', url: '/api/batches', payload: { batchNo: 7 } })).json() as { id: string; version: number };
    expect((await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/batches/${batch.id}`, payload: { batchNo: 7, note: 'x' } })).statusCode).toBe(400);
    expect((await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/batches/${batch.id}`, payload: { batchNo: 7, note: 'x', version: 99 } })).statusCode).toBe(409);
    expect((await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/batches/${batch.id}`, payload: { batchNo: 7, note: 'x', version: batch.version } })).statusCode).toBe(200);

    const cp = (await ctx.app.inject({ method: 'POST', url: '/api/counterparties', payload: { name: '锁往来' } })).json() as { id: string; version: number };
    expect((await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/counterparties/${cp.id}`, payload: { name: '锁往来2' } })).statusCode).toBe(400);
    expect((await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/counterparties/${cp.id}`, payload: { name: '锁往来2', version: cp.version + 3 } })).statusCode).toBe(409);
    expect((await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/counterparties/${cp.id}`, payload: { name: '锁往来2', version: cp.version } })).statusCode).toBe(200);

    const cat = (await ctx.app.inject({ method: 'POST', url: '/api/categories', payload: { name: '锁分类', kind: 'expense' } })).json() as { id: string; version: number };
    expect((await ctx.injectAs(ctx.adminToken, { method: 'DELETE', url: `/api/categories/${cat.id}` })).statusCode).toBe(400);
    expect((await ctx.injectAs(ctx.adminToken, { method: 'DELETE', url: `/api/categories/${cat.id}?version=${cat.version + 1}` })).statusCode).toBe(409);
    expect((await ctx.injectAs(ctx.adminToken, { method: 'DELETE', url: `/api/categories/${cat.id}?version=${cat.version}` })).statusCode).toBe(200);
  });

  it('项目：基于旧 version 的编辑 409；批量重算任一项目 version 过期则整批回滚', async () => {
    const mk = async (name: string) =>
      (await ctx.app.inject({ method: 'POST', url: '/api/projects', payload: { region: '天水', name, contractPrice: 100, qxReceived: 80, qxSubcontractFee: 40, chenPei: 5, qxProfit: 35 } })).json() as { id: string; version: number };
    const p1 = await mk('锁项目1');
    const p2 = await mk('锁项目2');
    const body = { region: '天水', name: '锁项目1改', contractPrice: 100, qxReceived: 80, qxSubcontractFee: 40, chenPei: 5, qxProfit: 35, paidSubcontractor: false, paidChenPei: false };
    expect((await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/projects/${p1.id}`, payload: { ...body, version: p1.version } })).statusCode).toBe(200);
    expect((await ctx.injectAs(ctx.adminToken, { method: 'PATCH', url: `/api/projects/${p1.id}`, payload: { ...body, version: p1.version } })).json().code).toBe('VERSION_CONFLICT');

    const item = (p: { id: string; version: number }, v = p.version) => ({ id: p.id, version: v, qxReceived: 1, qxSubcontractFee: 1, chenPei: 1, qxProfit: 1 });
    const bad = await ctx.injectAs(ctx.adminToken, { method: 'POST', url: '/api/projects/batch-recalc', payload: { items: [item(p2), item(p1, 1)] } });
    expect(bad.statusCode).toBe(409);
    // 整批回滚：p2 的金额没有被改
    expect(((await ctx.app.inject({ url: `/api/projects/${p2.id}` })).json() as { qxReceived: number }).qxReceived).toBe(80);
  });

  it('存档：任一批次 version 过期则整体 409，都不存档', async () => {
    const b1 = (await ctx.app.inject({ method: 'POST', url: '/api/batches', payload: { batchNo: 21 } })).json() as { id: string; version: number };
    const b2 = (await ctx.app.inject({ method: 'POST', url: '/api/batches', payload: { batchNo: 22 } })).json() as { id: string; version: number };
    const res = await ctx.injectAs(ctx.adminToken, { method: 'POST', url: '/api/batches/seal', payload: { batches: [{ id: b1.id, version: b1.version }, { id: b2.id, version: 99 }] } });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('VERSION_CONFLICT');
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM batch WHERE sealed_at IS NOT NULL').get()).toEqual({ n: 0 });
    expect((await ctx.injectAs(ctx.adminToken, { method: 'POST', url: '/api/batches/seal', payload: { batches: [{ id: b1.id, version: b1.version }, { id: b2.id, version: b2.version }] } })).statusCode).toBe(200);
  });
});
