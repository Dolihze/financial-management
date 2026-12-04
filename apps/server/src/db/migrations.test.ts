import { afterEach, describe, expect, it } from 'vitest';
import {
  assertCompatible,
  describeDatabaseError,
  IncompatibleDatabaseError,
  redactUrl,
  runMigrations,
  toPgSql
} from './database';
import { migrations } from './migrations';
import { createTestDb, type TestDb } from '../testing/pg';

const NOW = '2026-01-01T00:00:00Z';
let t: TestDb | undefined;

afterEach(async () => {
  await t?.dispose();
  t = undefined;
});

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
      'account', 'app_user', 'audit_log', 'auth_session', 'batch', 'batch_attachment', 'category', 'contract', 'counterparty',
      'import_batch', 'project', 'project_posting', 'region', 'schema_migrations', 'tx', 'tx_attachment', 'tx_line'
    ]);
  });

  it('v2 从 v1 升级：已有审计与业务数据不丢，审计新增的操作人列取默认空串', async () => {
    t = await createTestDb({ migrate: false });
    const { db } = t;
    // 手工只执行 v1（模拟第一期的已有库），写入数据后再升级
    const v1 = migrations.find((m) => m.version === 1)!;
    await db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    await db.exec(v1.sql);
    await db.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?)', v1.name, NOW);
    await db.run(`INSERT INTO account (id,name,type,opening_balance,created_at,updated_at,device_id) VALUES ('a1','现金','cash',100,?,?,'dev-old')`, NOW, NOW);
    await db.run(`INSERT INTO audit_log (id,entity,entity_id,action,device_id,created_at) VALUES ('l1','account','a1','create','dev-old',?)`, NOW);

    await runMigrations(db);

    expect(await db.get('SELECT MAX(version) AS v FROM schema_migrations')).toEqual({ v: Math.max(...migrations.map((m) => m.version)) });
    expect(await db.get("SELECT name, opening_balance, device_id FROM account WHERE id = 'a1'")).toEqual({ name: '现金', opening_balance: 100, device_id: 'dev-old' });
    expect(await db.get("SELECT device_id, actor_id, actor_name FROM audit_log WHERE id = 'l1'")).toEqual({ device_id: 'dev-old', actor_id: '', actor_name: '' });
    expect(await db.get('SELECT COUNT(*) AS n FROM app_user')).toEqual({ n: 0 });
  });

  it('v3 从 v2 升级：已有登录会话不丢，新增的设备标识列取默认空串（未知设备）', async () => {
    t = await createTestDb({ migrate: false });
    const { db } = t;
    await db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const m of migrations.filter((x) => x.version <= 2)) {
      await db.exec(m.sql);
      await db.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', m.version, m.name, NOW);
    }
    await db.run(`INSERT INTO app_user (id,username,display_name,role,password_hash,created_at,updated_at) VALUES ('u1','alice','alice','admin','h',?,?)`, NOW, NOW);
    await db.run(`INSERT INTO auth_session (id,user_id,refresh_hash,created_at,last_used_at,expires_at) VALUES ('s1','u1','hh',?,?,?)`, NOW, NOW, NOW);

    await runMigrations(db);

    expect(await db.get('SELECT MAX(version) AS v FROM schema_migrations')).toEqual({ v: Math.max(...migrations.map((m) => m.version)) });
    expect(await db.get("SELECT user_id, refresh_hash, device_id FROM auth_session WHERE id = 's1'")).toEqual({ user_id: 'u1', refresh_hash: 'hh', device_id: '' });
  });

  it('v4 从 v3 升级：已有重名的用户名自动改名消除重复（保留最早的），之后用户名不区分大小写唯一', async () => {
    t = await createTestDb({ migrate: false });
    const { db } = t;
    await db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const m of migrations.filter((x) => x.version <= 3)) {
      await db.exec(m.sql);
      await db.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', m.version, m.name, NOW);
    }
    const user = (id: string, username: string, display: string, at: string) =>
      db.run(`INSERT INTO app_user (id,username,display_name,role,password_hash,created_at,updated_at) VALUES (?,?,?,'user','h',?,?)`, id, username, display, at, at);
    await user('u1', 'a1', '张三', '2026-01-01T00:00:00.000Z');
    await user('u2', 'a2', '张三', '2026-01-02T00:00:00.000Z');
    await user('u3', 'a3', '张三', '2026-01-03T00:00:00.000Z');
    await user('u4', 'a4', '张三_a2', '2026-01-04T00:00:00.000Z'); // 恰好占用了 u2 改名后的结果
    await user('u5', 'a5', '李四', '2026-01-05T00:00:00.000Z');

    await runMigrations(db);

    const rows = await db.all<{ id: string; display_name: string }>('SELECT id, display_name FROM app_user ORDER BY seq');
    expect(rows[0]).toEqual({ id: 'u1', display_name: '张三' });
    expect(rows[1]).toEqual({ id: 'u2', display_name: '张三_a2' });
    expect(rows[2]).toEqual({ id: 'u3', display_name: '张三_a3' });
    expect(rows[3]).toEqual({ id: 'u4', display_name: '张三_a2_4' }); // 与 u2 改名结果撞了，追加序号
    expect(rows[4]).toEqual({ id: 'u5', display_name: '李四' });
    expect(new Set(rows.map((r) => r.display_name.toLowerCase())).size).toBe(rows.length);
    await user('u7', 'a7', 'Bob', NOW);
    await expect(user('u8', 'a8', 'bob', NOW)).rejects.toThrow(/unique|duplicate/i);
  });

  it('用户名不区分大小写唯一；角色只允许 admin / user；refresh 哈希唯一', async () => {
    t = await createTestDb();
    const { db } = t;
    const user = (id: string, name: string, role = 'admin') =>
      db.run(
        `INSERT INTO app_user (id,username,display_name,role,password_hash,created_at,updated_at) VALUES (?,?,?,?,'h',?,?)`,
        id, name, name, role, NOW, NOW
      );
    await user('u1', 'Alice');
    await expect(user('u2', 'alice')).rejects.toThrow(/unique|duplicate/i);
    await expect(user('u3', 'bob', 'cashier')).rejects.toThrow();
    const session = (id: string, hash: string) =>
      db.run(`INSERT INTO auth_session (id,user_id,refresh_hash,created_at,last_used_at,expires_at) VALUES (?, 'u1', ?, ?, ?, ?)`, id, hash, NOW, NOW, NOW);
    await session('s1', 'hh');
    await expect(session('s2', 'hh')).rejects.toThrow(/unique|duplicate/i);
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
