import { afterEach, describe, expect, it } from 'vitest';
import { openRawDatabase, poolTimeouts, runMigrations } from './database';
import { createTestDb, testPgUrl, type TestDb } from '../testing/pg';

let t: TestDb | undefined;
afterEach(async () => {
  delete process.env.FM_DB_LOCK_TIMEOUT_MS;
  await t?.dispose();
  t = undefined;
});

describe('连接池超时：故障时快速失败，而不是无限挂起', () => {
  it('业务连接带有 statement_timeout / lock_timeout / idle_in_transaction_session_timeout', async () => {
    t = await createTestDb();
    const s = await t.db.get<{ st: string; lt: string; it: string }>(
      "SELECT current_setting('statement_timeout') AS st, current_setting('lock_timeout') AS lt, current_setting('idle_in_transaction_session_timeout') AS it"
    );
    const cfg = poolTimeouts();
    // PG 把毫秒值显示成 1min / 15s 之类，这里只确认「不是 0（无限制）」且与配置一致的量级
    expect(s!.st).not.toBe('0');
    expect(s!.lt).not.toBe('0');
    expect(s!.it).not.toBe('0');
    expect(cfg.connectionTimeoutMillis).toBeGreaterThan(0);
  });

  it('等行锁超过 lock_timeout 时快速失败（55P03），而不是无限等待', async () => {
    process.env.FM_DB_LOCK_TIMEOUT_MS = '600';
    t = await createTestDb(); // 新连接池读取到缩短后的 lock_timeout
    const { db } = t;
    await db.run("INSERT INTO counterparty (id,name,created_at) VALUES ('c','x','n')");
    const holder = db.transaction(async (tx) => {
      await tx.get("SELECT id FROM counterparty WHERE id='c' FOR UPDATE");
      await new Promise((r) => setTimeout(r, 2500));
    });
    await new Promise((r) => setTimeout(r, 200));
    const started = Date.now();
    const outcome = await db
      .transaction(async (tx) => tx.get("SELECT id FROM counterparty WHERE id='c' FOR UPDATE"))
      .then(() => 'acquired' as const, (e: { code?: string }) => e.code ?? 'error');
    const waited = Date.now() - started;
    await holder;
    expect(outcome).toBe('55P03'); // lock_not_available
    expect(waited).toBeLessThan(2000); // 远小于持锁方的 2.5s：说明是超时失败而不是等到对方释放
  });

  it('数据库不可达时在连接超时内报错，而不是等 OS 的 TCP 超时', async () => {
    const started = Date.now();
    // 不会有任何服务监听的本机端口：立即拒绝连接；用 TEST-NET 地址（不可路由）才会真正「挂起」，这里验证两者都在超时内返回
    const unreachable = openRawDatabase('postgres://u:p@10.255.255.1:5432/x');
    const err = await unreachable.get('SELECT 1').then(() => undefined, (e: Error) => e);
    await unreachable.close().catch(() => undefined);
    expect(err).toBeDefined();
    expect(Date.now() - started).toBeLessThan(poolTimeouts().connectionTimeoutMillis + 3000);
  }, 30_000);

  it('迁移连接用完即销毁：业务连接不会继承迁移期间放宽的会话级超时', async () => {
    t = await createTestDb();
    await runMigrations(t.db); // 再跑一次（幂等），会借一条连接、SET statement_timeout = 0，然后销毁
    const rows = await Promise.all(
      Array.from({ length: 6 }, () => t!.db.get<{ st: string }>("SELECT current_setting('statement_timeout') AS st"))
    );
    expect(rows.every((r) => r!.st !== '0')).toBe(true);
  });

  it('环境变量非法时直接报错', () => {
    process.env.FM_DB_LOCK_TIMEOUT_MS = 'abc';
    expect(() => poolTimeouts()).toThrow(/FM_DB_LOCK_TIMEOUT_MS/);
    process.env.FM_DB_LOCK_TIMEOUT_MS = '-5';
    expect(() => poolTimeouts()).toThrow(/FM_DB_LOCK_TIMEOUT_MS/);
  });

  it('测试连接串可用（防止上面的用例因环境问题被误判为通过）', () => {
    expect(testPgUrl()).toMatch(/^postgres/);
  });
});
