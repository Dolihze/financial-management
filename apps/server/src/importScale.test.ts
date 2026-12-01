import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SYSTEM_ACTOR } from './auth/actor';
import type { Db, Queryable } from './db/database';
import { ProjectService } from './services/projectService';
import { createTestDb, type TestDb } from './testing/pg';

/**
 * 项目导入的「锁内校验」必须与行数无关：持有全局咨询锁和事务连接期间，查库次数是固定的，
 * 而不是每行好几次（几千行的导入在网络数据库上会持锁很久，阻塞所有项目导入和对应项目行的修改）。
 */
let t: TestDb;
beforeEach(async () => {
  t = await createTestDb();
});
afterEach(async () => {
  await t.dispose();
});

/** 包装 Db：统计 `transaction` 回调内通过 tx 执行的 SQL 条数（只统计事务内，即持锁期间的查询） */
function countInTransaction(db: Db): { db: Db; counter: { n: number; sqls: string[] } } {
  const counter = { n: 0, sqls: [] as string[] };
  const wrap = <Q extends Queryable>(q: Q): Q => {
    const count = (sql: string) => {
      counter.n += 1;
      counter.sqls.push(sql.replace(/\s+/g, ' ').trim().slice(0, 80));
    };
    return {
      ...q,
      get: (sql: string, ...p: unknown[]) => (count(sql), q.get(sql, ...p)),
      all: (sql: string, ...p: unknown[]) => (count(sql), q.all(sql, ...p)),
      run: (sql: string, ...p: unknown[]) => (count(sql), q.run(sql, ...p)),
      exec: (sql: string) => (count(sql), q.exec(sql))
    } as Q;
  };
  const wrapped: Db = {
    ...db,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx) as never))
  };
  return { db: wrapped, counter };
}

async function xlsx(n: number, prefix: string): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('s');
  ws.addRow(['合同编号', '批次', '地市', '项目名称', '合同价']);
  for (let i = 0; i < n; i++) {
    // 每 5 行共用一个合同，批次在 1~3 之间轮换：既覆盖「已有 / 新合同」也覆盖批次查找
    ws.addRow([`${prefix}-HT-${Math.floor(i / 5)}`, (i % 3) + 1, '天水', `${prefix}项目${i}`, 1000 + i]);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** 导入校验阶段（锁内）发出的查询条数：只统计 `validateAgainstDb` 里的 SELECT，不含后面按行的写入 */
const validationQueries = (sqls: string[]) =>
  sqls.filter((s) => /^SELECT/i.test(s) && !/pg_advisory/i.test(s) && !/FOR UPDATE/i.test(s) && /project|contract|batch|posting/i.test(s));

describe('项目导入：锁内校验的查库条数与行数无关', () => {
  it('导入 5 行与 300 行，锁内校验阶段的 SELECT 条数一样（固定个位数），而不是随行数增长', async () => {
    const small = countInTransaction(t.db);
    await new ProjectService(small.db).commit(SYSTEM_ACTOR, await xlsx(5, 'S'), 's.xlsx');
    const big = countInTransaction(t.db);
    await new ProjectService(big.db).commit(SYSTEM_ACTOR, await xlsx(300, 'B'), 'b.xlsx');

    const smallQ = validationQueries(small.counter.sqls);
    const bigQ = validationQueries(big.counter.sqls);
    // 写入阶段会为每个新合同 / 批次各查一次（只在需要新建时），这是写路径本身，不是校验；这里只比较校验类查询
    const batchedOnly = (qs: string[]) => qs.filter((s) => /ANY\(|unnest|WHERE name = ANY|IN \(SELECT/i.test(s) || /^SELECT id FROM project WHERE id = ANY/i.test(s));
    expect(batchedOnly(bigQ).length).toBe(batchedOnly(smallQ).length);
    // 校验阶段的批量查询条数是个位数
    expect(batchedOnly(bigQ).length).toBeLessThanOrEqual(8);
    // 校验里不再出现按单个项目名称逐行查询的 SQL
    expect(big.counter.sqls.filter((s) => /^SELECT area FROM project WHERE name = \$?\?/i.test(s) || /WHERE name = \? AND archived = 0$/i.test(s))).toEqual([]);

    expect(await t.db.get('SELECT COUNT(*) AS n FROM project')).toEqual({ n: 305 });
  }, 60_000);

  it('批量校验后的结果与逐行校验一致：重复项目名、区域冲突、存档批次、没合同却已收款，都仍按行报错', async () => {
    const svc = new ProjectService(t.db);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('s');
    ws.addRow(['合同编号', '批次', '地市', '项目名称', '合同价', '企信收到钱', '区域']);
    ws.addRow(['', '', '天水', '没合同却已收款', 100, '是', '甘肃电信']); // 第 2 行：未结算却「是」
    ws.addRow(['HT-X', '2009年', '合肥', '安徽项目', 100, '', '安徽铁通']); // 第 3 行：安徽新合同带年份：合法
    ws.addRow(['HT-X', '第3批', '合肥', '安徽项目2', 100, '', '甘肃电信']); // 第 4 行：同一新合同区域不一致（第 3 行是安徽铁通）
    ws.addRow(['HT-Y', '', '合肥', '安徽没年份', 100, '', '安徽铁通']); // 第 5 行：安徽新合同没填年份
    ws.addRow(['', '', '天水', '没合同却已收款', 100, '', '']); // 第 6 行：与第 2 行项目名重复
    const preview = await svc.preview(Buffer.from(await wb.xlsx.writeBuffer()));
    const rowsWithError = preview.errors.map((e) => e.row).sort((a, b) => a - b);
    expect(rowsWithError).toEqual([2, 4, 5, 6]);
    expect(preview.errors.find((e) => e.row === 2)!.message).toMatch(/没有合同编号/);
    expect(preview.errors.find((e) => e.row === 4)!.message).toMatch(/区域不一致/);
    expect(preview.errors.find((e) => e.row === 5)!.message).toMatch(/必须填写批次/);
    expect(preview.errors.find((e) => e.row === 6)!.message).toMatch(/重复/);
  });
});
