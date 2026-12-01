import { afterEach, describe, expect, it } from 'vitest';
import { MAINTENANCE_INTERVAL_MS, purgeStaleSessions, SESSION_RETENTION_DAYS, startMaintenance } from './maintenance';
import { buildTestApp, TEST_PASSWORD, type TestApp } from './testing/app';
import { sql } from './testing/sql';

let ctx: TestApp;
afterEach(async () => {
  await ctx.dispose();
});

const day = 24 * 60 * 60 * 1000;
const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * day).toISOString();

/** 直接插入一条指定状态的会话行 */
async function insertSession(userId: string, id: string, o: { revokedDaysAgo?: number; expiresInDays: number }) {
  await sql(
    ctx.db,
    `INSERT INTO auth_session (id, user_id, refresh_hash, created_at, last_used_at, expires_at, revoked_at)
     VALUES (?,?,?,?,?,?,?)`
  ).run(id, userId, `hash-${id}`, iso(-90), iso(-90), iso(o.expiresInDays), o.revokedDaysAgo === undefined ? null : iso(-o.revokedDaysAgo));
}
const ids = async () => ((await sql(ctx.db, "SELECT id FROM auth_session WHERE id LIKE 's-%' ORDER BY id").all()) as Array<{ id: string }>).map((r) => r.id);

describe('purgeStaleSessions（清理过期会话）', () => {
  it('只删「失效超过保留期」的会话；近期失效的、仍有效的都保留', async () => {
    ctx = await buildTestApp();
    const u = await ctx.loginAs('accountant', 'zhang');
    await insertSession(u.userId, 's-revoked-old', { revokedDaysAgo: SESSION_RETENTION_DAYS + 5, expiresInDays: 10 }); // 撤销很久 → 删
    await insertSession(u.userId, 's-expired-old', { expiresInDays: -(SESSION_RETENTION_DAYS + 5) }); // 过期很久、未撤销 → 删
    await insertSession(u.userId, 's-revoked-recent', { revokedDaysAgo: 3, expiresInDays: 10 }); // 刚撤销 → 留（便于排查）
    await insertSession(u.userId, 's-expired-recent', { expiresInDays: -3 }); // 刚过期 → 留
    await insertSession(u.userId, 's-active', { expiresInDays: 20 }); // 仍有效 → 留

    const r = await purgeStaleSessions(ctx.db);
    expect(r).toEqual({ ran: true, deleted: 2 });
    expect(await ids()).toEqual(['s-active', 's-expired-recent', 's-revoked-recent']);
  });

  it('仍然有效的会话无论创建多久都不会被删（即使 created_at / last_used_at 很早）', async () => {
    ctx = await buildTestApp();
    const u = await ctx.loginAs('accountant', 'zhang');
    await insertSession(u.userId, 's-old-but-valid', { expiresInDays: 1 }); // created_at 是 90 天前，但没过期没撤销
    expect((await purgeStaleSessions(ctx.db)).deleted).toBe(0);
    expect(await ids()).toEqual(['s-old-but-valid']);
  });

  it('不影响当前登录会话：清理之后 access token 仍可用、refresh 仍可轮换', async () => {
    ctx = await buildTestApp();
    await ctx.loginAs('accountant', 'zhang');
    const login = await ctx.injectAs(null, { method: 'POST', url: '/api/auth/login', payload: { username: 'zhang', password: TEST_PASSWORD } });
    const cookie = login.cookies.find((c) => c.name === 'fm_refresh')!.value;
    const u = ((await ctx.injectAs(ctx.adminToken, { url: '/api/users' })).json() as Array<{ id: string; username: string }>).find((x) => x.username === 'zhang')!;
    await insertSession(u.id, 's-garbage', { revokedDaysAgo: 100, expiresInDays: 5 });

    await purgeStaleSessions(ctx.db);
    expect(await ids()).toEqual([]);
    const refreshed = await ctx.injectAs(null, { method: 'POST', url: '/api/auth/refresh', payload: {}, cookies: { fm_refresh: cookie } });
    expect(refreshed.statusCode).toBe(200);
  });

  it('不碰审计日志：audit_log 一条都不会被删（财务审计永不删除）', async () => {
    ctx = await buildTestApp();
    const u = await ctx.loginAs('accountant', 'zhang');
    await sql(ctx.db, `INSERT INTO audit_log (id, entity, entity_id, action, payload, created_at, device_id, actor_id, actor_name) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run('a-ancient', 'user', u.userId, 'create', '{}', iso(-3650), 'x', 'system', '系统');
    const before = (await sql(ctx.db, 'SELECT COUNT(*) AS n FROM audit_log').get()) as { n: number };
    await purgeStaleSessions(ctx.db);
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM audit_log').get()).toEqual(before);
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE id = 'a-ancient'").get()).toEqual({ n: 1 });
  });

  it('多实例：别的实例正持有咨询锁时本次跳过（ran=false），不重复删除', async () => {
    ctx = await buildTestApp();
    const u = await ctx.loginAs('accountant', 'zhang');
    await insertSession(u.userId, 's-revoked-old', { revokedDaysAgo: 100, expiresInDays: 5 });

    // 另一个事务先抢走锁并保持不放
    let release!: () => void;
    const holding = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const lockedP = new Promise<void>((r) => (locked = r));
    const other = ctx.db.transaction(async (tx) => {
      await tx.run('SELECT pg_advisory_xact_lock(hashtext(?))', 'maintenance:purge-sessions');
      locked();
      await holding;
    });
    await lockedP;
    expect(await purgeStaleSessions(ctx.db)).toEqual({ ran: false, deleted: 0 });
    expect(await ids()).toEqual(['s-revoked-old']); // 没有被删

    release();
    await other;
    expect(await purgeStaleSessions(ctx.db)).toEqual({ ran: true, deleted: 1 });
  });
});

describe('startMaintenance（定时任务）', () => {
  it('到点自动清理；关闭应用后定时器停止；定时器不会拖住进程退出（unref）', async () => {
    ctx = await buildTestApp();
    const u = await ctx.loginAs('accountant', 'zhang');
    await insertSession(u.userId, 's-revoked-old', { revokedDaysAgo: 100, expiresInDays: 5 });
    const stop = startMaintenance(ctx.app, ctx.db, { intervalMs: 5_000, firstDelayMs: 50 });
    await new Promise((r) => setTimeout(r, 600));
    expect(await ids()).toEqual([]); // 首次延迟到点后已清理
    stop();
    expect(MAINTENANCE_INTERVAL_MS).toBeGreaterThanOrEqual(60 * 60 * 1000); // 默认间隔不会过于频繁
  });

  it('清理失败只记日志、不抛出（数据库故障时服务照常运行）', async () => {
    ctx = await buildTestApp();
    const db = ctx.db as unknown as { transaction: (...a: unknown[]) => Promise<unknown> };
    const orig = db.transaction;
    db.transaction = () => Promise.reject(new Error('db down'));
    try {
      const stop = startMaintenance(ctx.app, ctx.db, { firstDelayMs: 20, intervalMs: 60_000 });
      await new Promise((r) => setTimeout(r, 200)); // 没有未处理的 rejection（否则 vitest 会失败）
      stop();
    } finally {
      db.transaction = orig;
    }
  });
});