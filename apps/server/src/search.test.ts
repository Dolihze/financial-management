import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp, type TestApp } from './testing/app';

/** 流水关键字搜索（?keyword=）：覆盖迁移到 PostgreSQL 后容易出现的行为差异（LIKE 默认区分大小写、通配符转义） */
let ctx: TestApp;
let accountId = '';
beforeEach(async () => {
  ctx = await buildTestApp();
  const res = await ctx.app.inject({
    method: 'POST', url: '/api/accounts',
    payload: { name: '搜索账户', type: 'alipay', openingBalance: 0, openedOn: '2000-01-01' }
  });
  accountId = (res.json() as { id: string }).id;
});
afterEach(async () => {
  await ctx.dispose();
});

const addTx = async (note: string, counterpartyName = '') => {
  let counterpartyId: string | undefined;
  if (counterpartyName) {
    counterpartyId = ((await ctx.app.inject({ method: 'POST', url: '/api/counterparties', payload: { name: counterpartyName } })).json() as { id: string }).id;
  }
  const res = await ctx.app.inject({
    method: 'POST', url: '/api/transactions',
    payload: { occurredOn: '2026-03-01', type: 'expense', amount: 100, accountId, note, ...(counterpartyId ? { counterpartyId } : {}) }
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { id: string }).id;
};
const search = async (keyword: string) =>
  ((await ctx.app.inject({ url: `/api/transactions?keyword=${encodeURIComponent(keyword)}` })).json() as { items: Array<{ id: string }>; total: number });

describe('流水关键字搜索', () => {
  it('不区分大小写（与迁移前 SQLite 的 LIKE 行为一致）：搜 abc 能找到 ABC，搜 ABC 也能找到 abc', async () => {
    const upper = await addTx('发票 ABC-001');
    const lower = await addTx('invoice abc-002');
    const none = await addTx('完全无关');
    const r1 = await search('abc');
    expect(r1.items.map((i) => i.id).sort()).toEqual([upper, lower].sort());
    expect(r1.total).toBe(2);
    expect((await search('ABC')).items.map((i) => i.id).sort()).toEqual([upper, lower].sort());
    expect((await search('AbC-00')).total).toBe(2);
    expect(r1.items.map((i) => i.id)).not.toContain(none);
  });

  it('同时搜索备注与往来单位名称，大小写同样不敏感', async () => {
    const byNote = await addTx('Hello World');
    const byCp = await addTx('x', 'Alibaba Cloud');
    expect((await search('hello')).items.map((i) => i.id)).toEqual([byNote]);
    expect((await search('ALIBABA')).items.map((i) => i.id)).toEqual([byCp]);
  });

  it('中文关键字照常匹配', async () => {
    const id = await addTx('支付房租');
    await addTx('其他');
    expect((await search('房租')).items.map((i) => i.id)).toEqual([id]);
  });

  it('% _ \\ 按字面字符匹配，不当通配符', async () => {
    const pct = await addTx('折扣 50% 优惠');
    const under = await addTx('编号 A_1');
    const back = await addTx('路径 C:\\data');
    await addTx('折扣 500 优惠');
    await addTx('编号 AB1');
    expect((await search('50%')).items.map((i) => i.id)).toEqual([pct]);
    expect((await search('A_1')).items.map((i) => i.id)).toEqual([under]);
    expect((await search('C:\\data')).items.map((i) => i.id)).toEqual([back]);
    // 单独一个 % 只匹配含 % 的流水，而不是「全部」
    expect((await search('%')).total).toBe(1);
  });
});
