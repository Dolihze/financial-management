import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertCompatible,
  describeDatabaseError,
  IncompatibleDatabaseError,
  redactUrl,
  runMigrations,
  toPgSql
} from './database';
import { migrations } from './migrations';
import { createTestDb, stopTestPg, type TestDb } from '../testing/pg';

const NOW = '2026-01-01T00:00:00Z';
let t: TestDb | undefined;

beforeAll(async () => {
  // 预热：第一次会启动嵌入式 PG（约几秒）
  const warm = await createTestDb();
  await warm.dispose();
}, 120_000);
afterEach(async () => {
  await t?.dispose();
  t = undefined;
});
afterAll(stopTestPg);

describe('toPgSql 占位符转换', () => {
  it('? 依次换成 $1、$2…，字符串字面量里的 ? 保持不变', () => {
    expect(toPgSql('SELECT * FROM a WHERE x = ? AND y = ?')).toBe('SELECT * FROM a WHERE x = $1 AND y = $2');
    expect(toPgSql("SELECT '?' AS q, ? AS v")).toBe("SELECT '?' AS q, $1 AS v");
    expect(toPgSql("SELECT 'it''s ?' AS q, ? AS v")).toBe("SELECT 'it''s ?' AS q, $1 AS v");
  });
});

describe('数据层', () => {
  it('bigint / SUM 返回 JS number，不是字符串（金额整数分约定）', async () => {
    t = await createTestDb();
    const row = await t!.db.get<{ s: number; c: number; big: number }>(
      'SELECT SUM(x)::bigint AS s, COUNT(*) AS c, 9007199254740 AS big FROM generate_series(1, 3) x'
    );
    expect(row).toEqual({ s: 6, c: 3, big: 9007199254740 });
    expect(typeof row!.s).toBe('number');
  });

  it('事务：正常提交；抛错整体回滚；run 返回受影响行数', async () => {
    t = await createTestDb();
    const { db } = t;
    await db.transaction(async (tx) => {
      await tx.run(`INSERT INTO counterparty (id,name,created_at) VALUES (?,?,?)`, 'c1', '甲', NOW);
    });
    expect(await db.get('SELECT 1 AS x FROM counterparty WHERE id = ?', 'c1')).toEqual({ x: 1 });

    await expect(
      db.transaction(async (tx) => {
        await tx.run(`INSERT INTO counterparty (id,name,created_at) VALUES (?,?,?)`, 'c2', '乙', NOW);
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(await db.get('SELECT 1 AS x FROM counterparty WHERE id = ?', 'c2')).toBeUndefined();

    expect(await db.run('UPDATE counterparty SET archived = 1 WHERE id = ?', 'c1')).toEqual({ changes: 1 });
    expect(await db.run('UPDATE counterparty SET archived = 1 WHERE id = ?', 'nope')).toEqual({ changes: 0 });
  });

  it('嵌套事务用保存点：内层失败只回滚内层，外层可继续提交', async () => {
    t = await createTestDb();
    const { db } = t;
    await db.transaction(async (tx) => {
      await tx.run(`INSERT INTO counterparty (id,name,created_at) VALUES (?,?,?)`, 'o1', '外层', NOW);
      await expect(
        tx.transaction(async (inner) => {
          await inner.run(`INSERT INTO counterparty (id,name,created_at) VALUES (?,?,?)`, 'i1', '内层', NOW);
          throw new Error('inner fail');
        })
      ).rejects.toThrow('inner fail');
    });
    expect(await db.get('SELECT 1 AS x FROM counterparty WHERE id = ?', 'o1')).toEqual({ x: 1 });
    expect(await db.get('SELECT 1 AS x FROM counterparty WHERE id = ?', 'i1')).toBeUndefined();
  });

  it('并发事务互不串扰：同时开多个事务各自提交/回滚', async () => {
    t = await createTestDb();
    const { db } = t;
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        db.transaction(async (tx) => {
          await tx.run(`INSERT INTO counterparty (id,name,created_at) VALUES (?,?,?)`, `p${i}`, `并发${i}`, NOW);
          if (i % 2 === 1) throw new Error('odd');
        }).catch(() => undefined)
      )
    );
    const rows = await db.all<{ id: string }>("SELECT id FROM counterparty WHERE id LIKE 'p%' ORDER BY id");
    expect(rows.map((r) => r.id)).toEqual(['p0', 'p2', 'p4', 'p6']);
  });
});

describe('PostgreSQL 初始 schema', () => {
  it('从空库迁移到最新版本，重复执行幂等，版本记录与迁移数一致', async () => {
    t = await createTestDb();
    const latest = Math.max(...migrations.map((m) => m.version));
    expect(await t!.db.get('SELECT MAX(version) AS v, COUNT(*) AS n FROM schema_migrations')).toEqual({ v: latest, n: migrations.length });
    await runMigrations(t!.db);
    expect(await t!.db.get('SELECT COUNT(*) AS n FROM schema_migrations')).toEqual({ n: migrations.length });
  });

  it('建出全部业务表', async () => {
    t = await createTestDb();
    const rows = await t!.db.all<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name"
    );
    expect(rows.map((r) => r.table_name)).toEqual([
      'account', 'audit_log', 'batch', 'batch_attachment', 'category', 'contract', 'counterparty',
      'import_batch', 'project', 'project_posting', 'region', 'schema_migrations', 'tx', 'tx_attachment', 'tx_line'
    ]);
  });

  it('内置往来单位：上海院、王荣霞、博越、锐辰、陈沛，按顺序、均为内置', async () => {
    t = await createTestDb();
    const rows = await t!.db.all<{ name: string; builtin: number; sort_order: number }>(
      'SELECT name, builtin, sort_order FROM counterparty ORDER BY sort_order'
    );
    expect(rows).toEqual([
      { name: '上海院', builtin: 1, sort_order: 1 },
      { name: '王荣霞', builtin: 1, sort_order: 2 },
      { name: '博越', builtin: 1, sort_order: 3 },
      { name: '锐辰', builtin: 1, sort_order: 4 },
      { name: '陈沛', builtin: 1, sort_order: 5 }
    ]);
  });

  it('项目 sh_paid 等标志默认 0 且只允许 0/1；金额列默认 0 且为 number', async () => {
    t = await createTestDb();
    const { db } = t;
    await db.run(`INSERT INTO project (id,contract_no,name,archived,created_at,updated_at,device_id) VALUES ('p1','','甲',0,?,?,'d')`, NOW, NOW);
    expect(await db.get('SELECT sh_paid, paid_subcontractor, paid_chen_pei, contract_id, note, area, qx_received, version FROM project')).toEqual({
      sh_paid: 0, paid_subcontractor: 0, paid_chen_pei: 0, contract_id: null, note: '', area: '甘肃电信', qx_received: 0, version: 1
    });
    for (const col of ['sh_paid', 'paid_subcontractor', 'paid_chen_pei']) {
      await expect(db.run(`UPDATE project SET ${col} = 2 WHERE id = 'p1'`)).rejects.toThrow();
    }
  });

  it('项目名称 / 合同编号 / 批次（区域内）仅在未归档记录中唯一', async () => {
    t = await createTestDb();
    const { db } = t;
    const proj = (id: string, name: string, archived: number) =>
      db.run(`INSERT INTO project (id,contract_no,name,archived,created_at,updated_at,device_id) VALUES (?,'',?,?,?,?,'d')`, id, name, archived, NOW, NOW);
    await proj('p1', '甲', 0);
    await expect(proj('p2', '甲', 0)).rejects.toThrow(/unique|duplicate/i);
    await proj('p3', '甲', 1);

    const contract = (id: string, no: string, archived: number) =>
      db.run(`INSERT INTO contract (id,contract_no,archived,created_at,updated_at,device_id) VALUES (?,?,?,?,?,'d')`, id, no, archived, NOW, NOW);
    await contract('c1', 'HT-1', 0);
    await expect(contract('c2', 'HT-1', 0)).rejects.toThrow(/unique|duplicate/i);
    await contract('c3', 'HT-1', 1);

    const batch = (id: string, area: string, no: number, archived: number) =>
      db.run(`INSERT INTO batch (id,area,batch_no,archived,created_at,updated_at,device_id) VALUES (?,?,?,?,?,?,'d')`, id, area, no, archived, NOW, NOW);
    await batch('b1', '甘肃电信', 1, 0);
    await expect(batch('b2', '甘肃电信', 1, 0)).rejects.toThrow(/unique|duplicate/i);
    await batch('b3', '安徽铁通', 1, 0); // 不同区域同号不冲突
    await batch('b4', '甘肃电信', 1, 1);
  });

  it('seq 自增列保证 created_at 相同时的稳定插入顺序（替代 SQLite 的 rowid）', async () => {
    t = await createTestDb();
    const { db } = t;
    for (const id of ['a', 'b', 'c']) {
      await db.run(`INSERT INTO region (id,area,name,created_at) VALUES (?,?,?,?)`, id, '甘肃电信', `地市${id}`, NOW);
    }
    const rows = await db.all<{ id: string }>('SELECT id FROM region ORDER BY created_at DESC, seq DESC');
    expect(rows.map((r) => r.id)).toEqual(['c', 'b', 'a']);
  });

  it('外键生效：流水分录必须指向存在的账户', async () => {
    t = await createTestDb();
    await expect(t!.db.run(`INSERT INTO tx_line (id,tx_id,account_id,amount) VALUES ('l','nope','nope',1)`)).rejects.toThrow(/foreign key/i);
  });
});

describe('版本兼容检查', () => {
  it('库里有当前程序不认识的迁移版本：拒绝启动并抛出 IncompatibleDatabaseError，不修改数据', async () => {
    t = await createTestDb();
    await t!.db.run(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (999, 'future', ?)`, NOW);
    await expect(assertCompatible(t!.db)).rejects.toBeInstanceOf(IncompatibleDatabaseError);
    await expect(runMigrations(t!.db)).rejects.toBeInstanceOf(IncompatibleDatabaseError);
    expect(await t!.db.get('SELECT COUNT(*) AS n FROM schema_migrations')).toEqual({ n: migrations.length + 1 });
  });

  it('错误提示不泄露连接串里的密码', () => {
    expect(redactUrl('postgres://u:secret@h:5432/db')).not.toContain('secret');
    const msg = describeDatabaseError(new IncompatibleDatabaseError('x', [1, 9], [1]), 'postgres://u:secret@h:5432/db');
    expect(msg).not.toContain('secret');
    expect(msg).toContain('程序没有修改其中的数据');
  });
});
