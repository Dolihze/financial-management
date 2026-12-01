import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp, type TestApp } from './testing/app';
import { sql } from './testing/sql';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await buildTestApp();
});
afterEach(async () => {
  await ctx.dispose();
});

async function post(url: string, payload: unknown) {
  return ctx.app.inject({ method: 'POST', url, payload: payload as object });
}

async function makeAccount(name: string, openingBalance = 0) {
  const res = await post('/api/accounts', { name, type: 'bank', bankName: '测试银行', accountNo: '6222000011112222', openingBalance, openedOn: '2000-01-01' });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string };
}

async function xlsx(rows: unknown[][]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('s');
  ws.addRow(['日期', '类型', '金额', '账户', '分类', '往来单位', '备注']);
  rows.forEach((r) => ws.addRow(r));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function multipart(file: Buffer, filename = 'a.xlsx') {
  const boundary = '----fmtest';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, file, tail]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }
  };
}

describe('账户类型与字段', () => {
  it('银行账户保存开户银行和银行卡号，缺少时返回 400', async () => {
    const ok = await post('/api/accounts', { name: '招行', type: 'bank', bankName: '招商银行', accountNo: '6225880000008826', openingBalance: 1000, note: '主户' });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ type: 'bank', bankName: '招商银行', accountNo: '6225880000008826', openingBalance: 1000, balance: 1000, note: '主户' });

    expect((await post('/api/accounts', { name: '缺银行', type: 'bank', accountNo: '123' })).statusCode).toBe(400);
    expect((await post('/api/accounts', { name: '缺账号', type: 'bank', bankName: '招商银行' })).statusCode).toBe(400);
  });

  it('支付宝/微信账户只需名称、余额、备注，银行信息被忽略', async () => {
    const ali = await post('/api/accounts', { name: '支付宝企业', type: 'alipay', openingBalance: 500, note: '线上', bankName: '不应保存', accountNo: '999' });
    expect(ali.statusCode).toBe(201);
    expect(ali.json()).toMatchObject({ type: 'alipay', bankName: '', accountNo: '', balance: 500, note: '线上' });

    const wx = await post('/api/accounts', { name: '微信商户', type: 'wechat' });
    expect(wx.statusCode).toBe(201);
    expect(wx.json()).toMatchObject({ type: 'wechat', bankName: '', accountNo: '', balance: 0 });
  });

  it('编辑账户：可改名称/类型/银行信息/备注；期初余额与新建日期不可修改（传了也被忽略）', async () => {
    const acc = (await post('/api/accounts', { name: '编辑前', type: 'bank', bankName: '甲银行', accountNo: '111', openingBalance: 1000, openedOn: '2026-06-10' })).json() as { id: string };
    const other = (await post('/api/accounts', { name: '编辑重名对象', type: 'alipay' })).json() as { id: string };
    const patchAcc = (id: string, body: unknown) =>
      ctx.app.inject({ method: 'PATCH', url: `/api/accounts/${id}`, payload: body as object });

    const ok = await patchAcc(acc.id, { name: '编辑后', bankName: '乙银行', accountNo: '222', note: '改过' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ name: '编辑后', openingBalance: 1000, balance: 1000, bankName: '乙银行', accountNo: '222', note: '改过' });

    // 只改部分字段，其余保持不变
    const partial = await patchAcc(acc.id, { note: '只改备注' });
    expect(partial.json()).toMatchObject({ name: '编辑后', openingBalance: 1000, bankName: '乙银行', note: '只改备注' });

    // 期初余额、新建日期不可修改：带上这两个字段也不会生效
    const locked = await patchAcc(acc.id, { openingBalance: 999_999, openedOn: '2020-01-01', note: '仍是备注' });
    expect(locked.statusCode).toBe(200);
    expect(locked.json()).toMatchObject({ openingBalance: 1000, unpostedAmount: 1000, balance: 1000, openedOn: '2026-06-10', note: '仍是备注' });

    // 重名（同名未归档账户）
    expect((await patchAcc(other.id, { name: '编辑后' })).statusCode).toBe(409);
    // 保持原名不算重名
    expect((await patchAcc(acc.id, { name: '编辑后' })).statusCode).toBe(200);
    // 银行账户不能清空银行信息
    expect((await patchAcc(acc.id, { bankName: '' })).statusCode).toBe(400);
    // 改成非银行类型后银行信息被清空
    const toAlipay = await patchAcc(acc.id, { type: 'alipay' });
    expect(toAlipay.json()).toMatchObject({ type: 'alipay', bankName: '', accountNo: '' });
  });
});

describe('账户新建日期：早于新建日期的流水调整「未入账金额」，不影响当前余额', () => {
  const today = () => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const newAcc = async (openingBalance: number, openedOn?: string) =>
    (await post('/api/accounts', { name: `期初账户${Math.random()}`, type: 'alipay', openingBalance, ...(openedOn ? { openedOn } : {}) })).json() as { id: string };
  const getAcc = async (id: string) => (await ctx.app.inject({ url: `/api/accounts/${id}` })).json() as { openingBalance: number; unpostedAmount: number; balance: number; openedOn: string };
  const tx = (accountId: string, occurredOn: string, type: 'income' | 'expense', amount: number) =>
    post('/api/transactions', { occurredOn, type, amount, accountId });

  it('新建日期缺省为今天；可指定；格式错误 400；新账户未入账金额 = 期初余额', async () => {
    const a = await getAcc((await newAcc(100)).id);
    expect(a).toMatchObject({ openedOn: today(), openingBalance: 100, unpostedAmount: 100, balance: 100 });
    expect((await getAcc((await newAcc(100, '2026-03-05')).id)).openedOn).toBe('2026-03-05');
    expect((await post('/api/accounts', { name: '坏日期', type: 'alipay', openedOn: '2026/03/05' })).statusCode).toBe(400);
  });

  it('早于新建日期的收入已经入账：减少未入账金额，期初余额与当前余额都不变', async () => {
    const { id } = await newAcc(10_000, '2026-06-10');
    expect((await tx(id, '2026-06-09', 'income', 3_000)).statusCode).toBe(201); // 前一天
    expect(await getAcc(id)).toMatchObject({ openingBalance: 10_000, unpostedAmount: 7_000, balance: 10_000 });
  });

  it('早于新建日期的支出：增加未入账金额，期初余额与当前余额都不变', async () => {
    const { id } = await newAcc(10_000, '2026-06-10');
    expect((await tx(id, '2026-06-09', 'expense', 2_000)).statusCode).toBe(201);
    expect(await getAcc(id)).toMatchObject({ openingBalance: 10_000, unpostedAmount: 12_000, balance: 10_000 });
  });

  it('新建当天及之后的流水只增减当前余额，不动未入账金额', async () => {
    const { id } = await newAcc(10_000, '2026-06-10');
    expect((await tx(id, '2026-06-10', 'expense', 1_000)).statusCode).toBe(201); // 新建当天
    expect(await getAcc(id)).toMatchObject({ unpostedAmount: 10_000, balance: 9_000 });
    expect((await tx(id, '2026-06-11', 'income', 500)).statusCode).toBe(201); // 之后
    expect(await getAcc(id)).toMatchObject({ unpostedAmount: 10_000, balance: 9_500 });
  });

  it('不拒绝：历史收入超过期初时未入账金额可以为负', async () => {
    const { id } = await newAcc(1_000, '2026-06-10');
    expect((await tx(id, '2026-06-01', 'income', 4_000)).statusCode).toBe(201);
    expect(await getAcc(id)).toMatchObject({ openingBalance: 1_000, unpostedAmount: -3_000, balance: 1_000 });
  });

  it('编辑流水：改日期跨过新建日期时，流水从当前余额挪到未入账金额；改金额同步变化', async () => {
    const { id } = await newAcc(1_000, '2026-06-10');
    const t = (await tx(id, '2026-06-12', 'expense', 2_000)).json() as { id: string };
    expect(await getAcc(id)).toMatchObject({ unpostedAmount: 1_000, balance: -1_000 });

    const body = { occurredOn: '2026-06-09', type: 'expense', amount: 2_000, accountId: id };
    expect((await ctx.app.inject({ method: 'PATCH', url: `/api/transactions/${t.id}`, payload: body })).statusCode).toBe(200);
    expect(await getAcc(id)).toMatchObject({ openingBalance: 1_000, unpostedAmount: 3_000, balance: 1_000 });

    await ctx.app.inject({ method: 'PATCH', url: `/api/transactions/${t.id}`, payload: { ...body, amount: 400 } });
    expect(await getAcc(id)).toMatchObject({ unpostedAmount: 1_400, balance: 1_000 });
  });

  it('删除早于新建日期的流水：未入账金额恢复', async () => {
    const { id } = await newAcc(5_000, '2026-06-10');
    const inc = (await tx(id, '2026-06-01', 'income', 1_000)).json() as { id: string };
    expect(await getAcc(id)).toMatchObject({ unpostedAmount: 4_000 });
    expect((await ctx.app.inject({ method: 'DELETE', url: `/api/transactions/${inc.id}` })).statusCode).toBe(200);
    expect(await getAcc(id)).toMatchObject({ unpostedAmount: 5_000, balance: 5_000 });
  });
});

/**
 * 导入测试默认表头：不含可选列「企信收到钱」（缺列 = 不涉及）；
 * 完整表头（与导入模板一致）见 PROJECT_HEADERS_FULL。是否结算由「合同编号」是否有值决定。
 */
const PROJECT_HEADERS = ['合同编号', '批次', '地市', '项目名称', '合同价', '企信实收', '企信支付下家', '陈沛', '企信利润', '支付下家', '支付陈沛', '备注'];
const PROJECT_HEADERS_FULL = [
  '合同编号', '批次', '地市', '项目名称', '合同价', '企信实收', '企信支付下家', '陈沛', '企信利润',
  '企信收到钱', '支付下家', '支付陈沛', '备注'
];
/** 导入模板的实际表头：在 PROJECT_HEADERS_FULL 的基础上多了「区域」列（甘肃电信 / 安徽铁通，在「批次」后、「地市」前） */
const PROJECT_TEMPLATE_HEADERS = [...PROJECT_HEADERS_FULL.slice(0, 2), '区域', ...PROJECT_HEADERS_FULL.slice(2)];

/** 项目导入 Excel：第 1 行表头，第 2 行合计（项目名称为「合计」），之后为数据 */
async function projectXlsx(rows: unknown[][], headers: string[] = PROJECT_HEADERS): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('s');
  ws.addRow(headers);
  // 合计行按表头名放置（项目名称 = 合计，金额列填数字），不依赖列顺序
  const sum: Record<string, unknown> = { 项目名称: '合计', 合同价: 999999, 企信实收: 999999, 企信支付下家: 999999, 企信支付下家分包费: 999999, 陈沛: 999999, 企信利润: 999999 };
  ws.addRow(headers.map((h) => sum[h] ?? ''));
  rows.forEach((r) => ws.addRow(r));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('项目管理（Excel 导入）', () => {
  const importUrl = (action: 'preview' | 'commit') => `/api/projects/import/${action}`;

  it('忽略合计行；金额转整数分；是否字段仅「是」为真，其他一律为否', async () => {
    const m = multipart(
      await projectXlsx([
        ['HT-001', '第15批', '华东', '办公楼装修', 1000000.5, '800,000', 400000, 50000, 200000, '是', '否'],
        ['', 15, '华南', '展厅设计', 500000, 200000, 200000, 50000, 100000, '已付', ''], // 未结算：无合同编号
        ['', '', '', '仓库改造', null, null, null, null, null, '是 ', '√'] // 无合同编号，「√」按否
      ])
    );
    const preview = (await ctx.app.inject({ method: 'POST', url: importUrl('preview'), ...m })).json() as Record<string, unknown>;
    expect(preview).toMatchObject({ total: 3, toCreate: 3, toUpdate: 0, errors: [] });

    const commit = await ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...m });
    expect(commit.statusCode).toBe(201);
    expect(commit.json()).toEqual({ total: 3, created: 3, updated: 0, skippedPosted: 0 });

    const list = (await ctx.app.inject({ url: '/api/projects' })).json() as Array<Record<string, unknown>>;
    expect(list).toHaveLength(3); // 合计行没有被导入
    const by = (name: string) => list.find((p) => p.name === name)!;
    expect(by('办公楼装修')).toMatchObject({
      contractNo: 'HT-001', batchNo: 15, region: '华东',
      contractPrice: 100_000_050, qxReceived: 80_000_000, qxSubcontractFee: 40_000_000, chenPei: 5_000_000, qxProfit: 20_000_000,
      shPaid: false, paidSubcontractor: true, paidChenPei: false
    });
    expect(by('展厅设计')).toMatchObject({ shPaid: false, paidSubcontractor: false, paidChenPei: false });
    // 空金额按 0；「已付」「√」等非「是」内容按否；「是 」去掉空白后为是
    expect(by('仓库改造')).toMatchObject({
      contractPrice: 0, qxReceived: 0, qxProfit: 0, shPaid: false, paidSubcontractor: true, paidChenPei: false
    });

    const id = by('办公楼装修').id as string;
    expect((await ctx.app.inject({ url: `/api/projects/${id}` })).json()).toMatchObject({ id, contractNo: 'HT-001' });
    expect((await ctx.app.inject({ url: '/api/projects/nope' })).statusCode).toBe(404);
  });

  it('以项目名称为唯一键：同名则更新（含合同编号），不同名则新增，合同编号可重复', async () => {
    await ctx.app.inject({
      method: 'POST', url: importUrl('commit'),
      ...multipart(await projectXlsx([['HT-001', '第14批', '华东', '项目甲', 100, 0, 0, 0, 0, '否', '否']]))
    });
    const m2 = multipart(
      await projectXlsx([
        ['HT-009', ' 第 15 批 ', '华北', '项目甲', 200, 150, 0, 0, 50, '否', '否'], // 同名 -> 更新，合同编号随之更新
        ['HT-001', '', '', '项目乙', 300, 0, 0, 0, 0, '否', '否'], // 合同编号与库里已有的相同，但名称不同 -> 新增
        ['HT-001', '', '', '项目丙', 400, 0, 0, 0, 0, '否', '否'], // 同文件内合同编号重复 -> 允许
        ['', '', '', '项目丁', 500, 0, 0, 0, 0, '否', '否'] // 合同编号为空 -> 允许
      ])
    );
    expect((await ctx.app.inject({ method: 'POST', url: importUrl('preview'), ...m2 })).json()).toMatchObject({
      total: 4, toCreate: 3, toUpdate: 1, errors: []
    });
    const res = await ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...m2 });
    expect(res.json()).toEqual({ total: 4, created: 3, updated: 1, skippedPosted: 0 });

    const list = (await ctx.app.inject({ url: '/api/projects' })).json() as Array<Record<string, unknown>>;
    expect(list).toHaveLength(4);
    const by = (name: string) => list.find((p) => p.name === name)!;
    // 项目甲原先在 HT-001（第14批），导入改为 HT-009：HT-009 是新合同，归属 Excel 里的第15批，项目批次号随合同走
    expect(by('项目甲')).toMatchObject({
      contractNo: 'HT-009', batchNo: 15, region: '华北', contractPrice: 20_000, qxReceived: 15_000, shPaid: false
    });
    expect(by('项目乙').contractNo).toBe('HT-001');
    expect(by('项目丙').contractNo).toBe('HT-001');
    expect(by('项目丁').contractNo).toBe('');
  });

  it('同一文件内项目名称重复属于错误；其他错误行同样报告，整批不入库', async () => {
    const m = multipart(
      await projectXlsx([
        ['HT-001', '', '', '正常项目', 100, 0, 0, 0, 0, '是', '是'], // Excel 第 3 行
        ['HT-002', '', '', '', 100, 0, 0, 0, 0, '', ''], // 第 4 行：缺项目名称
        ['HT-003', '', '', '金额非法', 'abc', 0, 0, 0, 0, '', ''], // 第 5 行
        ['HT-004', '', '', '正常项目', 100, 0, 0, 0, 0, '', ''] // 第 6 行：项目名称与第 3 行重复
      ])
    );
    const preview = (await ctx.app.inject({ method: 'POST', url: importUrl('preview'), ...m })).json() as {
      errors: Array<{ row: number; message: string }>;
    };
    expect(preview.errors.map((e) => e.row)).toEqual([4, 5, 6]);
    expect(preview.errors[0]!.message).toContain('项目名称不能为空');
    expect(preview.errors[2]!.message).toContain('项目名称「正常项目」与第 3 行重复');
    expect((await ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...m })).statusCode).toBe(422);
    expect((await ctx.app.inject({ url: '/api/projects' })).json()).toEqual([]);
  });

  describe('是否结算由合同编号决定；「企信收到钱」只对有合同的项目有意义（导入只打标记，不入账）', () => {
    const preview = async (rows: unknown[][], headers?: string[]) =>
      (await ctx.app.inject({ method: 'POST', url: importUrl('preview'), ...multipart(await projectXlsx(rows, headers)) })).json() as {
        errors: Array<{ row: number; message: string }>;
      };
    const commit = async (rows: unknown[][], headers?: string[]) =>
      ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...multipart(await projectXlsx(rows, headers)) });
    const count = async (text: string) => ((await ctx.db.get(text)) as { n: number }).n;
    const F = PROJECT_HEADERS_FULL;

    it('没有合同编号却把「企信收到钱」填「是」：按行报错（行号为 Excel 行号），预览与确认导入一致，整批不入库', async () => {
      const rows = [
        ['HT-1', '第1批', '天水', '有合同已支付', 100, 80, 0, 0, 0, '是', '否', '否'], // 第 3 行：合法（有合同）
        ['', '', '天水', '无合同已支付', 100, 80, 0, 0, 0, '是', '否', '否'], // 第 4 行：拒绝
        ['', '', '天水', '无合同写错', 100, 80, 0, 0, 0, 'yes', '否', '否'], // 第 5 行：「yes」按否，合法
        ['', '', '天水', '无合同未支付', 100, 80, 0, 0, 0, '否', '否', '否'] // 第 6 行：合法
      ];
      const pv = await preview(rows, F);
      expect(pv.errors.map((e) => e.row)).toEqual([4]);
      expect(pv.errors[0]!.message).toContain('项目「无合同已支付」没有合同编号');
      expect(pv.errors[0]!.message).toContain('企信收到钱');

      const res = await commit(rows, F);
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ code: 'IMPORT_INVALID' });
      // 整批不入库：合法的行也不导入，不产生合同/批次
      expect(await count('SELECT COUNT(*) AS n FROM project')).toBe(0);
      expect(await count('SELECT COUNT(*) AS n FROM contract')).toBe(0);
      expect(await count('SELECT COUNT(*) AS n FROM batch')).toBe(0);
    });

    it('有合同编号：企信收到钱为否 / 是 / 空白 都允许；是否结算只看合同编号', async () => {
      expect((await preview([
        ['HT-1', '', '天水', '甲', 1, 0, 0, 0, 0, '是', '否', '否'],
        ['HT-2', '', '天水', '乙', 1, 0, 0, 0, 0, '否', '否', '否'],
        ['HT-3', '', '天水', '丙', 1, 0, 0, 0, 0, '', '否', '否']
      ], F)).errors).toEqual([]);
      // 没有合同编号且企信收到钱不是「是」：同样允许（未结算项目）
      expect((await preview([['', '', '天水', '未结算', 1, 0, 0, 0, 0, '否', '否', '否']], F)).errors).toEqual([]);
    });

    it('缺列：没有「合同编号」「企信收到钱」列时，新增项目就是未结算、企信收到钱为否，不会报错', async () => {
      expect((await preview([['缺列项目', 100]], ['项目名称', '合同价'])).errors).toEqual([]);
      expect((await preview([['HT-1', '缺列项目', 100]], ['合同编号', '项目名称', '合同价'])).errors).toEqual([]);
    });

    it('更新已有项目：按导入后的最终状态判断（缺列沿用库里原值）', async () => {
      // 库里已有：已结算项目（在合同里）、未结算项目（无合同）
      expect((await commit([
        ['HT-1', '第1批', '天水', '已结算项目', 100, 80, 0, 0, 0, '是', '否', '否'],
        ['', '', '天水', '未结算项目', 100, 80, 0, 0, 0, '否', '否', '否']
      ], F)).statusCode).toBe(201);

      // 只改合同价/备注（没有合同编号、企信收到钱列）：已结算项目沿用原归属 → 允许
      expect((await preview([['已结算项目', 999, '改备注']], ['项目名称', '合同价', '备注'])).errors).toEqual([]);
      // 只有「企信收到钱」列、没有合同编号列：未结算项目沿用无合同 → 填「是」被拒绝
      const onlyPaid = ['项目名称', '合同价', '企信收到钱'];
      expect((await preview([['未结算项目', 100, '是']], onlyPaid)).errors.map((e) => e.row)).toEqual([3]);
      // 同时给它填合同编号 → 允许
      expect((await preview([['HT-9', '未结算项目', 100, '是']], ['合同编号', ...onlyPaid])).errors).toEqual([]);
      // 已结算项目清空合同编号（脱离合同），而库里「企信收到钱」为是、本次又没改 → 拒绝（没有合同却已支付）
      expect((await preview([['', '已结算项目', 100]], ['合同编号', '项目名称', '合同价'])).errors.map((e) => e.row)).toEqual([3]);
      // 清空合同编号的同时把「企信收到钱」改为否 → 允许
      expect((await preview([['', '已结算项目', 100, '否']], ['合同编号', '项目名称', '合同价', '企信收到钱'])).errors).toEqual([]);
    });

    it('企信收到钱已入账（有有效收入流水）时，导入不会覆盖该标记，视为已支付：Excel 写否也不拦；导入不生成流水', async () => {
      const acc = await makeAccount('入账户', 0);
      expect((await commit([['HT-1', '第1批', '天水', '入账项目', 100, 80, 0, 0, 0, '否', '否', '否']], F)).statusCode).toBe(201);
      const p = ((await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ id: string }>)[0]!;
      const full = { region: '天水', name: '入账项目', contractPrice: 10_000, qxReceived: 8_000, qxSubcontractFee: 0, chenPei: 0, qxProfit: 0, paidSubcontractor: false, paidChenPei: false };
      expect((await ctx.app.inject({ method: 'PATCH', url: `/api/projects/${p.id}`, payload: { ...full, shPaid: true, postingAccountId: acc.id } })).statusCode).toBe(200);

      const rows = [['HT-1', '第1批', '天水', '入账项目', 100, 80, 0, 0, 0, '否', '否', '否']];
      expect((await preview(rows, F)).errors).toEqual([]);
      expect((await commit(rows, F)).statusCode).toBe(201);
      expect((await ctx.app.inject({ url: `/api/projects/${p.id}` })).json()).toMatchObject({
        contractNo: 'HT-1', shPaid: true, qxReceived: 8_000, postedKinds: ['qx_received'] // 标记与金额保持
      });
      expect(await count('SELECT COUNT(*) AS n FROM tx')).toBe(1); // 导入没有新增流水
    });

    it('项目模板本身必须能导入，且导入后有合同编号的在合同里（已结算）、没有的不在合同里（未结算）', async () => {
      const tpl = await ctx.app.inject({ url: '/api/projects/import/template' });
      const res = await ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...multipart(Buffer.from(tpl.rawPayload)) });
      expect(res.statusCode).toBe(201);
      const list = (await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ name: string; contractId: string | null; shPaid: boolean }>;
      expect(list.find((x) => x.name === '示例项目A')).toMatchObject({ shPaid: true });
      expect(list.find((x) => x.name === '示例项目A')!.contractId).not.toBeNull();
      expect(list.find((x) => x.name === '示例项目B')).toMatchObject({ shPaid: false, contractId: null });
    });
  });

  it('批次：「第15批」记为批次号 15；数字、带空白同样识别；批次随合同走，没有合同编号的项目没有批次；其他写法报错', async () => {
    const m = multipart(
      await projectXlsx([
        ['HT-A', '第15批', '', '甲', 0, 0, 0, 0, 0, '', ''],
        ['HT-B', 16, '', '乙', 0, 0, 0, 0, 0, '', ''],
        ['HT-C', '第 7 批', '', '丙', 0, 0, 0, 0, 0, '', ''],
        ['HT-D', '', '', '丁', 0, 0, 0, 0, 0, '', ''], // 有合同但没填批次 -> 「未分批」，项目批次号为空
        ['', '第9批', '', '戊', 0, 0, 0, 0, 0, '', ''] // 没有合同编号 -> 不归任何合同，也就没有批次
      ])
    );
    expect((await ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...m })).statusCode).toBe(201);
    const list = (await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ name: string; batchNo: number | null }>;
    const no = (name: string) => list.find((p) => p.name === name)!.batchNo;
    expect([no('甲'), no('乙'), no('丙'), no('丁'), no('戊')]).toEqual([15, 16, 7, null, null]);
    // 批次表：导入时自动创建（含「未分批」兜底批次 0），没有合同的「第9批」不会凭空建批次
    const nos = (await sql(ctx.db, 'SELECT batch_no FROM batch WHERE archived = 0 ORDER BY batch_no').all() as Array<{ batch_no: number }>).map((r) => r.batch_no);
    expect(nos).toEqual([0, 7, 15, 16]);

    const bad = multipart(
      await projectXlsx([
        ['', '第十五批', '', '戊', 0, 0, 0, 0, 0, '', ''],
        ['', '第15期', '', '己', 0, 0, 0, 0, 0, '', ''],
        ['', '15.5', '', '庚', 0, 0, 0, 0, 0, '', ''],
        ['', '第0批', '', '辛', 0, 0, 0, 0, 0, '', ''] // 0 号保留给「未分批」
      ])
    );
    const preview = (await ctx.app.inject({ method: 'POST', url: importUrl('preview'), ...bad })).json() as {
      errors: Array<{ row: number; message: string }>;
    };
    expect(preview.errors.map((e) => e.row)).toEqual([3, 4, 5, 6]);
    expect(preview.errors[0]!.message).toContain('批次格式无法识别');
    expect(preview.errors[3]!.message).toContain('批次号必须从 1 开始');
  });

  it('兼容「表头 + 说明行 + 合计行 + 数据」的三行表头结构：说明行与合计行都被忽略，行号对应 Excel 实际行', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('s');
    ws.addRow(PROJECT_HEADERS); // 第 1 行：表头
    ws.addRow(['', '', '', '项目名称', '合同价', '', '', '', '', '', '']); // 第 2 行：重复表头的说明行
    ws.addRow(['', '', '', '合计', 300, 0, 0, 0, 0, '', '']); // 第 3 行：合计
    ws.addRow(['HT-1', '第14批', '陇南', '真实项目一', 100, 0, 0, 0, 0, '账清', '']); // 第 4 行
    ws.addRow(['HT-1', '第15批', '陇南', '真实项目二', 200, 0, 0, 0, 0, '', '']); // 第 5 行
    ws.addRow(['HT-1', '第15批', '陇南', '', 0, 0, 0, 0, 0, '', '']); // 第 6 行：缺项目名称
    const m = multipart(Buffer.from(await wb.xlsx.writeBuffer()));

    const preview = (await ctx.app.inject({ method: 'POST', url: importUrl('preview'), ...m })).json() as {
      total: number; errors: Array<{ row: number }>;
    };
    expect(preview.total).toBe(3); // 只统计真实数据行
    expect(preview.errors.map((e) => e.row)).toEqual([6]);
  });

  it('缺少必填表头（项目名称 / 合同价）返回 422；按表头名定位列，列顺序可以不同；空行不计', async () => {
    for (const must of ['项目名称', '合同价']) {
      const lacking = multipart(await projectXlsx([], PROJECT_HEADERS.filter((h) => h !== must)));
      const res = await ctx.app.inject({ method: 'POST', url: importUrl('preview'), ...lacking });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ code: 'IMPORT_HEADER_MISSING', message: expect.stringContaining(must) });
    }

    const reordered = ['项目名称', '合同编号', ...PROJECT_HEADERS.filter((h) => h !== '项目名称' && h !== '合同编号')];
    const m = multipart(await projectXlsx([['乱序项目', 'HT-009', '', '', 100, 0, 0, 0, 0, '', '', ''], [], [null]], reordered));
    expect((await ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...m })).json()).toEqual({ total: 1, created: 1, updated: 0, skippedPosted: 0 });
    expect(((await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ contractNo: string; name: string }>)[0]).toMatchObject({
      contractNo: 'HT-009', name: '乱序项目'
    });
  });

  describe('只有部分列的 Excel（如未结算项目：地市 / 项目名称 / 合同价 / 备注）', () => {
    /** 任意表头的 Excel，不带合计行 */
    async function sheet(headers: string[], rows: unknown[][]): Promise<Buffer> {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('s');
      ws.addRow(headers);
      rows.forEach((r) => ws.addRow(r));
      return Buffer.from(await wb.xlsx.writeBuffer());
    }
    const commit = (buf: Buffer) => ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...multipart(buf) });
    const list = async () =>
      (await ctx.app.inject({ url: '/api/projects' })).json() as Array<Record<string, unknown> & { id: string; name: string }>;

    it('「区域」列：只能是甘肃电信 / 安徽铁通；空单元格 = 甘肃电信；没有这一列则新增为甘肃电信、更新时保持原值', async () => {
      // 没有「区域」列：新增 -> 默认甘肃电信
      expect((await commit(await sheet(['项目名称', '合同价'], [['甲', 100]]))).statusCode).toBe(201);
      expect((await list()).find((p) => p.name === '甲')).toMatchObject({ area: '甘肃电信' });
      // 有这一列：按单元格；空 = 甘肃电信
      expect((await commit(await sheet(['区域', '项目名称', '合同价'], [['安徽铁通', '乙', 100], ['', '丙', 100]]))).statusCode).toBe(201);
      expect((await list()).find((p) => p.name === '乙')).toMatchObject({ area: '安徽铁通' });
      expect((await list()).find((p) => p.name === '丙')).toMatchObject({ area: '甘肃电信' });
      // 更新已有项目时没有「区域」列：保持原值
      expect((await commit(await sheet(['项目名称', '合同价'], [['乙', 200]]))).statusCode).toBe(201);
      expect((await list()).find((p) => p.name === '乙')).toMatchObject({ area: '安徽铁通', contractPrice: 20_000 });
      // 不支持的区域：按行报错，整批不入库
      const bad = await ctx.app.inject({ method: 'POST', url: importUrl('preview'), ...multipart(await sheet(['区域', '项目名称', '合同价'], [['陇南', '丁', 1], ['安徽铁通', '戊', 1]])) });
      expect(bad.json().errors).toEqual([{ row: 2, message: expect.stringContaining('区域「陇南」不支持') }]);
      expect((await commit(await sheet(['区域', '项目名称', '合同价'], [['陇南', '丁', 1]]))).statusCode).toBe(422);
      expect((await list()).find((p) => p.name === '丁')).toBeUndefined();
    });

    it('项目区域：新建默认甘肃电信，可指定安徽铁通；编辑可改、省略保持；非法值 400', async () => {
      const body = { region: '合肥', name: '区域项目', contractPrice: 100, qxReceived: 0, qxSubcontractFee: 0, chenPei: 0, qxProfit: 0 };
      const a = (await post('/api/projects', body)).json() as { id: string; area: string };
      expect(a.area).toBe('甘肃电信');
      const b = (await post('/api/projects', { ...body, name: '铁通项目', area: '安徽铁通' })).json() as { id: string; area: string };
      expect(b.area).toBe('安徽铁通');
      expect((await post('/api/projects', { ...body, name: '非法', area: '别处' })).statusCode).toBe(400);

      const patch = (id: string, extra: object) =>
        ctx.app.inject({ method: 'PATCH', url: `/api/projects/${id}`, payload: { ...body, name: id === a.id ? '区域项目' : '铁通项目', paidSubcontractor: false, paidChenPei: false, ...extra } });
      expect((await patch(a.id, { area: '安徽铁通' })).json()).toMatchObject({ area: '安徽铁通' });
      expect((await patch(a.id, {})).json()).toMatchObject({ area: '安徽铁通' }); // 省略 = 保持
      expect((await patch(b.id, { area: '别处' })).statusCode).toBe(400);
    });

    it('只有「地市 / 项目名称 / 合同价 / 备注」4 列可直接导入：新增项目，其余字段取默认值，备注被保存', async () => {
      const res = await commit(await sheet(['地市', '项目名称', '合同价', '备注'], [
        ['陇南', '礼县光网项目', '118000', ''],
        ['天水', '麦积基站项目', 13000.5, '加急']
      ]));
      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual({ total: 2, created: 2, updated: 0, skippedPosted: 0 });
      const a = (await list()).find((p) => p.name === '礼县光网项目')!;
      expect(a).toMatchObject({
        region: '陇南', contractPrice: 11_800_000, note: '', contractId: null, contractNo: '', batchNo: null,
        qxReceived: 0, qxSubcontractFee: 0, chenPei: 0, qxProfit: 0,
        shPaid: false, paidSubcontractor: false, paidChenPei: false
      });
      expect((await list()).find((p) => p.name === '麦积基站项目')).toMatchObject({ contractPrice: 1_300_050, note: '加急' });
      expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM contract').get()).toEqual({ n: 0 }); // 没有合同编号列，不会建合同
    });

    it('项目名称、合同价是必填列：缺列 422；列在但合同价写错/名称为空按行报错', async () => {
      const noPrice = await ctx.app.inject({ method: 'POST', url: importUrl('preview'), ...multipart(await sheet(['地市', '项目名称'], [['陇南', 'x']])) });
      expect(noPrice.statusCode).toBe(422);
      expect(noPrice.json()).toMatchObject({ code: 'IMPORT_HEADER_MISSING', message: expect.stringContaining('合同价') });

      const bad = await ctx.app.inject({
        method: 'POST', url: importUrl('preview'),
        ...multipart(await sheet(['项目名称', '合同价'], [['好项目', '100'], ['坏项目', 'abc'], ['', '5']]))
      });
      expect(bad.statusCode).toBe(200);
      expect(bad.json().errors.map((e: { row: number }) => e.row)).toEqual([3, 4]);
      expect((await commit(await sheet(['项目名称', '合同价'], [['坏项目', 'abc']]))).statusCode).toBe(422);
    });

    it('更新已有项目：Excel 没有的列保持库里原值，不会被清零；有的列照常更新', async () => {
      // 先用完整表头导入一个有数据的项目
      await commit(await projectXlsx([['HT-1', '第7批', '兰州', '已有项目', 1000, 800, 400, 50, 350, '是', '否', '原备注']]));
      const before = (await list())[0]!;
      expect(before).toMatchObject({ contractNo: 'HT-1', batchNo: 7, region: '兰州', qxReceived: 80_000, shPaid: false, note: '原备注' });

      // 再用只有 4 列的文件更新：只改地市、合同价、备注
      const res = await commit(await sheet(['地市', '项目名称', '合同价', '备注'], [['白银', '已有项目', 2000, '新备注']]));
      expect(res.json()).toMatchObject({ created: 0, updated: 1 });
      const after = (await list())[0]!;
      expect(after).toMatchObject({
        region: '白银', contractPrice: 200_000, note: '新备注', // 有的列：更新
        contractNo: 'HT-1', contractId: before.contractId, batchNo: 7, // 没有的列：保持原值（含合同归属）
        qxReceived: 80_000, qxSubcontractFee: 40_000, chenPei: 5_000, qxProfit: 35_000,
        shPaid: false, paidSubcontractor: true, paidChenPei: false
      });
      expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM contract').get()).toEqual({ n: 1 });
    });

    it('「没有这一列」和「有这一列但单元格为空」不同：后者是明确的置空/置零', async () => {
      await commit(await projectXlsx([['HT-1', '第7批', '兰州', '已有项目', 1000, 800, 400, 50, 350, '是', '否', '原备注']]));
      // 有「地市」「备注」「企信实收」列但单元格为空 -> 清空
      await commit(await sheet(['项目名称', '合同价', '地市', '备注', '企信实收'], [['已有项目', 1000, '', '', '']]));
      expect((await list())[0]).toMatchObject({ region: '', note: '', qxReceived: 0, qxProfit: 35_000, batchNo: 7, contractNo: 'HT-1' });
    });

    it('已入账的字段不被覆盖：即使 Excel 里写了不同的值（与缺列规则互不冲突）', async () => {
      await commit(await projectXlsx([['HT-1', '第1批', '兰州', '入账项目', 1000, 800, 0, 0, 0, '否', '否', '']]));
      const id = (await list())[0]!.id;
      const acc = await makeAccount('入账户', 0);
      const body = {
        region: '兰州', name: '入账项目', contractPrice: 100_000, qxReceived: 80_000, qxSubcontractFee: 0, chenPei: 0, qxProfit: 0,
        shPaid: true, paidSubcontractor: false, paidChenPei: false, postingAccountId: acc.id
      };
      expect((await ctx.app.inject({ method: 'PATCH', url: `/api/projects/${id}`, payload: body })).statusCode).toBe(200);
      // 用「企信实收 = 1、企信收到钱 = 否」的文件去导入
      await commit(await sheet(['项目名称', '合同价', '企信实收', '企信收到钱'], [['入账项目', 1000, 1, '否']]));
      expect((await list())[0]).toMatchObject({ qxReceived: 80_000, shPaid: true, postedKinds: ['qx_received'] });
    });

    it('备注：详情页可修改；PATCH 省略 note 时保持原值；超长返回 400', async () => {
      await commit(await sheet(['项目名称', '合同价', '备注'], [['备注项目', 100, '导入备注']]));
      const p = (await list())[0]!;
      const base = {
        region: '', name: '备注项目', contractPrice: 10_000, qxReceived: 0, qxSubcontractFee: 0, chenPei: 0, qxProfit: 0,
        paidSubcontractor: false, paidChenPei: false
      };
      const patchP = (b: object) => ctx.app.inject({ method: 'PATCH', url: `/api/projects/${p.id}`, payload: b });
      expect((await patchP(base)).json()).toMatchObject({ note: '导入备注' }); // 省略 -> 不变
      expect((await patchP({ ...base, note: '  手工备注  ' })).json()).toMatchObject({ note: '手工备注' });
      expect((await patchP({ ...base, note: '' })).json()).toMatchObject({ note: '' }); // 明确清空
      expect((await patchP({ ...base, note: 'x'.repeat(501) })).statusCode).toBe(400);
    });

    it('预览与导入使用同一套规则：4 列文件预览不报错，新增/更新数量正确', async () => {
      await commit(await sheet(['项目名称', '合同价'], [['旧项目', 1]]));
      const pv = await ctx.app.inject({
        method: 'POST', url: importUrl('preview'),
        ...multipart(await sheet(['地市', '项目名称', '合同价', '备注'], [['a', '旧项目', 2, ''], ['b', '新项目', 3, '']]))
      });
      expect(pv.statusCode).toBe(200);
      expect(pv.json()).toMatchObject({ total: 2, toCreate: 1, toUpdate: 1, errors: [] });
    });
  });

  describe('详情页：修改与删除（归档）', () => {
    const patch = (id: string, body: unknown) =>
      ctx.app.inject({ method: 'PATCH', url: `/api/projects/${id}`, payload: body as object });
    const baseBody = {
      region: '陇南', name: '改名后的项目',
      contractPrice: 1000, qxReceived: 800, qxSubcontractFee: 400, chenPei: 50, qxProfit: 200,
      shPaid: false, paidSubcontractor: false, paidChenPei: false // 不涉及入账；入账见下方「入账与回退」
    };
    const seed = async () => {
      await ctx.app.inject({
        method: 'POST', url: importUrl('commit'),
        ...multipart(await projectXlsx([
          // 合同编号不为空 = 已结算项目（导入的「是」只是标记，没有入账流水）
          ['HT-1', '第14批', '天水', '项目甲', 100, 0, 0, 0, 0, '否', '否'],
          ['HT-2', '第14批', '天水', '项目乙', 200, 0, 0, 0, 0, '否', '否']
        ]))
      });
      const list = (await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ id: string; name: string }>;
      return { a: list.find((p) => p.name === '项目甲')!.id, b: list.find((p) => p.name === '项目乙')!.id };
    };

    it('修改成功：所有字段保存，金额为整数分，写入审计日志', async () => {
      const { a } = await seed();
      const res = await patch(a, baseBody);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject(baseBody);
      expect((await ctx.app.inject({ url: `/api/projects/${a}` })).json()).toMatchObject(baseBody);
      const audit = await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='project' AND entity_id=? AND action='update'").get(a);
      expect(audit).toEqual({ n: 1 });
    });

    it('合同归属不能通过项目接口修改：即使请求里带了 contractNo 也被忽略', async () => {
      const { a } = await seed();
      const res = await patch(a, { ...baseBody, contractNo: 'HT-HACK' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ contractNo: 'HT-1' });
      expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM contract WHERE contract_no='HT-HACK'").get()).toEqual({ n: 0 });
    });

    it('未结算项目页的编辑不涉及「企信收到钱」：PATCH 省略 shPaid 时保持原值，不入账、不回退，其他字段照常保存', async () => {
      // 一个已结算（有合同、导入时标记为已支付）的项目和一个未结算（无合同）的项目
      await ctx.app.inject({
        method: 'POST', url: importUrl('commit'),
        ...multipart(await projectXlsx([
          ['HT-1', '第1批', '天水', '已结算项目', 100, 80, 0, 0, 0, '是', '否', ''],
          ['', '第1批', '天水', '未结算项目', 100, 80, 0, 0, 0, '否', '否', '']
        ], PROJECT_HEADERS_FULL))
      });
      const all = (await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ id: string; name: string }>;
      const settled = all.find((p) => p.name === '已结算项目')!.id;
      const open = all.find((p) => p.name === '未结算项目')!.id;
      const { shPaid: _omit, ...withoutFlag } = baseBody;
      const txBefore = await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get();

      const r1 = await patch(settled, { ...withoutFlag, name: '已结算项目', region: '改区域1' });
      expect(r1.statusCode).toBe(200);
      expect(r1.json()).toMatchObject({ region: '改区域1', shPaid: true, postedKinds: [] }); // 标记保持
      const r2 = await patch(open, { ...withoutFlag, name: '未结算项目', region: '改区域2' });
      expect(r2.statusCode).toBe(200);
      expect(r2.json()).toMatchObject({ region: '改区域2', shPaid: false, postedKinds: [] });
      expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual(txBefore); // 没有产生任何流水
      expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM project_posting').get()).toEqual({ n: 0 });
    });

    it('已入账的企信实收：省略 shPaid 保存不会回退入账；改金额会同步调整流水（余额随之变化），其他字段可改', async () => {
      const acc = await makeAccount('入账户', 0);
      // 已归入合同的项目才能把「企信收到钱」设为是
      await ctx.app.inject({
        method: 'POST', url: importUrl('commit'),
        ...multipart(await projectXlsx([['HT-1', '', '天水', '项目甲', 100, 0, 0, 0, 0, '否', '否']]))
      });
      const a = ((await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ id: string }>)[0]!.id;
      const withFlag = { ...baseBody, name: '项目甲', qxReceived: 800, shPaid: true, postingAccountId: acc.id };
      expect((await patch(a, withFlag)).statusCode).toBe(200); // 先入账一笔
      const { shPaid: _o, postingAccountId: _p, ...rest } = withFlag;
      const ok = await patch(a, { ...rest, region: '新区域' });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ region: '新区域', shPaid: true, postedKinds: ['qx_received'] }); // 没被回退
      const changed = await patch(a, { ...rest, qxReceived: 999 });
      expect(changed.statusCode).toBe(200);
      expect(changed.json()).toMatchObject({ qxReceived: 999, shPaid: true, postedKinds: ['qx_received'] }); // 仍是已入账
      expect((await ctx.app.inject({ url: '/api/accounts' })).json().find((x: { id: string }) => x.id === acc.id)).toMatchObject({ balance: 999 });
    });

    it('未归入合同（未结算）的项目不能把「企信收到钱」设为是（409 PROJECT_NOT_IN_CONTRACT），不入账也不改任何字段', async () => {
      const acc = await makeAccount('入账户', 0);
      await ctx.app.inject({
        method: 'POST', url: importUrl('commit'),
        ...multipart(await projectXlsx([['', '', '天水', '无合同项目', 100, 800, 0, 0, 0, '否', '否']]))
      });
      const a = ((await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ id: string }>)[0]!.id;
      const res = await patch(a, { ...baseBody, name: '无合同项目', region: '不应保存', qxReceived: 800, shPaid: true, postingAccountId: acc.id });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'PROJECT_NOT_IN_CONTRACT' });
      expect((await ctx.app.inject({ url: `/api/projects/${a}` })).json()).toMatchObject({ shPaid: false, postedKinds: [], region: '天水' });
      expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 });
    });

    it('批次号随合同走、不能通过项目接口修改：请求里带 batchNo 被忽略；保留自己的名称不算重名', async () => {
      const { a } = await seed();
      const before = (await ctx.app.inject({ url: `/api/projects/${a}` })).json() as { batchNo: number | null };
      expect(before.batchNo).toBe(14); // 导入时 HT-1 归属第14批
      for (const batchNo of [99, null, 1.5, 'x']) {
        const res = await patch(a, { ...baseBody, name: '项目甲', batchNo });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ name: '项目甲', batchNo: 14 });
      }
    });

    it('与其他项目重名返回 409；校验失败返回 400；不存在返回 404', async () => {
      const { a } = await seed();
      const dup = await patch(a, { ...baseBody, name: '项目乙' });
      expect(dup.statusCode).toBe(409);
      expect(dup.json()).toMatchObject({ code: 'DUPLICATE_NAME' });
      expect((await patch(a, { ...baseBody, name: '  ' })).statusCode).toBe(400);
      expect((await patch(a, { ...baseBody, contractPrice: 10.5 })).statusCode).toBe(400); // 金额必须是整数分
      expect((await patch(a, { ...baseBody, contractPrice: -1 })).statusCode).toBe(400);
      expect((await patch(a, { ...baseBody, shPaid: 'yes' })).statusCode).toBe(400);
      expect((await patch('nope', baseBody)).statusCode).toBe(404);
      // 失败的修改不改动数据
      expect((await ctx.app.inject({ url: `/api/projects/${a}` })).json()).toMatchObject({ name: '项目甲', contractPrice: 10_000 });
    });

    it('删除 = 归档：不物理删除，列表和详情不再可见，写审计；重复删除返回 404', async () => {
      const { a, b } = await seed();
      const archived = await post(`/api/projects/${a}/archive`, {});
      expect(archived.statusCode).toBe(200);
      expect(archived.json()).toMatchObject({ id: a, name: '项目甲' }); // 返回 JSON，前端 handle() 才能解析
      expect((await ctx.app.inject({ url: `/api/projects/${a}` })).statusCode).toBe(404);
      const names = ((await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ name: string }>).map((p) => p.name);
      expect(names).toEqual(['项目乙']);
      expect(await sql(ctx.db, 'SELECT archived FROM project WHERE id=?').get(a)).toEqual({ archived: 1 }); // 数据还在
      expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id=? AND action='archive'").get(a)).toEqual({ n: 1 });
      expect((await post(`/api/projects/${a}/archive`, {})).statusCode).toBe(404);
      expect((await ctx.app.inject({ url: `/api/projects/${b}` })).statusCode).toBe(200);
    });

    it('归档后名称可复用：再次导入同名项目会新增而不是更新已归档的', async () => {
      const { a } = await seed();
      await post(`/api/projects/${a}/archive`, {});
      const m = multipart(await projectXlsx([['HT-1', '第15批', '天水', '项目甲', 300, 0, 0, 0, 0, '否', '否']]));
      expect((await ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...m })).json()).toEqual({ total: 1, created: 1, updated: 0, skippedPosted: 0 });
      const list = (await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ id: string; name: string; contractPrice: number }>;
      const again = list.find((p) => p.name === '项目甲')!;
      expect(again.id).not.toBe(a);
      expect(again.contractPrice).toBe(30_000);
    });

    it('手工修改会被再次导入的 Excel 覆盖（同名匹配）', async () => {
      const { a } = await seed();
      await patch(a, { ...baseBody, name: '项目甲', region: '手工改的区域', contractPrice: 999 });
      const m = multipart(await projectXlsx([['HT-1', '第14批', '天水', '项目甲', 100, 0, 0, 0, 0, '否', '否']]));
      expect((await ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...m })).json()).toMatchObject({ updated: 1 });
      expect((await ctx.app.inject({ url: `/api/projects/${a}` })).json()).toMatchObject({ region: '天水', contractPrice: 10_000 });
    });
  });

  describe('是/否 切换：入账与回退', () => {
    const patch = (id: string, body: unknown) =>
      ctx.app.inject({ method: 'PATCH', url: `/api/projects/${id}`, payload: body as object });
    const full = (over: Record<string, unknown> = {}) => ({
      contractNo: 'HT-1', region: '陇南', name: '入账项目',
      contractPrice: 100_000, qxReceived: 80_000, qxSubcontractFee: 40_000, chenPei: 5_000, qxProfit: 35_000,
      shPaid: false, paidSubcontractor: false, paidChenPei: false,
      postingCounterpartyId: cpId,
      ...over
    });
    let cpId = '';
    const setup = async () => {
      const acc = await makeAccount('入账账户', 1_000_000);
      cpId = ((await post('/api/counterparties', { name: '下家甲' })).json() as { id: string }).id;
      await ctx.app.inject({
        method: 'POST', url: importUrl('commit'),
        // 已结算项目（有合同编号）才能把「企信收到钱」设为是；导入的标记都是否，没有流水
        ...multipart(await projectXlsx([['HT-1', '', '陇南', '入账项目', 1000, 800, 400, 50, 350, '否', '否']]))
      });
      const list = (await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ id: string }>;
      return { acc: acc.id, id: list[0]!.id };
    };
    const balance = async (accId: string) => ((await ctx.app.inject({ url: `/api/accounts/${accId}` })).json() as { balance: number }).balance;
    const txOf = async (accId: string) =>
      ((await ctx.app.inject({ url: `/api/transactions?accountId=${accId}&limit=100` })).json() as {
        items: Array<{ id: string; type: string; lines: Array<{ amount: number }>; note: string }>;
      }).items;

    it('否 -> 是：企信收到钱记收入、支付下家/陈沛记支出，金额取对应列，余额随之变化', async () => {
      const { acc, id } = await setup();
      const res = await patch(id, full({ shPaid: true, paidSubcontractor: true, paidChenPei: true, postingAccountId: acc }));
      expect(res.statusCode).toBe(200);
      expect((res.json() as { postedKinds: string[] }).postedKinds.sort()).toEqual(['paid_chen_pei', 'paid_subcontractor', 'qx_received']);

      const txs = await txOf(acc);
      expect(txs).toHaveLength(3);
      const sum = (type: string) => txs.filter((t) => t.type === type).map((t) => t.lines[0]!.amount).sort((a, b) => a - b);
      expect(sum('income')).toEqual([80_000]); // 企信实收
      expect(sum('expense')).toEqual([-40_000, -5_000]); // 分包费 + 陈沛，支出为负
      expect(await balance(acc)).toBe(1_000_000 + 80_000 - 40_000 - 5_000);
      // 入账流水：按字段使用内置分类；往来单位：企信收到钱=上海院、支付陈沛=陈沛（固定，无需选择）、支付下家=所选下家；
      // 备注：批次+合同+动作（企信收到钱 / 支付 + 往来单位 / 支付陈沛）
      const listed = ((await ctx.app.inject({ url: `/api/transactions?accountId=${acc}&limit=100` })).json() as {
        items: Array<{ type: string; categoryName: string; counterparty: string; counterpartyId: string | null; note: string; lines: Array<{ amount: number }> }>;
      }).items;
      const catOf = (amount: number) => listed.find((t) => t.lines[0]!.amount === amount)!;
      expect(catOf(80_000)).toMatchObject({ categoryName: '项目收入' });
      expect(catOf(-40_000)).toMatchObject({ categoryName: '企信支付下家分包费' });
      expect(catOf(-5_000)).toMatchObject({ categoryName: '企信支付陈沛' });
      expect(catOf(80_000).note).toBe('未分批HT-1企信收到钱');
      expect(catOf(-40_000).note).toBe('未分批HT-1支付下家甲');
      expect(catOf(-5_000).note).toBe('未分批HT-1支付陈沛');
      expect(catOf(-40_000)).toMatchObject({ counterparty: '下家甲', counterpartyId: cpId });
      expect(catOf(80_000)).toMatchObject({ counterparty: '上海院', counterpartyId: expect.any(String) });
      expect(catOf(-5_000)).toMatchObject({ counterparty: '陈沛', counterpartyId: expect.any(String) });
    });

    it('只把「支付下家」切换为是：恰好新增一笔支出，金额为企信支付下家，分类「企信支付下家分包费」，往来单位为所选下家、备注为「批次合同支付+往来单位」', async () => {
      const { acc, id } = await setup();
      expect((await patch(id, full({ paidSubcontractor: true, postingAccountId: acc, postingDate: '2026-04-01' }))).statusCode).toBe(200);
      const items = ((await ctx.app.inject({ url: `/api/transactions?accountId=${acc}&limit=100` })).json() as {
        items: Array<{ type: string; occurredOn: string; categoryName: string; counterparty: string; note: string; lines: Array<{ amount: number }> }>;
      }).items;
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ type: 'expense', occurredOn: '2026-04-01', categoryName: '企信支付下家分包费', counterparty: '下家甲', note: '未分批HT-1支付下家甲' });
      expect(items[0]!.lines[0]!.amount).toBe(-40_000);
    });

    it('只把「支付陈沛」切换为是：恰好新增一笔支出，金额为陈沛，分类「企信支付陈沛」，往来单位固定为内置「陈沛」，备注为「批次合同支付陈沛」', async () => {
      const { acc, id } = await setup();
      expect((await patch(id, full({ paidChenPei: true, postingAccountId: acc, postingCounterpartyId: undefined }))).statusCode).toBe(200);
      const items = ((await ctx.app.inject({ url: `/api/transactions?accountId=${acc}&limit=100` })).json() as {
        items: Array<{ type: string; categoryName: string; counterparty: string; counterpartyId: string | null; note: string; lines: Array<{ amount: number }> }>;
      }).items;
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ type: 'expense', categoryName: '企信支付陈沛', counterparty: '陈沛', note: '未分批HT-1支付陈沛' });
      expect(items[0]!.lines[0]!.amount).toBe(-5_000);
      const cp = ((await ctx.app.inject({ url: '/api/counterparties' })).json() as Array<{ id: string; name: string; builtin: boolean }>).find((c) => c.name === '陈沛')!;
      expect(cp.builtin).toBe(true);
      expect(items[0]!.counterpartyId).toBe(cp.id);
    });

    it('只把「企信收到钱」切换为是：收入流水的往来单位固定为内置「上海院」，无需选择', async () => {
      const { acc, id } = await setup();
      expect((await patch(id, full({ shPaid: true, postingAccountId: acc, postingCounterpartyId: undefined }))).statusCode).toBe(200);
      const items = ((await ctx.app.inject({ url: `/api/transactions?accountId=${acc}&limit=100` })).json() as {
        items: Array<{ type: string; categoryName: string; counterparty: string; counterpartyId: string | null }>;
      }).items;
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ type: 'income', categoryName: '项目收入', counterparty: '上海院' });
      const cp = ((await ctx.app.inject({ url: '/api/counterparties' })).json() as Array<{ id: string; name: string }>).find((c) => c.name === '上海院')!;
      expect(items[0]!.counterpartyId).toBe(cp.id);
    });

    it('是 -> 否：删除对应流水（物理删除，写审计），余额回退，其他字段的流水不受影响', async () => {
      const { acc, id } = await setup();
      await patch(id, full({ shPaid: true, paidSubcontractor: true, postingAccountId: acc }));
      expect(await balance(acc)).toBe(1_000_000 + 80_000 - 40_000);

      const res = await patch(id, full({ shPaid: false, paidSubcontractor: true }));
      expect(res.statusCode).toBe(200);
      expect((res.json() as { postedKinds: string[] }).postedKinds).toEqual(['paid_subcontractor']);
      expect(await balance(acc)).toBe(1_000_000 - 40_000); // 收入回退，支出保留

      const txs = await txOf(acc);
      expect(txs).toHaveLength(1); // 收入流水已被删除，只剩支出
      expect(txs[0]!.type).toBe('expense');
      expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM project_posting WHERE project_id=? AND kind='qx_received'").get(id)).toEqual({ n: 0 });
      expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='tx' AND action='delete'").get()).toEqual({ n: 1 });
    });

    it('项目入账生成的流水不能单独编辑/删除（409 TX_LINKED_TO_PROJECT）；回退后项目状态与流水一致', async () => {
      const { acc, id } = await setup();
      await patch(id, full({ paidSubcontractor: true, postingAccountId: acc }));
      const [tx] = await txOf(acc);
      expect((await ctx.app.inject({ url: `/api/transactions/${tx!.id}` })).json()).toMatchObject({ linkedToProject: true });
      const body = { occurredOn: '2026-01-10', type: 'expense', amount: 1, accountId: acc };

      const edit = await patchJson(`/api/transactions/${tx!.id}`, body);
      expect(edit.statusCode).toBe(409);
      expect(edit.json()).toMatchObject({ code: 'TX_LINKED_TO_PROJECT' });
      expect((await delJson(`/api/transactions/${tx!.id}`)).statusCode).toBe(409);
      expect(await balance(acc)).toBe(1_000_000 - 40_000); // 都没改动
      expect(await txOf(acc)).toHaveLength(1);

      // 在项目里回退后，流水才被删除，项目状态同步
      const res = await patch(id, full({ paidSubcontractor: false }));
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ paidSubcontractor: false, postedKinds: [] });
      expect(await txOf(acc)).toHaveLength(0);
    });

    it('回退后可再次入账，且按当时的金额重新生成一笔新流水', async () => {
      const { acc, id } = await setup();
      await patch(id, full({ shPaid: true, postingAccountId: acc }));
      await patch(id, full({ shPaid: false }));
      await patch(id, full({ shPaid: false, qxReceived: 90_000 })); // 回退后可以改金额
      await patch(id, full({ shPaid: true, qxReceived: 90_000, postingAccountId: acc }));
      expect(await balance(acc)).toBe(1_000_000 + 90_000);
      const txs = await txOf(acc);
      expect(txs).toHaveLength(1); // 回退时旧流水已删除，只有重新入账的这一笔
      expect(txs.map((t) => t.lines[0]!.amount)).toEqual([90_000]);
    });

    it('缺少入账账户 / 金额为 0 / 账户已归档：拒绝，且项目与流水都不变（原子性）', async () => {
      const { acc, id } = await setup();
      const noAcc = await patch(id, full({ shPaid: true, region: '不应保存' }));
      expect(noAcc.statusCode).toBe(400);
      expect(noAcc.json()).toMatchObject({ code: 'POSTING_ACCOUNT_REQUIRED' });

      const zero = await patch(id, full({ shPaid: true, qxReceived: 0, postingAccountId: acc }));
      expect(zero.statusCode).toBe(400);

      const bad = await patch(id, full({ shPaid: true, postingAccountId: 'not-exist', region: '不应保存' }));
      expect(bad.statusCode).toBe(404);

      // 同时有两个字段入账，第二笔失败（账户不存在）：第一笔也必须回滚
      expect((await txOf(acc))).toHaveLength(0);
      const p = (await ctx.app.inject({ url: `/api/projects/${id}` })).json() as { region: string; shPaid: boolean; postedKinds: string[] };
      expect(p).toMatchObject({ region: '陇南', shPaid: false, postedKinds: [] });
      expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM project_posting').get()).toEqual({ n: 0 });
      expect(await balance(acc)).toBe(1_000_000);
    });

    it('按字段分别指定入账信息（postings）：收入与支出各入各的账户、各自的日期，互不覆盖；支付下家带自己的往来单位', async () => {
      const { acc, id } = await setup();
      const acc2 = (await makeAccount('第二账户', 500_000)).id;
      const res = await patch(
        id,
        full({
          shPaid: true,
          paidSubcontractor: true,
          postingAccountId: undefined,
          postingCounterpartyId: undefined,
          postings: {
            qx_received: { accountId: acc, date: '2026-05-01' },
            paid_subcontractor: { accountId: acc2, date: '2026-05-02', counterpartyId: cpId }
          }
        })
      );
      expect(res.statusCode).toBe(200);
      // 收入入第一账户、分包费入第二账户
      expect(await balance(acc)).toBe(1_000_000 + 80_000);
      expect(await balance(acc2)).toBe(500_000 - 40_000);
      const row = async (kind: string) =>
        (await ctx.db.get(
          'SELECT t.occurred_on AS d, t.counterparty_id AS cp FROM project_posting p JOIN tx t ON t.id=p.tx_id WHERE p.project_id=? AND p.kind=?',
          id, kind
        )) as { d: string; cp: string | null };
      expect(await row('qx_received')).toMatchObject({ d: '2026-05-01' });
      expect(await row('paid_subcontractor')).toEqual({ d: '2026-05-02', cp: cpId });
      // 审计里记录了各笔入账的账户
      const audit = JSON.parse((await sql(ctx.db, "SELECT payload FROM audit_log WHERE entity='project' AND entity_id=? AND action='update' ORDER BY seq DESC LIMIT 1").get(id) as { payload: string }).payload) as {
        postings: Array<{ kind: string; accountId?: string }>;
      };
      expect(audit.postings.find((p) => p.kind === 'qx_received')!.accountId).toBe(acc);
      expect(audit.postings.find((p) => p.kind === 'paid_subcontractor')!.accountId).toBe(acc2);
    });

    it('postings 缺项回退到顶层 postingAccountId / postingDate；postings 中的账户优先于顶层；某个字段没有账户 400', async () => {
      const { acc, id } = await setup();
      const acc2 = (await makeAccount('第二账户', 500_000)).id;
      // 只有支付陈沛在 postings 里指定了账户，企信收到钱回退到顶层账户 / 日期
      expect(
        (await patch(id, full({ shPaid: true, paidChenPei: true, postingAccountId: acc, postingDate: '2026-06-01', postings: { paid_chen_pei: { accountId: acc2 } } }))).statusCode
      ).toBe(200);
      expect(await balance(acc)).toBe(1_000_000 + 80_000);
      expect(await balance(acc2)).toBe(500_000 - 5_000);
      const d = await sql(ctx.db, "SELECT t.occurred_on AS d FROM project_posting p JOIN tx t ON t.id=p.tx_id WHERE p.project_id=? AND p.kind='qx_received'").get(id) as { d: string };
      expect(d.d).toBe('2026-06-01');

      // 回退后再试：一个字段有账户、另一个字段既没有 postings 也没有顶层账户 -> 400，且整体不入账
      await patch(id, full({ shPaid: false, paidChenPei: false }));
      const before = (await txOf(acc)).length + (await txOf(acc2)).length;
      const bad = await patch(id, full({ shPaid: true, paidChenPei: true, postingAccountId: undefined, postings: { paid_chen_pei: { accountId: acc2 } } }));
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ code: 'POSTING_ACCOUNT_REQUIRED' });
      expect((await txOf(acc)).length + (await txOf(acc2)).length).toBe(before);
      // postings 里的非法日期 / 不存在的账户同样被拒
      expect((await patch(id, full({ shPaid: true, postings: { qx_received: { accountId: acc, date: '2026-02-30' } } }))).statusCode).toBe(400);
      expect((await patch(id, full({ shPaid: true, postings: { qx_received: { accountId: 'nope' } } }))).statusCode).toBe(404);
    });

    it('「支付下家」切换为是必须选往来单位：缺少 400 POSTING_COUNTERPARTY_REQUIRED，不存在/已删除 404；项目与流水都不变；其它字段入账不需要往来单位', async () => {
      const { acc, id } = await setup();
      const missing = await patch(id, full({ paidSubcontractor: true, postingAccountId: acc, postingCounterpartyId: undefined, region: '不应保存' }));
      expect(missing.statusCode).toBe(400);
      expect(missing.json()).toMatchObject({ code: 'POSTING_COUNTERPARTY_REQUIRED' });
      expect((await patch(id, full({ paidSubcontractor: true, postingAccountId: acc, postingCounterpartyId: 'nope' }))).statusCode).toBe(404);
      // 已被删除（归档）的往来单位同样不可用
      const gone = ((await post('/api/counterparties', { name: '已删下家' })).json() as { id: string }).id;
      expect((await delJson(`/api/counterparties/${gone}`)).statusCode).toBe(200);
      expect((await patch(id, full({ paidSubcontractor: true, postingAccountId: acc, postingCounterpartyId: gone }))).statusCode).toBe(404);
      expect(await txOf(acc)).toHaveLength(0);
      expect(await balance(acc)).toBe(1_000_000);
      expect(((await ctx.app.inject({ url: `/api/projects/${id}` })).json() as { region: string }).region).toBe('陇南');

      // 企信收到钱 / 支付陈沛不需要选往来单位（固定为上海院 / 陈沛）；即使传了别的单位也被忽略，不会写到流水上
      expect((await patch(id, full({ shPaid: true, paidChenPei: true, postingAccountId: acc, postingCounterpartyId: cpId }))).statusCode).toBe(200);
      const listed = ((await ctx.app.inject({ url: `/api/transactions?accountId=${acc}&limit=100` })).json() as { items: Array<{ type: string; counterparty: string }> }).items;
      expect(listed).toHaveLength(2);
      expect(listed.find((t) => t.type === 'income')!.counterparty).toBe('上海院');
      expect(listed.find((t) => t.type === 'expense')!.counterparty).toBe('陈沛');
    });

    it('已入账的字段可以改对应金额：原流水金额同步调整、余额随之变化，并在流水备注留下修改记录；未入账字段的金额照常可改', async () => {
      const { acc, id } = await setup();
      await patch(id, full({ shPaid: true, paidSubcontractor: true, postingAccountId: acc }));
      const [income0] = (await txOf(acc)).filter((t) => t.type === 'income');

      // 改企信实收 80,000 -> 99,999：同一笔流水改金额，不新增流水
      const res = await patch(id, full({ shPaid: true, paidSubcontractor: true, qxReceived: 99_999 }));
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ qxReceived: 99_999, postedKinds: expect.arrayContaining(['qx_received', 'paid_subcontractor']) });
      const txs = await txOf(acc);
      expect(txs).toHaveLength(2);
      const income = txs.find((t) => t.type === 'income')!;
      expect(income.id).toBe(income0!.id); // 还是原来那一笔
      expect(income.lines[0]!.amount).toBe(99_999);
      expect(await balance(acc)).toBe(1_000_000 + 99_999 - 40_000);
      // 备注里有一行修改记录：旧金额、新金额、来源
      expect(income.note).toMatch(/金额由 800\.00 调整为 999\.99/);
      expect(income.note).toContain('入账项目');
      // 第一行仍是入账时写入的「批次合同动作」，修改记录追加在其后
      expect(income.note.split('\n')[0]).toBe('未分批HT-1企信收到钱');
      // 没改的那笔不留修改记录，只有入账备注
      expect(txs.find((t) => t.type === 'expense')!.note).toBe('未分批HT-1支付下家甲');

      // 再改一次：备注追加第二条修改记录，前面的保留
      await patch(id, full({ shPaid: true, paidSubcontractor: true, qxReceived: 70_000 }));
      const again = (await txOf(acc)).find((t) => t.type === 'income')!;
      expect(again.note.split('\n')).toHaveLength(3);
      expect(again.note.split('\n')[0]).toBe('未分批HT-1企信收到钱');
      expect(again.note).toMatch(/金额由 800\.00 调整为 999\.99[\s\S]*金额由 999\.99 调整为 700\.00/);
      expect(await balance(acc)).toBe(1_000_000 + 70_000 - 40_000);

      // 支出方向的字段：金额变化后仍是支出（分录保持为负）
      await patch(id, full({ shPaid: true, paidSubcontractor: true, qxReceived: 70_000, qxSubcontractFee: 41_000 }));
      expect((await txOf(acc)).find((t) => t.type === 'expense')!.lines[0]!.amount).toBe(-41_000);
      expect(await balance(acc)).toBe(1_000_000 + 70_000 - 41_000);

      // 金额没变就不产生记录（保存其他字段、合同价等）
      const noteBefore = (await txOf(acc)).find((t) => t.type === 'income')!.note;
      expect((await patch(id, full({ shPaid: true, paidSubcontractor: true, qxReceived: 70_000, qxSubcontractFee: 41_000, region: '改了区域', contractPrice: 123 }))).statusCode).toBe(200);
      expect((await txOf(acc)).find((t) => t.type === 'income')!.note).toBe(noteBefore);

      // 每次调整都写 tx 审计（含前后金额）和项目审计里的 adjust 记录
      const adjAudits = await sql(ctx.db, "SELECT payload FROM audit_log WHERE entity='tx' AND action='adjust_amount' ORDER BY seq").all() as Array<{ payload: string }>;
      expect(adjAudits).toHaveLength(3);
      expect(JSON.parse(adjAudits[0]!.payload)).toMatchObject({ before: { amount: 80_000 }, after: { amount: 99_999 } });
      const projAudit = JSON.parse((await sql(ctx.db, "SELECT payload FROM audit_log WHERE entity='project' AND entity_id=? AND action='update' ORDER BY seq LIMIT 1 OFFSET 1").get(id) as { payload: string }).payload) as {
        postings: Array<{ kind: string; action: string; amount: number; previousAmount?: number }>;
      };
      expect(projAudit.postings).toEqual([expect.objectContaining({ kind: 'qx_received', action: 'adjust', amount: 99_999, previousAmount: 80_000 })]);

      // 未入账字段（陈沛）的金额照常可改，不影响账务
      const ok = await patch(id, full({ shPaid: true, paidSubcontractor: true, qxReceived: 70_000, qxSubcontractFee: 41_000, chenPei: 123 }));
      expect(ok.statusCode).toBe(200);
      expect(await txOf(acc)).toHaveLength(2);
    });

    it('已入账字段的金额改为 0 被拒绝（400）：项目与流水都不变；需先回退入账', async () => {
      const { acc, id } = await setup();
      await patch(id, full({ shPaid: true, postingAccountId: acc }));
      const res = await patch(id, full({ shPaid: true, qxReceived: 0, region: '不应保存' }));
      expect(res.statusCode).toBe(400);
      expect((await txOf(acc))[0]!.lines[0]!.amount).toBe(80_000);
      expect(await balance(acc)).toBe(1_000_000 + 80_000);
      expect(((await ctx.app.inject({ url: `/api/projects/${id}` })).json() as { region: string }).region).toBe('陇南');
    });

    it('已入账金额改动后，流水仍不能单独编辑/删除；回退时按调整后的金额回退，余额恢复', async () => {
      const { acc, id } = await setup();
      await patch(id, full({ shPaid: true, postingAccountId: acc }));
      await patch(id, full({ shPaid: true, qxReceived: 90_000 }));
      const [tx] = await txOf(acc);
      expect((await delJson(`/api/transactions/${tx!.id}`)).statusCode).toBe(409);
      expect((await patch(id, full({ shPaid: false, qxReceived: 90_000 }))).statusCode).toBe(200);
      expect(await txOf(acc)).toHaveLength(0);
      expect(await balance(acc)).toBe(1_000_000);
      const rev = JSON.parse((await sql(ctx.db, "SELECT payload FROM audit_log WHERE entity='project' AND entity_id=? AND action='update' ORDER BY seq DESC LIMIT 1").get(id) as { payload: string }).payload) as {
        postings: Array<{ action: string; amount: number }>;
      };
      expect(rev.postings).toEqual([expect.objectContaining({ action: 'revert', amount: 90_000 })]);
    });

    it('已入账的项目不能删除（409），回退后才能删除', async () => {
      const { acc, id } = await setup();
      await patch(id, full({ paidChenPei: true, postingAccountId: acc }));
      const blocked = await post(`/api/projects/${id}/archive`, {});
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json()).toMatchObject({ code: 'PROJECT_HAS_POSTINGS' });
      await patch(id, full({ paidChenPei: false }));
      expect((await post(`/api/projects/${id}/archive`, {})).statusCode).toBe(200);
    });

    it('历史「是」标记（Excel 导入、无流水）：切回否只改标记，不报错、不动账', async () => {
      const acc = await makeAccount('历史账户', 500_000);
      await ctx.app.inject({
        method: 'POST', url: importUrl('commit'),
        ...multipart(await projectXlsx([['HT-2', '第15批', '陇南', '历史项目', 1000, 800, 400, 50, 350, '是', '是', '否']], PROJECT_HEADERS_FULL))
      });
      const proj = ((await ctx.app.inject({ url: '/api/projects' })).json() as Array<{ id: string; shPaid: boolean; postedKinds: string[] }>)[0]!;
      expect(proj.shPaid).toBe(true);
      expect(proj.postedKinds).toEqual([]); // 导入不记账
      expect(await txOf(acc.id)).toHaveLength(0);
      const res = await patch(proj.id, full({ name: '历史项目', shPaid: false, paidSubcontractor: true }));
      expect(res.statusCode).toBe(200);
      expect(await txOf(acc.id)).toHaveLength(0);
      expect(await balance(acc.id)).toBe(500_000);
    });

    it('再次导入：已入账字段的标记与金额不被覆盖，其余字段照常覆盖；导入不生成流水', async () => {
      const { acc, id } = await setup();
      await patch(id, full({ shPaid: true, postingAccountId: acc }));
      const m = multipart(await projectXlsx([['HT-NEW', '第16批', '天水', '入账项目', 2000, 1, 999, 77, 666, '否', '是', '否']], PROJECT_HEADERS_FULL));
      const pre = (await ctx.app.inject({ method: 'POST', url: importUrl('preview'), ...m })).json() as Record<string, unknown>;
      expect(pre).toMatchObject({ toUpdate: 1, toUpdatePartially: 1 });
      const res = await ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...m });
      expect(res.json()).toMatchObject({ updated: 1, skippedPosted: 1 });

      const p = (await ctx.app.inject({ url: `/api/projects/${id}` })).json() as Record<string, unknown>;
      expect(p).toMatchObject({
        shPaid: true, qxReceived: 80_000, // 已入账：标记与金额保持
        contractNo: 'HT-NEW', region: '天水', contractPrice: 200_000, qxSubcontractFee: 99_900, chenPei: 7_700, // 其余被覆盖
        paidSubcontractor: true // 未入账的字段按 Excel 覆盖，但只是标记
      });
      expect(await txOf(acc)).toHaveLength(1); // 导入没有新增流水
      expect(await balance(acc)).toBe(1_000_000 + 80_000);
    });

    it('入账日期：流水的发生日期取 postingDate（多笔共用），省略时用当天；非法日期返回 400 且不入账', async () => {
      const { acc, id } = await setup();
      const res = await patch(id, full({ shPaid: true, paidSubcontractor: true, postingAccountId: acc, postingDate: '2026-03-15' }));
      expect(res.statusCode).toBe(200);
      const txs = await txOf(acc);
      expect(txs).toHaveLength(2);
      const dates = (await ctx.db.all('SELECT occurred_on AS d FROM tx WHERE id = ANY(?)', txs.map((t) => t.id))) as Array<{ d: string }>;
      expect(dates.map((r) => r.d)).toEqual(['2026-03-15', '2026-03-15']);
      const audit = JSON.parse((await sql(ctx.db, "SELECT payload FROM audit_log WHERE entity_id=? AND action='update' ORDER BY seq DESC LIMIT 1").get(id) as { payload: string }).payload) as {
        postings: Array<{ date?: string }>;
      };
      expect(audit.postings.map((x) => x.date)).toEqual(['2026-03-15', '2026-03-15']);

      // 再入账一笔、不传日期：用服务器当天（本地日期）
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const localToday = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      await patch(id, full({ shPaid: true, paidSubcontractor: true, paidChenPei: true, postingAccountId: acc }));
      const row = await sql(ctx.db, "SELECT t.occurred_on AS d FROM project_posting p JOIN tx t ON t.id=p.tx_id WHERE p.project_id=? AND p.kind='paid_chen_pei'").get(id) as { d: string };
      expect(row.d).toBe(localToday);

      // 非法日期：格式不对、2月30日、空串。先回退上面的入账，再用非法日期尝试，应全部被拒且不产生新流水
      await patch(id, full({ shPaid: false, paidSubcontractor: false, paidChenPei: false }));
      const before = (await txOf(acc)).length;
      for (const bad of ['2026/03/15', '2026-02-30', '2026-13-01', '', '昨天']) {
        const r = await patch(id, full({ shPaid: true, postingAccountId: acc, postingDate: bad }));
        expect(r.statusCode, `postingDate=${JSON.stringify(bad)}`).toBe(400);
      }
      expect(await txOf(acc)).toHaveLength(before);
    });

    it('审计：入账与回退都记录在项目的 update 审计里（含流水 id、金额、动作）', async () => {
      const { acc, id } = await setup();
      await patch(id, full({ shPaid: true, postingAccountId: acc }));
      await patch(id, full({ shPaid: false }));
      const rows = await sql(ctx.db, "SELECT payload FROM audit_log WHERE entity='project' AND entity_id=? AND action='update' ORDER BY created_at, seq").all(id) as Array<{ payload: string }>;
      expect(rows).toHaveLength(2);
      const [a, b] = rows.map((r) => JSON.parse(r.payload) as { postings: Array<{ kind: string; action: string; txId: string; amount: number }> });
      expect(a!.postings).toEqual([expect.objectContaining({ kind: 'qx_received', action: 'post', amount: 80_000 })]);
      expect(b!.postings).toEqual([expect.objectContaining({ kind: 'qx_received', action: 'revert', amount: 80_000 })]);
      expect(a!.postings[0]!.txId).toBe(b!.postings[0]!.txId); // 回退的正是入账的那一笔
    });
  });

  describe('批量重算金额（POST /api/projects/batch-recalc）', () => {
    const patch = (id: string, body: unknown) =>
      ctx.app.inject({ method: 'PATCH', url: `/api/projects/${id}`, payload: body as object });
    const getProject = async (id: string) => (await ctx.app.inject({ url: `/api/projects/${id}` })).json() as Record<string, unknown> & { id: string; postedKinds: string[] };
    const balance = async (accId: string) => ((await ctx.app.inject({ url: `/api/accounts/${accId}` })).json() as { balance: number }).balance;
    const txOf = async (accId: string) =>
      ((await ctx.app.inject({ url: `/api/transactions?accountId=${accId}&limit=100` })).json() as {
        items: Array<{ id: string; type: string; lines: Array<{ amount: number }>; note: string }>;
      }).items;
    const recalc = (items: unknown[]) => post('/api/projects/batch-recalc', { items });
    const calc = (id: string, over: Record<string, number> = {}) => ({
      id, qxReceived: 90_000, qxSubcontractFee: 60_000, chenPei: 4_500, qxProfit: 25_500, ...over
    });

    /** 一个批次 + 合同 + n 个项目（金额 80_000/40_000/5_000/35_000）；返回项目 id 与入账账户 */
    async function seedProjects(n: number, batchNo = 1) {
      const acc = (await post('/api/accounts', { name: `批量账户${batchNo}`, type: 'bank', bankName: 'B', accountNo: `${batchNo}`, openingBalance: 1_000_000, openedOn: '2000-01-01' })).json() as { id: string };
      const batchId = ((await post('/api/batches', { batchNo })).json() as { id: string }).id;
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const p = (await post('/api/projects', {
          region: '天水', name: `批量项目${batchNo}-${i + 1}`, contractPrice: 100_000, qxReceived: 80_000, qxSubcontractFee: 40_000, chenPei: 5_000, qxProfit: 35_000
        })).json() as { id: string };
        ids.push(p.id);
      }
      const contract = (await post('/api/contracts', {
        batchId, contractNo: `HT-B${batchNo}`, projects: ids.map((projectId) => ({ projectId, contractPrice: 100_000 }))
      })).json() as { id: string };
      return { acc: acc.id, batchId, contractId: contract.id, ids };
    }
    /** 按项目当前数据 + 覆盖项走一次 PATCH（入账用） */
    async function setFlags(id: string, acc: string, flags: { shPaid?: boolean; paidSubcontractor?: boolean; paidChenPei?: boolean }) {
      const p = await getProject(id);
      const cp = ((await post('/api/counterparties', { name: `下家-${id}` })).json() as { id: string }).id;
      const res = await patch(id, { ...p, shPaid: false, paidSubcontractor: false, paidChenPei: false, ...flags, postingAccountId: acc, postingCounterpartyId: cp, postingDate: '2026-03-15' });
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    }

    it('未入账的项目：只改项目上的四个金额，合同价与标记不变，不产生流水', async () => {
      const { acc, ids } = await seedProjects(2);
      const res = await recalc([calc(ids[0]!), calc(ids[1]!, { qxReceived: 70_000, qxSubcontractFee: 50_000, chenPei: 3_500, qxProfit: 16_500 })]);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ adjustedTransactions: 0 });
      expect(await getProject(ids[0]!)).toMatchObject({ contractPrice: 100_000, qxReceived: 90_000, qxSubcontractFee: 60_000, chenPei: 4_500, qxProfit: 25_500, shPaid: false });
      expect(await getProject(ids[1]!)).toMatchObject({ qxReceived: 70_000, qxProfit: 16_500 });
      expect(await txOf(acc)).toHaveLength(0);
      expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='project' AND action='batch_recalc'").get()).toEqual({ n: 2 });
    });

    it('已入账的字段：同步调整对应流水金额（余额随之变化）并在流水备注留下「批量计算」记录；未入账字段不动账', async () => {
      const { acc, ids } = await seedProjects(2);
      await setFlags(ids[0]!, acc, { shPaid: true, paidSubcontractor: true }); // 项目 1：企信实收、支付下家已入账
      await setFlags(ids[1]!, acc, { paidChenPei: true }); // 项目 2：只有陈沛已入账
      expect(await balance(acc)).toBe(1_000_000 + 80_000 - 40_000 - 5_000);

      const res = await recalc([calc(ids[0]!), calc(ids[1]!)]);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ adjustedTransactions: 3 }); // 项目1 两笔 + 项目2 一笔
      expect(await balance(acc)).toBe(1_000_000 + 90_000 - 60_000 - 4_500);

      const txs = await txOf(acc);
      expect(txs).toHaveLength(3); // 没有新增流水，都是原流水改金额
      const amounts = txs.map((t) => t.lines[0]!.amount).sort((a, b) => a - b);
      expect(amounts).toEqual([-60_000, -4_500, 90_000]);
      for (const t of txs) expect(t.note).toMatch(/批量计算/);
      expect(txs.find((t) => t.type === 'income')!.note).toMatch(/金额由 800\.00 调整为 900\.00/);
      // 项目 2 的企信实收未入账：项目上的金额更新了，但没有对应流水
      expect(await getProject(ids[1]!)).toMatchObject({ qxReceived: 90_000, postedKinds: ['paid_chen_pei'] });

      // 流水审计 + 项目审计的 adjust 记录
      expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='tx' AND action='adjust_amount'").get()).toEqual({ n: 3 });
      const a = JSON.parse((await sql(ctx.db, "SELECT payload FROM audit_log WHERE entity='project' AND entity_id=? AND action='batch_recalc'").get(ids[0]!) as { payload: string }).payload) as {
        before: { qxReceived: number }; after: { qxReceived: number }; postings: Array<{ kind: string; action: string; previousAmount: number; amount: number }>;
      };
      expect(a.before.qxReceived).toBe(80_000);
      expect(a.after.qxReceived).toBe(90_000);
      expect(a.postings).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'qx_received', action: 'adjust', previousAmount: 80_000, amount: 90_000 })]));
    });

    it('已入账字段重算后金额没变：不产生流水记录；再次批量计算会继续追加记录', async () => {
      const { acc, ids } = await seedProjects(1);
      await setFlags(ids[0]!, acc, { shPaid: true });
      const same = calc(ids[0]!, { qxReceived: 80_000 });
      expect((await recalc([same])).json()).toMatchObject({ adjustedTransactions: 0 });
      expect((await txOf(acc))[0]!.note).toBe('第1批HT-B1企信收到钱'); // 只有入账备注，没有修改记录
      expect((await recalc([calc(ids[0]!)])).json()).toMatchObject({ adjustedTransactions: 1 });
      expect((await recalc([calc(ids[0]!, { qxReceived: 95_000 })])).json()).toMatchObject({ adjustedTransactions: 1 });
      const lines = (await txOf(acc))[0]!.note.split('\n');
      expect(lines).toHaveLength(3); // 入账备注 + 两条修改记录
      expect(lines[0]).toBe('第1批HT-B1企信收到钱');
    });

    it('整批原子：任一项目失败（不存在 / 已入账字段算出 0）则全部回滚，项目与流水都不变', async () => {
      const { acc, ids } = await seedProjects(2);
      await setFlags(ids[1]!, acc, { shPaid: true });

      const missing = await recalc([calc(ids[0]!), calc('不存在的项目')]);
      expect(missing.statusCode).toBe(404);

      const zero = await recalc([calc(ids[0]!), calc(ids[1]!, { qxReceived: 0 })]);
      expect(zero.statusCode).toBe(400);
      expect(zero.json().message).toContain('已入账');

      expect(await getProject(ids[0]!)).toMatchObject({ qxReceived: 80_000 }); // 第一个项目也没被改
      expect((await txOf(acc))[0]!.lines[0]!.amount).toBe(80_000);
      expect(await balance(acc)).toBe(1_000_000 + 80_000);
      expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('batch_recalc','adjust_amount')").get()).toEqual({ n: 0 });
    });

    it('存档批次整批只读：命中存档批次的项目拒绝（409 BATCH_SEALED），其他项目也不被修改', async () => {
      const a = await seedProjects(1, 1);
      const b = await seedProjects(1, 2);
      // 存档要求所有项目三项都为是
      for (const [acc, id] of [[a.acc, a.ids[0]!], [b.acc, b.ids[0]!]] as const) await setFlags(id, acc, { shPaid: true, paidSubcontractor: true, paidChenPei: true });
      expect((await post('/api/batches/seal', { batchIds: [a.batchId] })).statusCode).toBe(200);

      const res = await recalc([calc(b.ids[0]!), calc(a.ids[0]!)]);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'BATCH_SEALED' });
      expect(await getProject(b.ids[0]!)).toMatchObject({ qxReceived: 80_000 });
      expect(await getProject(a.ids[0]!)).toMatchObject({ qxReceived: 80_000 });
    });

    it('入参校验：空列表、项目重复、负数/小数金额 -> 400', async () => {
      const { ids } = await seedProjects(1);
      expect((await recalc([])).statusCode).toBe(400);
      expect((await recalc([calc(ids[0]!), calc(ids[0]!)])).statusCode).toBe(400);
      expect((await recalc([calc(ids[0]!, { qxReceived: -1 })])).statusCode).toBe(400);
      expect((await recalc([calc(ids[0]!, { chenPei: 1.5 })])).statusCode).toBe(400);
      expect(await getProject(ids[0]!)).toMatchObject({ qxReceived: 80_000 });
    });

    it('批量重算后，被调整的流水仍受项目入账保护（不能单独编辑/删除）；回退按调整后的金额', async () => {
      const { acc, ids } = await seedProjects(1);
      await setFlags(ids[0]!, acc, { paidSubcontractor: true });
      await recalc([calc(ids[0]!)]);
      const [tx] = await txOf(acc);
      expect((await ctx.app.inject({ method: 'DELETE', url: `/api/transactions/${tx!.id}` })).statusCode).toBe(409);
      const p = await getProject(ids[0]!);
      expect((await patch(ids[0]!, { ...p, paidSubcontractor: false })).statusCode).toBe(200);
      expect(await txOf(acc)).toHaveLength(0);
      expect(await balance(acc)).toBe(1_000_000);
    });
  });

  it('新建项目接口只接受完整字段（缺字段 400）；可下载导入模板', async () => {
    expect((await post('/api/projects', { name: 'x' })).statusCode).toBe(400);
    const tpl = await ctx.app.inject({ url: '/api/projects/import/template' });
    expect(tpl.statusCode).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(tpl.rawPayload as unknown as ArrayBuffer);
    expect(wb.worksheets[0]!.getRow(1).values).toEqual([undefined, ...PROJECT_TEMPLATE_HEADERS]);
    // 模板本身必须能被导入
    const m = multipart(Buffer.from(tpl.rawPayload));
    expect((await ctx.app.inject({ method: 'POST', url: importUrl('commit'), ...m })).json()).toMatchObject({ created: 2 });
  });
});

describe('批次管理', () => {
  const patch = (url: string, body: unknown) => ctx.app.inject({ method: 'PATCH', url, payload: body as object });
  const get = async (url: string) => (await ctx.app.inject({ url })).json();
  const mk = async (batchNo: number, note?: string) => (await post('/api/batches', { batchNo, note })).json() as { id: string; batchNo: number };

  it('新增批次：批次号必须是 1 以上的整数且唯一，备注可选；列表按批次号倒序；写审计', async () => {
    const res = await post('/api/batches', { batchNo: 15, note: '  第十五批  ' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ batchNo: 15, note: '第十五批', contractCount: 0, projectCount: 0, totalPrice: 0, qxReceived: 0, qxProfit: 0 });
    await mk(3);
    await mk(20);
    expect(((await get('/api/batches')) as Array<{ batchNo: number }>).map((b) => b.batchNo)).toEqual([20, 15, 3]);
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='batch' AND action='create'").get()).toEqual({ n: 3 });

    const dup = await post('/api/batches', { batchNo: 15 });
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({ code: 'DUPLICATE_BATCH_NO' });
  });

  it('批次号异常输入一律 400：0、负数、小数、字符串、null、缺失、超大值；备注超长', async () => {
    for (const batchNo of [0, -1, 1.5, '15', null, undefined, true, 100_001, 1e15, Number.MAX_SAFE_INTEGER]) {
      expect((await post('/api/batches', { batchNo })).statusCode, `batchNo=${String(batchNo)}`).toBe(400);
    }
    expect((await post('/api/batches', { batchNo: 1, note: 'x'.repeat(201) })).statusCode).toBe(400);
    expect((await post('/api/batches', {})).statusCode).toBe(400);
    expect((await get('/api/batches')).length).toBe(0); // 失败都不落库
    expect((await post('/api/batches', { batchNo: 100_000 })).statusCode).toBe(201); // 上限边界合法
  });

  it('修改批次：改备注、改批次号（重复被拒、非法值被拒）；不存在 404', async () => {
    const b = await mk(1);
    const other = await mk(2);
    const ok = await patch(`/api/batches/${b.id}`, { batchNo: 1, note: '改备注' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ batchNo: 1, note: '改备注' });
    expect((await patch(`/api/batches/${b.id}`, { batchNo: 2 })).statusCode).toBe(409);
    expect((await patch(`/api/batches/${b.id}`, { batchNo: 0 })).statusCode).toBe(400);
    expect((await patch('/api/batches/nope', { batchNo: 9 })).statusCode).toBe(404);
    expect(await get(`/api/batches/${other.id}`)).toMatchObject({ batchNo: 2 });
  });

  it('删除批次 = 归档：只有批次下没有合同才能删；批次号可复用；重复删除 404；写审计', async () => {
    const b = await mk(5);
    const del = await post(`/api/batches/${b.id}/archive`, {});
    expect(del.statusCode).toBe(200);
    expect(await sql(ctx.db, 'SELECT archived FROM batch WHERE id = ?').get(b.id)).toEqual({ archived: 1 }); // 物理上仍在
    expect((await get('/api/batches')).length).toBe(0);
    expect((await ctx.app.inject({ url: `/api/batches/${b.id}` })).statusCode).toBe(404);
    expect((await post(`/api/batches/${b.id}/archive`, {})).statusCode).toBe(404);
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='batch' AND action='archive'").get()).toEqual({ n: 1 });
    expect((await post('/api/batches', { batchNo: 5 })).statusCode).toBe(201); // 归档后批次号可复用
  });
});

describe('区域（甘肃电信 / 安徽铁通）：批次归属区域，安徽铁通用年份', () => {
  const get = async (url: string) => (await ctx.app.inject({ url })).json();
  const patch = (url: string, body: unknown) => ctx.app.inject({ method: 'PATCH', url, payload: body as object });
  const GS = '甘肃电信';
  const AH = '安徽铁通';
  const q = encodeURIComponent;
  const mkProject = async (name: string, area: string, price: number) =>
    (
      await post('/api/projects', {
        area, region: '天水', name, contractPrice: price, qxReceived: price / 2, qxSubcontractFee: 0, chenPei: 0, qxProfit: price / 4
      })
    ).json() as { id: string };
  const mkBatch = async (batchNo: number, area?: string) =>
    ((await post('/api/batches', { batchNo, area })).json() as { id: string }).id;
  const contractReq = (batchId: string, contractNo: string, items: Array<{ id: string; price: number }>) => ({
    batchId, contractNo, projects: items.map((i) => ({ projectId: i.id, contractPrice: i.price }))
  });
  const mkContract = async (batchId: string, contractNo: string, items: Array<{ id: string; price: number }>) =>
    (await post('/api/contracts', contractReq(batchId, contractNo, items))).json() as { id: string };

  it('新增批次：省略 area = 甘肃电信；安徽铁通批次存年份；返回 area；区域内批次号 / 年份唯一，两区域互不冲突', async () => {
    const gs = await post('/api/batches', { batchNo: 15 });
    expect(gs.statusCode).toBe(201);
    expect(gs.json()).toMatchObject({ area: GS, batchNo: 15 });
    const ah = await post('/api/batches', { batchNo: 2009, area: AH, note: '  老年份 ' });
    expect(ah.statusCode).toBe(201);
    expect(ah.json()).toMatchObject({ area: AH, batchNo: 2009, note: '老年份', contractCount: 0, projectCount: 0 });

    // 同一区域内唯一；跨区域同号不冲突（甘肃第 15 批 与 安徽 15 不在年份范围，改用同一个甘肃年份数字验证）
    expect((await post('/api/batches', { batchNo: 2009, area: AH })).statusCode).toBe(409);
    expect((await post('/api/batches', { batchNo: 15 })).statusCode).toBe(409);
    expect((await post('/api/batches', { batchNo: 2009 })).statusCode).toBe(201); // 甘肃的批次号 2009 与安徽的 2009 年互不冲突

    // 审计带区域
    expect(await sql(ctx.db, "SELECT payload FROM audit_log WHERE entity='batch' AND action='create' ORDER BY seq LIMIT 2").all()).toEqual([
      { payload: expect.stringContaining(GS) },
      { payload: expect.stringContaining(AH) }
    ]);
  });

  it('安徽铁通的年份范围 1990 ~ 2100 的整数；甘肃电信仍是批次号 1 ~ 100000；非法区域 400', async () => {
    for (const batchNo of [1989, 2101, 15, 0, 1.5]) {
      expect((await post('/api/batches', { batchNo, area: AH })).statusCode, `安徽 ${String(batchNo)}`).toBe(400);
    }
    for (const batchNo of [1990, 2100]) expect((await post('/api/batches', { batchNo, area: AH })).statusCode).toBe(201); // 边界合法
    expect((await post('/api/batches', { batchNo: 0 })).statusCode).toBe(400);
    expect((await post('/api/batches', { batchNo: 100_000 })).statusCode).toBe(201);
    expect((await post('/api/batches', { batchNo: 3, area: '别处' })).statusCode).toBe(400);
  });

  it('批次列表 ?area= 只返回该区域的批次（可与 sealed 组合），不传 = 全部；单个批次可跨区域取', async () => {
    const g1 = await mkBatch(1);
    const g2 = await mkBatch(2);
    const a1 = await mkBatch(2009, AH);
    const a2 = await mkBatch(2010, AH);
    const ids = async (qs: string) => ((await get(`/api/batches${qs}`)) as Array<{ id: string }>).map((b) => b.id);
    expect(await ids(`?area=${q(GS)}`)).toEqual([g2, g1]); // 批次号倒序
    expect(await ids(`?area=${q(AH)}`)).toEqual([a2, a1]); // 年份倒序
    expect((await ids('')).sort()).toEqual([g1, g2, a1, a2].sort());
    expect(await ids(`?area=${q(AH)}&sealed=true`)).toEqual([]);
    expect(await get(`/api/batches/${a1}`)).toMatchObject({ id: a1, area: AH, batchNo: 2009 });
    expect((await ctx.app.inject({ url: '/api/batches?area=别处' })).statusCode).toBe(400);
  });

  it('修改批次：安徽铁通改年份（同步其下项目的 batchNo、同区域内唯一、范围校验）；区域不能改', async () => {
    const p = await mkProject('安徽甲', AH, 4_000);
    const b = await mkBatch(2009, AH);
    const other = await mkBatch(2010, AH);
    await mkContract(b, 'HT-AH', [{ id: p.id, price: 4_000 }]);
    expect(await get(`/api/projects/${p.id}`)).toMatchObject({ batchNo: 2009 });

    expect((await patch(`/api/batches/${b}`, { batchNo: 2010 })).statusCode).toBe(409); // 与同区域其他年份冲突
    expect((await patch(`/api/batches/${b}`, { batchNo: 15 })).statusCode).toBe(400); // 不在年份范围
    const ok = await patch(`/api/batches/${b}`, { batchNo: 2011, note: '改年份' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ area: AH, batchNo: 2011, note: '改年份' });
    expect(await get(`/api/projects/${p.id}`)).toMatchObject({ batchNo: 2011 });
    expect((await patch(`/api/batches/${b}`, { batchNo: 2011, area: GS })).statusCode).toBe(400); // 区域不能改
    expect((await patch(`/api/batches/${b}`, { batchNo: 2011, area: AH })).statusCode).toBe(200); // 传相同的区域没问题
    expect(await get(`/api/batches/${other}`)).toMatchObject({ batchNo: 2010 });
  });

  it('合同：区域严格一致——项目区域必须等于批次区域（新增 / 加入 / 换批次 / 换合同 / 改项目区域都校验）', async () => {
    const gs = await mkProject('甘肃甲', GS, 1_000);
    const ah = await mkProject('安徽甲', AH, 4_000);
    const gsBatch = await mkBatch(1);
    const ahBatch = await mkBatch(2009, AH);

    // 新增合同：跨区域放项目一律 409 AREA_MISMATCH，且不落库
    const bad1 = await post('/api/contracts', contractReq(gsBatch, 'HT-X', [{ id: ah.id, price: 4_000 }]));
    expect(bad1.statusCode).toBe(409);
    expect(bad1.json()).toMatchObject({ code: 'AREA_MISMATCH' });
    expect((await post('/api/contracts', contractReq(ahBatch, 'HT-X', [{ id: gs.id, price: 1_000 }]))).statusCode).toBe(409);
    expect((await post('/api/contracts', contractReq(ahBatch, 'HT-X', [{ id: ah.id, price: 4_000 }, { id: gs.id, price: 1_000 }]))).statusCode).toBe(409);
    expect(await get('/api/contracts')).toEqual([]);
    expect(await get(`/api/projects/${ah.id}`)).toMatchObject({ contractId: null });

    // 同区域正常
    const ahC = await mkContract(ahBatch, 'HT-AH', [{ id: ah.id, price: 4_000 }]);
    const gsC = await mkContract(gsBatch, 'HT-GS', [{ id: gs.id, price: 1_000 }]);
    expect(ahC).toMatchObject({ area: AH, batchNo: 2009, projectCount: 1 });

    // 往合同里加另一区域的项目 / 把合同移到另一区域的批次：拒绝
    const gs2 = await mkProject('甘肃乙', GS, 2_000);
    const addBad = await patch(`/api/contracts/${(ahC as { id: string }).id}`, {
      contractNo: 'HT-AH', projects: [{ projectId: gs2.id, contractPrice: 2_000 }]
    });
    expect(addBad.statusCode).toBe(409);
    expect(addBad.json()).toMatchObject({ code: 'AREA_MISMATCH' });
    const moveBad = await patch(`/api/contracts/${(gsC as { id: string }).id}`, { batchId: ahBatch, contractNo: 'HT-GS', projects: [] });
    expect(moveBad.statusCode).toBe(409);
    expect(await get(`/api/contracts/${(gsC as { id: string }).id}`)).toMatchObject({ batchId: gsBatch, area: GS });

    // 已归入合同的项目不能把区域改成与批次不同；未归入合同的项目可以随意改
    const body = (name: string, area: string) => ({
      area, region: '天水', name, contractPrice: 4_000, qxReceived: 0, qxSubcontractFee: 0, chenPei: 0, qxProfit: 0,
      paidSubcontractor: false, paidChenPei: false
    });
    const changeArea = await patch(`/api/projects/${ah.id}`, body('安徽甲', GS));
    expect(changeArea.statusCode).toBe(409);
    expect(changeArea.json()).toMatchObject({ code: 'AREA_MISMATCH' });
    expect((await patch(`/api/projects/${gs2.id}`, body('甘肃乙', AH))).statusCode).toBe(200);

    // 换合同：不能换到另一区域的合同下
    const ah2 = await mkProject('安徽乙', AH, 8_000);
    const ahBatch2 = await mkBatch(2010, AH);
    const ahC2 = await mkContract(ahBatch2, 'HT-AH2', [{ id: ah2.id, price: 8_000 }]);
    const moveProj = await patch(`/api/projects/${ah2.id}`, { ...body('安徽乙', AH), contractId: (gsC as { id: string }).id });
    expect(moveProj.statusCode).toBe(409);
    expect((await patch(`/api/projects/${ah2.id}`, { ...body('安徽乙', AH), contractId: (ahC as { id: string }).id })).statusCode).toBe(200);
    expect(ahC2).toMatchObject({ area: AH });
  });

  it('合同列表 ?area= 只返回属于该区域批次的合同；合同带 area；批次汇总不再跨区域', async () => {
    const gs = await mkProject('甘肃甲', GS, 1_000);
    const ah1 = await mkProject('安徽甲', AH, 4_000);
    const ah2 = await mkProject('安徽乙', AH, 8_000);
    const gsBatch = await mkBatch(1);
    const ahBatch = await mkBatch(2009, AH);
    await mkContract(gsBatch, 'HT-GS', [{ id: gs.id, price: 1_000 }]);
    await mkContract(ahBatch, 'HT-AH', [{ id: ah1.id, price: 4_000 }, { id: ah2.id, price: 8_000 }]);

    type C = { contractNo: string; area: string; batchNo: number; totalPrice: number; projectCount: number };
    const list = async (qs: string) => (await get(`/api/contracts${qs}`)) as C[];
    expect((await list('')).map((c) => c.contractNo).sort()).toEqual(['HT-AH', 'HT-GS']);
    expect(await list(`?area=${q(GS)}`)).toEqual([expect.objectContaining({ contractNo: 'HT-GS', area: GS, batchNo: 1 })]);
    expect(await list(`?area=${q(AH)}`)).toEqual([
      expect.objectContaining({ contractNo: 'HT-AH', area: AH, batchNo: 2009, totalPrice: 12_000, projectCount: 2 })
    ]);
    expect(await list(`?batchId=${ahBatch}&area=${q(GS)}`)).toEqual([]); // 组合：该批次不属于该区域
    expect(await get(`/api/batches/${ahBatch}`)).toMatchObject({ contractCount: 1, projectCount: 2, totalPrice: 12_000 });
    expect((await ctx.app.inject({ url: '/api/contracts?area=别处' })).statusCode).toBe(400);
  });

  it('项目列表 ?area= 只返回该区域的项目；可与 settled / contractId 组合；非法区域 400', async () => {
    const ah = await mkProject('安徽甲', AH, 4_000);
    await mkProject('甘肃甲', GS, 1_000);
    await mkProject('安徽未结算', AH, 700);
    const c = await mkContract(await mkBatch(2009, AH), 'HT-AH', [{ id: ah.id, price: 4_000 }]);
    const names = async (qs: string) => ((await get(`/api/projects${qs}`)) as Array<{ name: string }>).map((p) => p.name).sort();
    expect(await names(`?area=${q(AH)}`)).toEqual(['安徽未结算', '安徽甲'].sort());
    expect(await names(`?area=${q(AH)}&settled=false`)).toEqual(['安徽未结算']);
    expect(await names(`?contractId=${c.id}&area=${q(GS)}`)).toEqual([]);
    expect(await names('')).toHaveLength(3);
    expect((await ctx.app.inject({ url: '/api/projects?area=别处' })).statusCode).toBe(400);
  });

  it('存档：存档批次整批只读的提示用区域标题（安徽铁通显示「2009 年」）；存档 / 取消存档与区域无关', async () => {
    const p = await mkProject('安徽甲', AH, 4_000);
    const b = await mkBatch(2009, AH);
    await mkContract(b, 'HT-AH', [{ id: p.id, price: 4_000 }]);
    const empty = await mkBatch(2010, AH);
    expect((await post('/api/batches/seal', { batchIds: [empty] })).statusCode).toBe(200);
    expect((await ctx.app.inject({ url: `/api/batches?sealed=true&area=${q(AH)}` })).json()).toEqual([expect.objectContaining({ id: empty })]);
    const sealedWrite = await patch(`/api/batches/${empty}`, { batchNo: 2012 });
    expect(sealedWrite.statusCode).toBe(409);
    expect((sealedWrite.json() as { message: string }).message).toContain('2010 年');
    expect((await post(`/api/batches/${empty}/unseal`, {})).statusCode).toBe(200);
  });
});

describe('Excel 导入：区域 + 批次列（甘肃电信 = 批次号，安徽铁通 = 年份）', () => {
  const GS = '甘肃电信';
  const AH = '安徽铁通';
  const batches = async () => (await ctx.app.inject({ url: '/api/batches' })).json() as Array<{ area: string; batchNo: number; contractCount: number }>;
  // projectXlsx 的列顺序见该辅助函数：合同编号、批次、地市、项目名称、…；这里用带「区域」的专用构造
  const withArea = async (rows: Array<[string, string, string, string, string]>) => {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('s');
    ws.addRow(['合同编号', '批次', '区域', '地市', '项目名称', '合同价']);
    for (const [no, batch, area, region, name] of rows) ws.addRow([no, batch, area, region, name, 100]);
    return Buffer.from(await wb.xlsx.writeBuffer());
  };
  const commitArea = async (rows: Array<[string, string, string, string, string]>) =>
    ctx.app.inject({ method: 'POST', url: '/api/projects/import/commit', ...multipart(await withArea(rows)) });

  it('安徽铁通写「2009年」/ 2009：在安徽铁通下自动建年份批次；甘肃写「第15批」建批次号；两区域同号互不冲突', async () => {
    const res = await commitArea([
      ['HT-AH1', '2009年', AH, '合肥', '安徽甲'],
      ['HT-AH2', '2010', AH, '合肥', '安徽乙'],
      ['HT-GS1', '第15批', GS, '天水', '甘肃甲'],
      ['HT-GS2', '2009', GS, '天水', '甘肃乙'] // 甘肃的第 2009 批，与安徽的 2009 年互不冲突
    ]);
    expect(res.statusCode).toBe(201);
    const list = await batches();
    expect(list.map((b) => `${b.area}:${b.batchNo}`).sort()).toEqual([`${AH}:2009`, `${AH}:2010`, `${GS}:15`, `${GS}:2009`].sort());
    const contracts = (await ctx.app.inject({ url: '/api/contracts' })).json() as Array<{ contractNo: string; area: string; batchNo: number }>;
    expect(contracts.find((c) => c.contractNo === 'HT-AH1')).toMatchObject({ area: AH, batchNo: 2009 });
    expect(contracts.find((c) => c.contractNo === 'HT-GS2')).toMatchObject({ area: GS, batchNo: 2009 });
    expect((await ctx.app.inject({ url: '/api/projects' })).json()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: '安徽甲', area: AH, batchNo: 2009 })])
    );
  });

  it('批次写法与区域不符、年份越界、安徽铁通新合同没填批次、同一新合同区域不一致：按行报错，整批不入库', async () => {
    const cases: Array<[Array<[string, string, string, string, string]>, string]> = [
      [[['HT-1', '第3批', AH, '合肥', '甲']], '年份'],
      [[['HT-1', '15', AH, '合肥', '甲']], '年份必须是'],
      [[['HT-1', '2200年', AH, '合肥', '甲']], '年份必须是'],
      [[['HT-1', '2009年', GS, '天水', '甲']], '批次号'],
      [[['HT-1', '', AH, '合肥', '甲']], '必须填写批次'],
      [[['HT-1', '2009年', AH, '合肥', '甲'], ['HT-1', '第3批', GS, '天水', '乙']], '不一致']
    ];
    for (const [rows, hint] of cases) {
      const res = await commitArea(rows);
      expect(res.statusCode, hint).toBe(422);
    }
    expect((await ctx.app.inject({ url: '/api/projects' })).json()).toEqual([]);
    expect(await batches()).toEqual([]);
    const pv = await ctx.app.inject({ method: 'POST', url: '/api/projects/import/preview', ...multipart(await withArea([['HT-1', '第3批', AH, '合肥', '甲']])) });
    expect((pv.json() as { errors: Array<{ message: string }> }).errors[0]!.message).toContain('不能写成');
  });

  it('已有合同属于另一区域的批次：项目区域不一致按行报错', async () => {
    expect((await commitArea([['HT-AH1', '2009年', AH, '合肥', '安徽甲']])).statusCode).toBe(201);
    const res = await commitArea([['HT-AH1', '', GS, '天水', '甘肃甲']]);
    expect(res.statusCode).toBe(422);
    expect(await batches()).toHaveLength(1);
  });
});

describe('未结算项目 / 已结算项目（同一张 project 表，按「合同」字段是否有值区分）', () => {
  const patch = (url: string, body: unknown) => ctx.app.inject({ method: 'PATCH', url, payload: body as object });
  const get = async (url: string) => (await ctx.app.inject({ url })).json();
  const body = (over: Record<string, unknown> = {}) => ({
    region: '  南山区 ',
    name: '  测试项目A ',
    contractPrice: 1_000_000,
    qxReceived: 500_000,
    qxSubcontractFee: 200_000,
    chenPei: 50_000,
    qxProfit: 250_000,
    ...over
  });
  const mk = async (over: Record<string, unknown> = {}) => (await post('/api/projects', body(over))).json() as { id: string };
  const count = (action: string) =>
    sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='project' AND action=?").get(action);
  const names = async (qs: string) => ((await get(`/api/projects${qs}`)) as Array<{ name: string }>).map((p) => p.name).sort();

  it('新建项目：不归属合同（未结算）、企信收到钱 = 否、不入账；文本去空白、金额按整数分原样保存；写审计', async () => {
    const res = await post('/api/projects', body());
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      region: '南山区',
      name: '测试项目A',
      contractPrice: 1_000_000,
      qxReceived: 500_000,
      qxSubcontractFee: 200_000,
      chenPei: 50_000,
      qxProfit: 250_000,
      shPaid: false,
      paidSubcontractor: false,
      paidChenPei: false,
      contractId: null,
      postedKinds: []
    });
    expect(await count('create')).toEqual({ n: 1 });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 });
  });

  it('新建项目不接收「企信收到钱」：请求里带了也被忽略，固定为否', async () => {
    const res = await post('/api/projects', body({ name: '带了也忽略', shPaid: true }));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ shPaid: false, postedKinds: [] });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 });
  });

  it('settled 筛选：已结算 = 有合同，未结算 = 没有合同；不传返回全部', async () => {
    // 导入：有合同编号 = 已结算，没有 = 未结算（「企信收到钱」只是标记）
    await ctx.app.inject({
      method: 'POST',
      url: '/api/projects/import/commit',
      ...multipart(
        await projectXlsx([
          ['HT-1', '第1批', '天水', '已结算甲', 100, 80, 0, 0, 0, '否', '否'],
          ['HT-1', '第1批', '天水', '已结算乙', 100, 80, 0, 0, 0, '否', '否'],
          ['', '', '天水', '未结算丙', 100, 80, 0, 0, 0, '否', '否']
        ])
      )
    });
    await mk({ name: '新建丁' }); // 新建的项目也是未结算

    expect(await names('?settled=true')).toEqual(['已结算乙', '已结算甲'].sort());
    expect(await names('?settled=false')).toEqual(['未结算丙', '新建丁'].sort());
    expect(await names('')).toHaveLength(4);
    // 与 contractId 组合：合同下的项目再按结算筛选
    const cid = ((await get('/api/contracts')) as Array<{ id: string }>)[0]!.id;
    expect(await names(`?contractId=${cid}&settled=true`)).toEqual(['已结算乙', '已结算甲'].sort());
    expect(await names(`?contractId=${cid}&settled=false`)).toEqual([]);
    // 非法取值 400
    expect((await ctx.app.inject({ url: '/api/projects?settled=maybe' })).statusCode).toBe(400);
  });

  it('归入合同 = 项目从未结算项目表移到已结算项目表；归入不入账，企信收到钱保持否', async () => {
    const a = await mk({ name: '项目甲' });
    await mk({ name: '项目乙' });
    expect(await names('?settled=false')).toEqual(['项目乙', '项目甲'].sort());
    expect(await names('?settled=true')).toEqual([]);

    const batch = ((await post('/api/batches', { batchNo: 1 })).json() as { id: string }).id;
    const res = await post('/api/contracts', {
      batchId: batch,
      contractNo: 'HT-1',
      projects: [{ projectId: a.id, contractPrice: 1_000_000 }]
    });
    expect(res.statusCode).toBe(201);

    expect(await names('?settled=false')).toEqual(['项目乙']);
    expect(await names('?settled=true')).toEqual(['项目甲']);
    expect(await get(`/api/projects/${a.id}`)).toMatchObject({ shPaid: false, contractNo: 'HT-1', postedKinds: [] });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 }); // 归入合同不记任何流水
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM project_posting').get()).toEqual({ n: 0 });
  });

  it('归入合同后，把「企信收到钱」切换为是才按企信实收入账；切回否则回退；之后才能删除项目', async () => {
    const a = await mk({ name: '项目甲', qxReceived: 500_000 });
    const acc = await makeAccount('入账户', 100_000);
    const batch = ((await post('/api/batches', { batchNo: 1 })).json() as { id: string }).id;
    await post('/api/contracts', { batchId: batch, contractNo: 'HT-1', projects: [{ projectId: a.id, contractPrice: 1_000_000 }] });

    const full = { ...body({ name: '项目甲' }), paidSubcontractor: false, paidChenPei: false };
    const on = await patch(`/api/projects/${a.id}`, { ...full, shPaid: true, postingAccountId: acc.id, postingDate: '2026-03-15' });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ shPaid: true, postedKinds: ['qx_received'] });
    expect(await sql(ctx.db, "SELECT type, occurred_on AS d FROM tx").all()).toEqual([{ type: 'income', d: '2026-03-15' }]);
    const bal = async () => ((await get('/api/accounts')) as Array<{ id: string; balance: number }>).find((x) => x.id === acc.id)!.balance;
    expect(await bal()).toBe(100_000 + 500_000); // 企信实收入账
    // 入账流水：内置分类「项目收入」，往来单位固定为上海院；备注「批次合同动作」
    const listed = ((await get('/api/transactions?limit=100')) as { items: Array<{ categoryName: string; counterparty: string; note: string }> }).items;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ categoryName: '项目收入', counterparty: '上海院', note: '第1批HT-1企信收到钱' });
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='project' AND entity_id=? AND action='update'").get(a.id)).toEqual({ n: 1 });

    // 已入账不能直接删除项目
    expect((await post(`/api/projects/${a.id}/archive`, {})).json()).toMatchObject({ code: 'PROJECT_HAS_POSTINGS' });
    // 切回否 = 回退入账
    const off = await patch(`/api/projects/${a.id}`, { ...full, shPaid: false });
    expect(off.json()).toMatchObject({ shPaid: false, postedKinds: [] });
    expect(await bal()).toBe(100_000);
    expect((await post(`/api/projects/${a.id}/archive`, {})).statusCode).toBe(200);
  });

  it('新建项目的校验：名称必填且在未归档项目中唯一；金额必须是非负整数分；失败不落库', async () => {
    expect((await post('/api/projects', body({ name: '   ' }))).statusCode).toBe(400);
    expect((await post('/api/projects', body({ name: undefined }))).statusCode).toBe(400);
    for (const field of ['contractPrice', 'qxReceived', 'qxSubcontractFee', 'chenPei', 'qxProfit']) {
      for (const v of [1.5, -1, '100', null, undefined]) {
        expect((await post('/api/projects', body({ [field]: v }))).statusCode, `${field}=${String(v)}`).toBe(400);
      }
    }
    expect((await get('/api/projects')).length).toBe(0);

    await mk({ name: '重名项目' });
    const dup = await post('/api/projects', body({ name: '重名项目' }));
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({ code: 'DUPLICATE_NAME' });
    expect((await get('/api/projects')).length).toBe(1);
  });

  it('未结算项目的编辑与删除：省略 shPaid 保持「否」且不入账；删除 = 归档，物理上仍在', async () => {
    const p = await mk();
    const ok = await patch(`/api/projects/${p.id}`, {
      ...body({ name: '改名', chenPei: 60_000 }),
      paidSubcontractor: false,
      paidChenPei: false
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ name: '改名', chenPei: 60_000, shPaid: false, postedKinds: [] });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 });

    expect((await post(`/api/projects/${p.id}/archive`, {})).statusCode).toBe(200);
    expect(await sql(ctx.db, 'SELECT archived FROM project WHERE id = ?').get(p.id)).toEqual({ archived: 1 });
    expect(await names('?settled=false')).toEqual([]);
    expect(await count('archive')).toEqual({ n: 1 });
  });

  it('Excel 导入：识别「企信收到钱」列（仅「是」为真，只打标记不入账）；缺列时新增为否、更新保持原值', async () => {
    const commitRows = async (rows: unknown[][], headers: string[]) =>
      ctx.app.inject({ method: 'POST', url: '/api/projects/import/commit', ...multipart(await projectXlsx(rows, headers)) });
    const full = (no: string, name: string, paid: string) => [no, '', '天水', name, 100, 0, 0, 0, 0, paid, '否', '否', ''];
    expect((await commitRows([full('HT-1', '导入甲', '是'), full('HT-1', '导入乙', '否'), full('HT-1', '导入丙', 'yes')], PROJECT_HEADERS_FULL)).statusCode).toBe(201);
    const list = (await get('/api/projects')) as Array<{ name: string; shPaid: boolean; contractPrice: number }>;
    const by = (n: string) => list.find((p) => p.name === n)!;
    expect(by('导入甲')).toMatchObject({ shPaid: true });
    expect(by('导入乙')).toMatchObject({ shPaid: false });
    expect(by('导入丙')).toMatchObject({ shPaid: false });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 }); // 导入不入账

    // 缺列：更新已有项目保持原值，新增为否
    expect((await commitRows([['导入甲', 200], ['导入丁', 300]], ['项目名称', '合同价'])).statusCode).toBe(201);
    const after = (await get('/api/projects')) as Array<{ name: string; shPaid: boolean; contractPrice: number }>;
    expect(after.find((p) => p.name === '导入甲')).toMatchObject({ contractPrice: 20_000, shPaid: true }); // Excel 里的元 -> 整数分
    expect(after.find((p) => p.name === '导入丁')).toMatchObject({ shPaid: false });

    // 有这一列且单元格为空 = 明确置为否
    expect((await commitRows([full('HT-1', '导入甲', '')], PROJECT_HEADERS_FULL)).statusCode).toBe(201);
    expect(((await get('/api/projects')) as Array<{ name: string; shPaid: boolean }>).find((p) => p.name === '导入甲')).toMatchObject({ shPaid: false });
  });

  it('可选区域：未结算与已结算项目的区域并集，去重去空排序；归档后不再出现', async () => {
    const a = await mk({ region: '天水', name: 'A' });
    await mk({ region: '陇南', name: 'B' });
    await mk({ region: '天水', name: 'C' });
    await mk({ region: '', name: 'D' });
    expect(await get('/api/projects/regions')).toEqual(['天水', '陇南'].sort());
    await post(`/api/projects/${a.id}/archive`, {});
    expect(await get('/api/projects/regions')).toEqual(['天水', '陇南'].sort()); // 另一个「天水」仍在
  });
});

describe('合同管理', () => {
  const patch = (url: string, body: unknown) => ctx.app.inject({ method: 'PATCH', url, payload: body as object });
  const get = async (url: string) => (await ctx.app.inject({ url })).json();
  const mkBatch = async (batchNo: number) => ((await post('/api/batches', { batchNo })).json() as { id: string }).id;
  /** 入账账户：只有把项目的「企信收到钱」切换为是时才需要（项目归入合同本身不入账） */
  let payAcc: string | undefined;
  beforeEach(() => {
    payAcc = undefined; // 每个测试都是全新的内存库
  });
  const payAccount = async () => (payAcc ??= (await makeAccount('入账户', 0)).id);
  /** 新增合同：归入合同不入账，所以不需要入账账户 */
  const mkContract = async (batchId: string, contractNo: string, projects: Array<{ projectId: string; contractPrice: number }>) =>
    post('/api/contracts', { batchId, contractNo, projects });
  /** 把项目的「企信收到钱」切换为是：按企信实收入账（项目必须已归入合同） */
  const markPaid = async (projectId: string) => {
    const p = await get(`/api/projects/${projectId}`);
    const res = await patch(`/api/projects/${projectId}`, { ...p, shPaid: true, postingAccountId: await payAccount(), postingDate: '2026-03-15' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ shPaid: true, postedKinds: ['qx_received'] });
  };
  /** 切回否 = 回退入账（流水删除）。已入账的项目不能直接删除，测试里要删除合同下已入账的项目时先调用它 */
  const unpay = async (projectId: string) => {
    const p = await get(`/api/projects/${projectId}`);
    const res = await patch(`/api/projects/${projectId}`, { ...p, shPaid: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ shPaid: false, postedKinds: [] });
  };
  /** 编辑合同 */
  const editContract = async (id: string, body: Record<string, unknown>) => patch(`/api/contracts/${id}`, body);

  /** 导入若干项目：合同编号为空 = 未结算（不归入合同） */
  async function importProjects(rows: unknown[][]) {
    const res = await ctx.app.inject({ method: 'POST', url: '/api/projects/import/commit', ...multipart(await projectXlsx(rows)) });
    expect(res.statusCode).toBe(201);
    const list = (await get('/api/projects')) as Array<{ id: string; name: string }>;
    return (name: string) => list.find((p) => p.name === name)!.id;
  }
  // 企信实收默认 800 元；这里的 contractNo 通常留空（未结算），再由测试用例把项目归入合同
  const row = (contractNo: string, name: string, price = 0) => [contractNo, '', '天水', name, price, 800, 0, 0, 0, '否', '否'];

  it('新增合同：归属批次，从未结算项目里挑选并设置合同价，合同总价 = 各项目合同价之和（整数分）；归入不入账；项目批次号随合同', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙'), row('', '项目丙')]);
    const batchId = await mkBatch(7);
    const res = await mkContract(batchId, 'HT-100', [{ projectId: id('项目甲'), contractPrice: 100_010 }, { projectId: id('项目乙'), contractPrice: 20_005 }]);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ contractNo: 'HT-100', batchId, batchNo: 7, totalPrice: 120_015, projectCount: 2 });
    // 合同汇总企信实收 / 企信利润：其下项目之和（整数分），列表接口同样返回
    expect(res.json()).toMatchObject({ qxReceived: 160_000, qxProfit: 0 });
    expect(((await get(`/api/contracts?batchId=${batchId}`)) as Array<{ qxReceived: number; qxProfit: number }>)[0]).toMatchObject({ qxReceived: 160_000, qxProfit: 0 });
    expect(res.json().projects.map((p: { name: string }) => p.name).sort()).toEqual(['项目乙', '项目甲']);

    // 项目：归入合同、合同价被设置、批次号 = 合同所属批次；企信收到钱保持否，没有入账记录
    expect(await get(`/api/projects/${id('项目甲')}`)).toMatchObject({
      contractNo: 'HT-100', batchNo: 7, contractPrice: 100_010, shPaid: false, postedKinds: []
    });
    expect(await get(`/api/projects/${id('项目乙')}`)).toMatchObject({ shPaid: false, postedKinds: [] });
    // 归入合同不记任何流水，不产生入账关联、不改账户余额
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM project_posting').get()).toEqual({ n: 0 });
    // 未选的项目不受影响：仍是未结算、不归属合同
    expect(await get(`/api/projects/${id('项目丙')}`)).toMatchObject({ contractId: null, contractNo: '', batchNo: null, shPaid: false, postedKinds: [] });
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='contract' AND action='create'").get()).toEqual({ n: 1 });
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='project' AND action='settle'").get()).toEqual({ n: 0 });
  });

  it('新增合同不再需要入账账户，也不再要求企信实收大于 0：实收为 0 的项目照样可以归入合同；请求里带 settlement 被忽略', async () => {
    const id = await importProjects([row('', '项目甲'), ['', '', '天水', '零实收项目', 0, 0, 0, 0, 0, '否', '否']]);
    const b = await mkBatch(1);
    const res = await post('/api/contracts', {
      batchId: b, contractNo: 'HT-1',
      projects: [{ projectId: id('项目甲'), contractPrice: 1 }, { projectId: id('零实收项目'), contractPrice: 1 }],
      settlement: { accountId: await payAccount(), date: '2026-03-15' } // 旧客户端可能还会带：被忽略，不入账
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ projectCount: 2 });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 });
    expect(await get(`/api/projects/${id('零实收项目')}`)).toMatchObject({ contractNo: 'HT-1', shPaid: false, postedKinds: [] });
  });

  it('新增合同的校验：必须指定存在的批次、编号必填且唯一、至少一个项目、项目必须存在且未归入其他合同、不能重复选同一项目', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙')]);
    const b = await mkBatch(1);
    const one = [{ projectId: id('项目甲'), contractPrice: 100 }];
    expect((await post('/api/contracts', { contractNo: 'HT-1', projects: one })).statusCode).toBe(400); // 没有 batchId
    expect((await post('/api/contracts', { batchId: '', contractNo: 'HT-1', projects: one })).statusCode).toBe(400);
    expect((await mkContract('nope', 'HT-1', one)).statusCode).toBe(404); // 批次不存在
    expect((await mkContract(b, '  ', one)).statusCode).toBe(400);
    expect((await mkContract(b, 'HT-1', [])).statusCode).toBe(400);
    expect((await mkContract(b, 'HT-1', [{ projectId: 'nope', contractPrice: 1 }])).statusCode).toBe(404);
    expect((await mkContract(b, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 1.5 }])).statusCode).toBe(400);
    expect((await mkContract(b, 'HT-1', [...one, ...one])).statusCode).toBe(400);
    expect((await get('/api/contracts')).length).toBe(0); // 失败都不落库

    expect((await mkContract(b, 'HT-1', one)).statusCode).toBe(201);
    const dupNo = await mkContract(b, 'HT-1', [{ projectId: id('项目乙'), contractPrice: 1 }]);
    expect(dupNo.statusCode).toBe(409);
    expect(dupNo.json()).toMatchObject({ code: 'DUPLICATE_CONTRACT_NO' });
    const taken = await mkContract(b, 'HT-2', one);
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ code: 'PROJECT_ALREADY_IN_CONTRACT' });
    expect((await get('/api/contracts')).length).toBe(1);
  });

  it('新增合同只能挑未结算项目（没有合同的项目）：已在合同里的项目返回 409，且不落库', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙')]);
    const b = await mkBatch(1);
    expect((await mkContract(b, 'HT-S', [{ projectId: id('项目甲'), contractPrice: 100 }])).statusCode).toBe(201);
    const res = await mkContract(b, 'HT-T', [{ projectId: id('项目乙'), contractPrice: 1 }, { projectId: id('项目甲'), contractPrice: 100 }]);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'PROJECT_ALREADY_IN_CONTRACT' });
    expect((await get('/api/contracts')).length).toBe(1);
    expect(await get(`/api/projects/${id('项目乙')}`)).toMatchObject({ contractId: null }); // 合法的项目乙也没被归入
  });

  it('Excel 导入仍认旧表头「企信支付下家分包费」（旧文件可继续导入，金额不会被当成缺列丢掉），新表头「企信支付下家」同样可用', async () => {
    const legacy = PROJECT_HEADERS.map((h) => (h === '企信支付下家' ? '企信支付下家分包费' : h));
    const r1 = await ctx.app.inject({
      method: 'POST', url: '/api/projects/import/commit',
      ...multipart(await projectXlsx([['', '', '天水', '旧列名项目', 100, 80, 60, 0, 0, '否', '否']], legacy))
    });
    expect(r1.statusCode).toBe(201);
    const r2 = await ctx.app.inject({
      method: 'POST', url: '/api/projects/import/commit',
      ...multipart(await projectXlsx([['', '', '天水', '新列名项目', 100, 80, 60, 0, 0, '否', '否']]))
    });
    expect(r2.statusCode).toBe(201);
    const list = (await get('/api/projects')) as Array<{ name: string; qxSubcontractFee: number }>;
    expect(list.find((p) => p.name === '旧列名项目')!.qxSubcontractFee).toBe(6_000);
    expect(list.find((p) => p.name === '新列名项目')!.qxSubcontractFee).toBe(6_000);
  });

  it('Excel 导入表头「企信收到钱」；旧表头「上海院已支付」仍可识别（旧文件可继续导入，标记不会被当成缺列丢掉）', async () => {
    const withContract = (name: string) => ['HT-IMP', '', '天水', name, 100, 80, 60, 0, 0, '是', '否', '否', ''];
    const legacyHeaders = PROJECT_HEADERS_FULL.map((h) => (h === '企信收到钱' ? '上海院已支付' : h));
    const r1 = await ctx.app.inject({
      method: 'POST', url: '/api/projects/import/commit',
      ...multipart(await projectXlsx([withContract('旧表头项目')], legacyHeaders))
    });
    expect(r1.statusCode, r1.body).toBe(201);
    const r2 = await ctx.app.inject({
      method: 'POST', url: '/api/projects/import/commit',
      ...multipart(await projectXlsx([withContract('新表头项目')], PROJECT_HEADERS_FULL))
    });
    expect(r2.statusCode, r2.body).toBe(201);
    const list = (await get('/api/projects')) as Array<{ name: string; shPaid: boolean }>;
    expect(list.find((p) => p.name === '旧表头项目')!.shPaid).toBe(true);
    expect(list.find((p) => p.name === '新表头项目')!.shPaid).toBe(true);
  });

  it('列表与详情：可按批次过滤合同；详情包含其下所有项目；不存在返回 404', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙'), row('', '项目丙')]);
    const b1 = await mkBatch(1);
    const b2 = await mkBatch(2);
    const created = (await mkContract(b1, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 300 }, { projectId: id('项目乙'), contractPrice: 700 }])).json();
    await mkContract(b2, 'HT-2', [{ projectId: id('项目丙'), contractPrice: 5 }]);

    expect(await get('/api/contracts')).toHaveLength(2);
    expect(await get(`/api/contracts?batchId=${b1}`)).toEqual([
      expect.objectContaining({ id: created.id, contractNo: 'HT-1', batchId: b1, batchNo: 1, totalPrice: 1000, projectCount: 2 })
    ]);
    expect(((await get(`/api/contracts?batchId=${b2}`)) as Array<{ contractNo: string }>).map((c) => c.contractNo)).toEqual(['HT-2']);
    expect((await ctx.app.inject({ url: '/api/contracts?batchId=nope' })).statusCode).toBe(404);

    const detail = await get(`/api/contracts/${created.id}`);
    expect(detail.projects).toHaveLength(2);
    expect(detail.projects[0]).toMatchObject({ id: expect.any(String), name: expect.any(String), contractPrice: expect.any(Number) });
    expect((await ctx.app.inject({ url: '/api/contracts/nope' })).statusCode).toBe(404);
  });

  it('项目列表可按合同过滤；合同不存在返回 404', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙')]);
    const b = await mkBatch(1);
    const c1 = (await mkContract(b, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 1 }])).json();
    expect(((await get(`/api/projects?contractId=${c1.id}`)) as Array<{ name: string }>).map((p) => p.name)).toEqual(['项目甲']);
    expect(await get('/api/projects')).toHaveLength(2);
    expect((await ctx.app.inject({ url: '/api/projects?contractId=nope' })).statusCode).toBe(404);
  });

  it('批次汇总：合同数、项目数、合同总价、企信实收、企信利润按整数分汇总；已删除的项目/合同不计入', async () => {
    const id = await importProjects([
      ['', '', '', '项目甲', 0, 800, 0, 0, 350, '否', '否'],
      ['', '', '', '项目乙', 0, 200, 0, 0, 50, '否', '否'],
      ['', '', '', '项目丙', 0, 1, 0, 0, 1, '否', '否']
    ]);
    const b = await mkBatch(1);
    await mkContract(b, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 300 }, { projectId: id('项目乙'), contractPrice: 700 }]);
    const c2 = (await mkContract(b, 'HT-2', [{ projectId: id('项目丙'), contractPrice: 5 }])).json();
    expect(await get(`/api/batches/${b}`)).toMatchObject({ contractCount: 2, projectCount: 3, totalPrice: 1005, qxReceived: 100_100, qxProfit: 40_100 });

    // 已入账（企信收到钱 = 是）的项目不能直接删除：先切回否（回退入账），再删项目，合同才能删除；
    // 之后两者都不再计入批次汇总
    await markPaid(id('项目丙'));
    expect((await post(`/api/projects/${id('项目丙')}/archive`, {})).json()).toMatchObject({ code: 'PROJECT_HAS_POSTINGS' });
    await unpay(id('项目丙'));
    expect((await post(`/api/projects/${id('项目丙')}/archive`, {})).statusCode).toBe(200);
    expect((await post(`/api/contracts/${c2.id}/archive`, {})).statusCode).toBe(200);
    expect(await get(`/api/batches/${b}`)).toMatchObject({ contractCount: 1, projectCount: 2, totalPrice: 1000, qxReceived: 100_000, qxProfit: 40_000 });
  });

  it('删除批次：批次下还有合同返回 409 且不归档；合同全部删除/移走后才可删', async () => {
    const id = await importProjects([row('', '项目甲')]);
    const b1 = await mkBatch(1);
    const b2 = await mkBatch(2);
    const c = (await mkContract(b1, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 1 }])).json();
    const blocked = await post(`/api/batches/${b1}/archive`, {});
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ code: 'BATCH_HAS_CONTRACTS' });
    expect(await sql(ctx.db, 'SELECT archived FROM batch WHERE id = ?').get(b1)).toEqual({ archived: 0 });

    await patch(`/api/contracts/${c.id}`, { batchId: b2, contractNo: 'HT-1', projects: [] }); // 移走
    expect((await post(`/api/batches/${b1}/archive`, {})).statusCode).toBe(200);
  });

  describe('合同备注', () => {
    const mk = async (note?: string) => {
      const id = await importProjects([row('', '项目甲', 100), row('', '项目乙', 100)]);
      const batchId = await mkBatch(1);
      const res = await post('/api/contracts', {
        batchId, contractNo: 'HT-1', ...(note === undefined ? {} : { note }), projects: [{ projectId: id('项目甲'), contractPrice: 100 }]
      });
      expect(res.statusCode).toBe(201);
      return { id, batchId, contract: res.json() as { id: string; note: string } };
    };

    it('新增合同：备注可省略（= 空字符串），也可填写；会去掉首尾空白；列表与详情都返回备注', async () => {
      const none = await mk();
      expect(none.contract.note).toBe('');
      expect((await get(`/api/contracts/${none.contract.id}`)).note).toBe('');
    });

    it('新增合同带备注：保存并在列表 / 详情里返回', async () => {
      const { batchId, contract } = await mk('  加急合同  ');
      expect(contract.note).toBe('加急合同');
      expect(await get(`/api/contracts/${contract.id}`)).toMatchObject({ note: '加急合同' });
      expect(((await get(`/api/contracts?batchId=${batchId}`)) as Array<{ note: string }>)[0]).toMatchObject({ note: '加急合同' });
    });

    it('编辑合同可修改备注；传空字符串 = 清空；写审计（含修改前后的备注）', async () => {
      const { contract } = await mk('旧备注');
      const edited = await editContract(contract.id, { contractNo: 'HT-1', note: '  新备注 ', projects: [] });
      expect(edited.statusCode).toBe(200);
      expect(edited.json()).toMatchObject({ note: '新备注', contractNo: 'HT-1' });

      expect((await editContract(contract.id, { contractNo: 'HT-1', note: '', projects: [] })).json()).toMatchObject({ note: '' });
      const audit = (await ctx.db.all(
        "SELECT payload FROM audit_log WHERE entity='contract' AND entity_id=? AND action='update' ORDER BY seq",
        contract.id
      )) as Array<{ payload: string }>;
      expect(JSON.parse(audit[0]!.payload)).toMatchObject({ before: { note: '旧备注' }, after: { note: '新备注' } });
      expect(JSON.parse(audit[1]!.payload)).toMatchObject({ before: { note: '新备注' }, after: { note: '' } });
    });

    it('修改合同时省略 note = 保持原值：只改合同价 / 加项目 / 改编号 / 换批次都不会清掉备注', async () => {
      const { id, contract, batchId } = await mk('保留我');
      // 只改合同价
      expect((await editContract(contract.id, { contractNo: 'HT-1', projects: [{ projectId: id('项目甲'), contractPrice: 999 }] })).json()).toMatchObject({ note: '保留我' });
      // 加入新项目
      expect((await editContract(contract.id, { contractNo: 'HT-1', projects: [{ projectId: id('项目乙'), contractPrice: 1 }] })).json()).toMatchObject({ note: '保留我', projectCount: 2 });
      // 改编号、换批次
      const b2 = await mkBatch(2);
      const moved = await editContract(contract.id, { batchId: b2, contractNo: 'HT-9', projects: [] });
      expect(moved.json()).toMatchObject({ note: '保留我', contractNo: 'HT-9', batchId: b2 });
      expect(b2).not.toBe(batchId);
    });

    it('备注最长 200 字：超长 400，边界 200 字可保存；失败不落库', async () => {
      const { contract } = await mk('原备注');
      expect((await editContract(contract.id, { contractNo: 'HT-1', note: 'a'.repeat(201), projects: [] })).statusCode).toBe(400);
      expect((await get(`/api/contracts/${contract.id}`)).note).toBe('原备注');
      expect((await editContract(contract.id, { contractNo: 'HT-1', note: 'a'.repeat(200), projects: [] })).statusCode).toBe(200);
      const b = await mkBatch(3);
      const id = await importProjects([row('', '另一个项目', 1)]);
      expect((await post('/api/contracts', { batchId: b, contractNo: 'HT-X', note: 'b'.repeat(201), projects: [{ projectId: id('另一个项目'), contractPrice: 1 }] })).statusCode).toBe(400);
      expect((await editContract(contract.id, { contractNo: 'HT-1', note: 123, projects: [] })).statusCode).toBe(400);
    });

    it('Excel 导入自动新建的合同备注为空', async () => {
      await importProjects([['HT-IMP', '第5批', '天水', '导入项目', 100, 0, 0, 0, 0, '否', '否', '']]);
      const list = (await get('/api/contracts')) as Array<{ contractNo: string; note: string }>;
      expect(list.find((c) => c.contractNo === 'HT-IMP')).toMatchObject({ note: '' });
    });
  });

  it('编辑合同：可加入未归入任何合同的已有项目（加入不入账）；已归属其他合同/不存在的被拒绝，且整体不落库', async () => {
    await ctx.app.inject({
      method: 'POST', url: '/api/projects/import/commit',
      ...multipart(await projectXlsx([
        ['', '第1批', '天水', '项目甲', 0, 800, 0, 0, 0, '否', '否'],
        ['', '第1批', '天水', '项目乙', 250, 500, 0, 0, 0, '否', '否'],
        ['', '第1批', '天水', '项目丙', 0, 800, 0, 0, 0, '否', '否']
      ]))
    });
    const list = (await get('/api/projects')) as Array<{ id: string; name: string }>;
    const id = (n: string) => list.find((p) => p.name === n)!.id;
    const b = await mkBatch(3);
    const c = (await mkContract(b, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 1_000 }])).json();
    const other = (await mkContract(b, 'HT-2', [{ projectId: id('项目丙'), contractPrice: 50 }])).json();

    // 失败：已归属其他合同 409、不存在 404；同一请求里合法的新增项目也不应落库
    const bad = (projectId: string) => editContract(c.id, {
      contractNo: 'HT-1', projects: [{ projectId: id('项目甲'), contractPrice: 1_000 }, { projectId: id('项目乙'), contractPrice: 1 }, { projectId, contractPrice: 1 }]
    });
    expect((await bad(id('项目丙'))).json()).toMatchObject({ code: 'PROJECT_ALREADY_IN_CONTRACT' });
    expect((await bad('nope')).statusCode).toBe(404);
    expect(await get(`/api/projects/${id('项目乙')}`)).toMatchObject({ contractId: null, contractNo: '', batchNo: null, contractPrice: 25_000 });
    expect(await get(`/api/contracts/${c.id}`)).toMatchObject({ projectCount: 1, totalPrice: 1_000 });
    expect(await get(`/api/contracts/${other.id}`)).toMatchObject({ projectCount: 1, totalPrice: 50 });

    // 成功：加入项目乙并改编号（不需要入账账户）；总价 = 各项目合同价之和；项目批次号 = 合同批次；加入不入账
    const txBefore = (await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get() as { n: number }).n;
    const ok = await editContract(c.id, {
      contractNo: 'HT-1B', projects: [{ projectId: id('项目甲'), contractPrice: 1_000 }, { projectId: id('项目乙'), contractPrice: 30_005 }]
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ contractNo: 'HT-1B', batchNo: 3, projectCount: 2, totalPrice: 31_005 });
    expect(await get(`/api/projects/${id('项目乙')}`)).toMatchObject({ contractId: c.id, contractNo: 'HT-1B', batchNo: 3, contractPrice: 30_005, shPaid: false, postedKinds: [] });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: txBefore }); // 加入合同不产生流水
    const audit = await sql(ctx.db, "SELECT payload FROM audit_log WHERE entity='contract' AND entity_id=? AND action='update'").get(c.id) as { payload: string };
    expect(JSON.parse(audit.payload).addedProjects).toEqual([id('项目乙')]);

    // 请求里未出现的已有项目保持不变（不会被移除）
    const keep = await patch(`/api/contracts/${c.id}`, { contractNo: 'HT-1B', projects: [{ projectId: id('项目乙'), contractPrice: 1 }] });
    expect(keep.json()).toMatchObject({ projectCount: 2, totalPrice: 1_001 });
  });

  it('合同价异常输入：负数、小数分、字符串、null、超大值一律 400，不落库（新增与编辑都校验）', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙')]);
    const b = await mkBatch(1);
    const c = (await mkContract(b, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 100 }])).json();
    const bads: unknown[] = [-1, 1.5, '100', null, undefined, true, [], 1e15, Number.MAX_SAFE_INTEGER, 10_000_000_000 * 100 + 1];
    for (const bad of bads) {
      const body = { batchId: b, contractNo: 'HT-9', projects: [{ projectId: id('项目乙'), contractPrice: bad }] };
      expect((await post('/api/contracts', body)).statusCode, `create ${String(bad)}`).toBe(400);
      expect((await patch(`/api/contracts/${c.id}`, { ...body, contractNo: 'HT-1' })).statusCode, `update ${String(bad)}`).toBe(400);
    }
    // 非法 JSON 数值（NaN / 溢出）不会进入服务层：返回 4xx 而不是 500
    for (const raw of ['{"contractNo":"HT-9","projects":[{"projectId":"x","contractPrice":NaN}]}', '{"contractNo":"HT-9","projects":[{"projectId":"x","contractPrice":1e999}]}']) {
      const res = await ctx.app.inject({ method: 'POST', url: '/api/contracts', headers: { 'content-type': 'application/json' }, payload: raw });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
    }
    expect((await get('/api/contracts')).length).toBe(1);
    expect(await get(`/api/projects/${id('项目乙')}`)).toMatchObject({ contractId: null });
    expect(await get(`/api/contracts/${c.id}`)).toMatchObject({ totalPrice: 100, projectCount: 1 });

    // 边界值合法：0 与上限
    expect((await patch(`/api/contracts/${c.id}`, { contractNo: 'HT-1', projects: [{ projectId: id('项目甲'), contractPrice: 0 }] })).statusCode).toBe(200);
    expect((await patch(`/api/contracts/${c.id}`, { contractNo: 'HT-1', projects: [{ projectId: id('项目甲'), contractPrice: 10_000_000_000 * 100 }] })).statusCode).toBe(200);
  });

  it('编辑合同：改合同编号同步到项目，改各项目合同价后总价随之变化', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙'), row('', '项目丙')]);
    const b = await mkBatch(1);
    const c = (await mkContract(b, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 300 }, { projectId: id('项目乙'), contractPrice: 700 }])).json();
    await mkContract(b, 'HT-2', [{ projectId: id('项目丙'), contractPrice: 50 }]);

    const res = await patch(`/api/contracts/${c.id}`, {
      contractNo: 'HT-1B', projects: [{ projectId: id('项目甲'), contractPrice: 400 }, { projectId: id('项目乙'), contractPrice: 700 }]
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ contractNo: 'HT-1B', totalPrice: 1100 });
    expect(await get(`/api/projects/${id('项目乙')}`)).toMatchObject({ contractNo: 'HT-1B', contractPrice: 700 });

    expect((await patch(`/api/contracts/${c.id}`, { contractNo: 'HT-2', projects: [] })).statusCode).toBe(409); // 与其他合同重号
    expect((await editContract(c.id, { contractNo: 'HT-1B', projects: [{ projectId: id('项目丙'), contractPrice: 1 }] })).statusCode).toBe(409); // 项目丙属于其他合同，不能抢过来
    expect((await patch('/api/contracts/nope', { contractNo: 'X', projects: [] })).statusCode).toBe(404);
    expect(await get(`/api/projects/${id('项目丙')}`)).toMatchObject({ contractPrice: 50 }); // 失败不改动
  });

  it('列表「编辑」弹框的保存方式：projects 传空数组只改合同编号/所属批次，项目与合同价原样不动；编号同步到项目', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙'), row('', '项目丙')]);
    const b1 = await mkBatch(1);
    const b2 = await mkBatch(2);
    const c = (await mkContract(b1, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 300 }, { projectId: id('项目乙'), contractPrice: 700 }])).json();
    await mkContract(b1, 'HT-2', [{ projectId: id('项目丙'), contractPrice: 5 }]);

    // 只改编号
    const renamed = await patch(`/api/contracts/${c.id}`, { batchId: b1, contractNo: 'HT-1X', projects: [] });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ contractNo: 'HT-1X', batchId: b1, projectCount: 2, totalPrice: 1000 });
    expect(await get(`/api/projects/${id('项目乙')}`)).toMatchObject({ contractNo: 'HT-1X', contractPrice: 700, contractId: c.id });

    // 同时改编号和批次
    const both = await patch(`/api/contracts/${c.id}`, { batchId: b2, contractNo: 'HT-1Y', projects: [] });
    expect(both.json()).toMatchObject({ contractNo: 'HT-1Y', batchId: b2, batchNo: 2, projectCount: 2, totalPrice: 1000 });
    expect(await get(`/api/projects/${id('项目甲')}`)).toMatchObject({ contractNo: 'HT-1Y', batchNo: 2, contractPrice: 300 });

    // 校验：空编号 400、与其他合同重号 409、批次不存在 404；失败都不改动
    expect((await patch(`/api/contracts/${c.id}`, { batchId: b2, contractNo: '   ', projects: [] })).statusCode).toBe(400);
    expect((await patch(`/api/contracts/${c.id}`, { batchId: b2, contractNo: 'HT-2', projects: [] })).statusCode).toBe(409);
    expect((await patch(`/api/contracts/${c.id}`, { batchId: 'nope', contractNo: 'HT-1Y', projects: [] })).statusCode).toBe(404);
    expect(await get(`/api/contracts/${c.id}`)).toMatchObject({ contractNo: 'HT-1Y', batchId: b2, projectCount: 2, totalPrice: 1000 });
  });

  it('移动合同到其他批次：合同连同其下项目一起移动，项目批次号同步；批次不存在 404 不落库；省略 batchId 保持不变', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙')]);
    const b1 = await mkBatch(1);
    const b2 = await mkBatch(2);
    const c = (await mkContract(b1, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 300 }, { projectId: id('项目乙'), contractPrice: 700 }])).json();
    const keep = [{ projectId: id('项目甲'), contractPrice: 300 }, { projectId: id('项目乙'), contractPrice: 700 }];

    expect((await patch(`/api/contracts/${c.id}`, { batchId: 'nope', contractNo: 'HT-1', projects: keep })).statusCode).toBe(404);
    expect(await get(`/api/contracts/${c.id}`)).toMatchObject({ batchId: b1, batchNo: 1 });

    const moved = await patch(`/api/contracts/${c.id}`, { batchId: b2, contractNo: 'HT-1', projects: keep });
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({ batchId: b2, batchNo: 2, totalPrice: 1000 });
    expect(await get(`/api/projects/${id('项目乙')}`)).toMatchObject({ batchNo: 2 });
    expect(await get(`/api/contracts?batchId=${b1}`)).toEqual([]);
    expect(await get(`/api/batches/${b1}`)).toMatchObject({ contractCount: 0, projectCount: 0 });
    expect(await get(`/api/batches/${b2}`)).toMatchObject({ contractCount: 1, projectCount: 2, totalPrice: 1000 });

    expect((await patch(`/api/contracts/${c.id}`, { contractNo: 'HT-1', projects: keep })).json()).toMatchObject({ batchId: b2 }); // 省略 -> 不变
  });

  it('修改批次号：同步到其下合同的项目；「未分批」批次不能改号/删除，但可改备注', async () => {
    // 导入时合同编号有、批次为空 -> 落入 0 号「未分批」
    await importProjects([row('HT-X', '项目甲')]);
    const batches = (await get('/api/batches')) as Array<{ id: string; batchNo: number }>;
    const zero = batches.find((x) => x.batchNo === 0)!;
    expect((await patch(`/api/batches/${zero.id}`, { batchNo: 9 })).statusCode).toBe(403);
    expect((await post(`/api/batches/${zero.id}/archive`, {})).statusCode).toBe(403);
    expect((await patch(`/api/batches/${zero.id}`, { batchNo: 0, note: '待整理' })).json()).toMatchObject({ batchNo: 0, note: '待整理' });

    const b = await mkBatch(4);
    const c = (await get('/api/contracts'))[0] as { id: string };
    await patch(`/api/contracts/${c.id}`, { batchId: b, contractNo: 'HT-X', projects: [] });
    const pid = ((await get('/api/projects')) as Array<{ id: string }>)[0]!.id;
    expect(await get(`/api/projects/${pid}`)).toMatchObject({ batchNo: 4 });
    expect((await patch(`/api/batches/${b}`, { batchNo: 40 })).statusCode).toBe(200);
    expect(await get(`/api/projects/${pid}`)).toMatchObject({ batchNo: 40 });
  });

  it('删除合同：合同下还有项目时拒绝（409 CONTRACT_HAS_PROJECTS）且不落库，项目与合同归属原样保留', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙')]);
    const b = await mkBatch(1);
    const c = (await mkContract(b, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 300 }, { projectId: id('项目乙'), contractPrice: 700 }])).json();

    const blocked = await post(`/api/contracts/${c.id}/archive`, {});
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ code: 'CONTRACT_HAS_PROJECTS', message: expect.stringContaining('2 个项目') });
    expect(await sql(ctx.db, 'SELECT archived FROM contract WHERE id = ?').get(c.id)).toEqual({ archived: 0 });
    expect(await get(`/api/contracts/${c.id}`)).toMatchObject({ projectCount: 2, totalPrice: 1000 });
    expect(await get(`/api/projects/${id('项目甲')}`)).toMatchObject({ contractId: c.id, contractNo: 'HT-1', batchNo: 1, contractPrice: 300 });
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='contract' AND action='archive'").get()).toEqual({ n: 0 });

    // 只删掉一个项目后仍有项目，继续拒绝；剩余项目也删除后才允许
    await post(`/api/projects/${id('项目甲')}/archive`, {});
    expect((await post(`/api/contracts/${c.id}/archive`, {})).statusCode).toBe(409);
    expect((await post(`/api/contracts/${c.id}/archive`, {})).json().message).toContain('1 个项目');
  });

  it('删除合同 = 归档：合同内没有项目时才允许；合同编号可复用；写审计；不存在返回 404', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙')]);
    const b = await mkBatch(1);
    // 空合同：没有任何项目（新增合同本身要求至少一个项目，所以通过「删光项目」得到）
    const c = (await mkContract(b, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 300 }])).json();
    expect((await post(`/api/projects/${id('项目甲')}/archive`, {})).statusCode).toBe(200); // 归入合同不入账，可直接删除

    const del = await post(`/api/contracts/${c.id}/archive`, {});
    expect(del.statusCode).toBe(200);
    expect((await get('/api/contracts')).length).toBe(0);
    expect((await ctx.app.inject({ url: `/api/contracts/${c.id}` })).statusCode).toBe(404);
    expect((await post(`/api/contracts/${c.id}/archive`, {})).statusCode).toBe(404);
    expect((await post('/api/contracts/nope/archive', {})).statusCode).toBe(404);
    expect(await sql(ctx.db, 'SELECT archived FROM contract WHERE id = ?').get(c.id)).toEqual({ archived: 1 }); // 物理上仍在
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='contract' AND action='archive'").get()).toEqual({ n: 1 });
    expect((await mkContract(b, 'HT-1', [{ projectId: id('项目乙'), contractPrice: 1 }])).statusCode).toBe(201); // 编号可复用
  });

  it('已入账的项目不能删除，因此其所在合同也不能删除（先回退入账、删除项目后才行）', async () => {
    const id = await importProjects([['', '', '天水', '入账项目', 0, 800, 0, 0, 0, '否', '否']]);
    const b = await mkBatch(1);
    const c = (await mkContract(b, 'HT-1', [{ projectId: id('入账项目'), contractPrice: 1000 }])).json();
    // 归入合同不入账；在项目里把「企信收到钱」切换为是才入账
    expect(await get(`/api/projects/${id('入账项目')}`)).toMatchObject({ shPaid: false, postedKinds: [] });
    await markPaid(id('入账项目'));
    expect(await get(`/api/projects/${id('入账项目')}`)).toMatchObject({ shPaid: true, postedKinds: ['qx_received'] });

    expect((await post(`/api/contracts/${c.id}/archive`, {})).json()).toMatchObject({ code: 'CONTRACT_HAS_PROJECTS' });
    expect((await post(`/api/projects/${id('入账项目')}/archive`, {})).json()).toMatchObject({ code: 'PROJECT_HAS_POSTINGS' });
    expect(await sql(ctx.db, 'SELECT archived FROM contract WHERE id = ?').get(c.id)).toEqual({ archived: 0 });

    // 切回否（回退入账，流水删除）→ 删除项目 → 删除合同
    await unpay(id('入账项目'));
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 });
    expect((await post(`/api/projects/${id('入账项目')}/archive`, {})).statusCode).toBe(200);
    expect((await post(`/api/contracts/${c.id}/archive`, {})).statusCode).toBe(200);
  });

  it('Excel 导入：合同编号不存在时自动创建合同（及批次）并归入；已存在则复用且批次不被 Excel 改动；编号为空保持未结算；合同总价随之汇总', async () => {
    const r = (no: string, batch: string, name: string, price: number) => [no, batch, '', name, price, 0, 0, 0, 0, '否', '否'];
    await importProjects([r('HT-1', '第3批', '项目甲', 100), r('HT-1', '第3批', '项目乙', 200), r('HT-2', '第4批', '项目丙', 50), r('', '', '项目丁', 9)]);
    const list = (await get('/api/contracts')) as Array<{ contractNo: string; batchNo: number; totalPrice: number; projectCount: number }>;
    expect(list.map((c) => c.contractNo).sort()).toEqual(['HT-1', 'HT-2']);
    expect(list.find((c) => c.contractNo === 'HT-1')).toMatchObject({ batchNo: 3, totalPrice: 30_000, projectCount: 2 }); // 100、200 元 = 整数分
    expect(list.find((c) => c.contractNo === 'HT-2')).toMatchObject({ batchNo: 4 });
    const unsettled = ((await get('/api/projects')) as Array<{ name: string; contractId: string | null }>).filter((p) => !p.contractId);
    expect(unsettled.map((p) => p.name)).toEqual(['项目丁']);

    // 再次导入同一合同编号：复用，不重复创建；Excel 里写了别的批次也不会改变已有合同的批次
    await importProjects([r('HT-1', '第9批', '项目戊', 1)]);
    expect((await get('/api/contracts')).length).toBe(2);
    expect(((await get('/api/contracts')) as Array<{ contractNo: string; projectCount: number; batchNo: number }>).find((c) => c.contractNo === 'HT-1')).toMatchObject({ projectCount: 3, batchNo: 3 });
    expect(await get('/api/projects')).toEqual(expect.arrayContaining([expect.objectContaining({ name: '项目戊', batchNo: 3 })]));
    expect(((await get('/api/batches')) as Array<{ batchNo: number }>).map((b) => b.batchNo)).toEqual([4, 3]); // 没有为被忽略的第9批建批次
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='contract' AND action='import_create'").get()).toEqual({ n: 2 });
  });

  it('编辑项目可换合同：合同编号、批次号随新合同同步；未归合同/不存在的合同被拒绝；写审计；不传 contractId 保持不变', async () => {
    const id = await importProjects([row('', '项目甲'), row('', '项目乙'), row('', '项目丙')]);
    const b1 = await mkBatch(1);
    const b2 = await mkBatch(2);
    const c1 = (await mkContract(b1, 'HT-1', [{ projectId: id('项目甲'), contractPrice: 100 }])).json();
    const c2 = (await mkContract(b2, 'HT-2', [{ projectId: id('项目乙'), contractPrice: 200 }])).json();
    const body = (name: string, extra: Record<string, unknown> = {}) => ({
      // 企信实收保持库里的 80_000 分（导入时 800 元）
      region: '天水', name, contractPrice: 100, qxReceived: 80_000, qxSubcontractFee: 0, chenPei: 0, qxProfit: 0,
      paidSubcontractor: false, paidChenPei: false, ...extra
    });

    // 不传 contractId：归属不变
    expect((await patch(`/api/projects/${id('项目甲')}`, body('项目甲'))).json()).toMatchObject({ contractId: c1.id, contractNo: 'HT-1', batchNo: 1 });

    // 换到 HT-2（第 2 批）：合同编号、批次号同步；合同汇总随之变化
    const moved = await patch(`/api/projects/${id('项目甲')}`, body('项目甲', { contractId: c2.id }));
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({ contractId: c2.id, contractNo: 'HT-2', batchNo: 2 });
    expect(await get(`/api/contracts/${c1.id}`)).toMatchObject({ projectCount: 0, totalPrice: 0 });
    expect(await get(`/api/contracts/${c2.id}`)).toMatchObject({ projectCount: 2, totalPrice: 300 });
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='project' AND action='update'").get()).toEqual({ n: 2 });

    // 合同不存在 -> 404，且不改动
    const nope = await patch(`/api/projects/${id('项目甲')}`, body('项目甲', { contractId: 'nope', region: '不应保存' }));
    expect(nope.statusCode).toBe(404);
    expect(await get(`/api/projects/${id('项目甲')}`)).toMatchObject({ contractId: c2.id, region: '天水' });

    // 未归入合同的项目不能通过这里归入合同
    const loose = await patch(`/api/projects/${id('项目丙')}`, body('项目丙', { contractId: c1.id }));
    expect(loose.statusCode).toBe(409);
    expect(loose.json()).toMatchObject({ code: 'PROJECT_NOT_IN_CONTRACT' });
    expect(await get(`/api/projects/${id('项目丙')}`)).toMatchObject({ contractId: null });
  });

  it('合同带出其下项目的区域：去重、去空、排序；换合同或项目归档后随之变化', async () => {
    const r = (name: string, region: string) => ['', '', region, name, 0, 800, 0, 0, 0, '否', '否'];
    const id = await importProjects([r('项目甲', '陇南'), r('项目乙', '天水'), r('项目丙', '天水'), r('项目丁', ''), r('项目戊', '兰州')]);
    const b = await mkBatch(1);
    const c = (await mkContract(b, 'HT-1', ['项目甲', '项目乙', '项目丙', '项目丁'].map((n) => ({ projectId: id(n), contractPrice: 1 })))).json();
    const regionsOf = async () => ((await get('/api/contracts')) as Array<{ id: string; regions: string[] }>).find((x) => x.id === c.id)!.regions;
    const expected = ['天水', '陇南'].sort();
    expect(await regionsOf()).toEqual(expected);
    expect((await get(`/api/contracts/${c.id}`)).regions).toEqual(expected);
    await post(`/api/projects/${id('项目甲')}/archive`, {});
    expect(await regionsOf()).toEqual(['天水']);
  });

  it('已有区域列表：未归档项目里出现过的非空区域，去重并排序；项目归档后不再出现', async () => {
    const r = (name: string, region: string) => ['', '', region, name, 0, 0, 0, 0, 0, '否', '否'];
    const id = await importProjects([r('项目甲', '天水'), r('项目乙', '陇南'), r('项目丙', '天水'), r('项目丁', '')]);
    expect(await get('/api/projects/regions')).toEqual(['天水', '陇南'].sort());
    await post(`/api/projects/${id('项目乙')}/archive`, {});
    expect(await get('/api/projects/regions')).toEqual(['天水']);
  });
});

describe('账户类型限制', () => {
  it('只允许银行账户/支付宝/微信，已移除的类型返回 400', async () => {
    for (const type of ['cash', 'receivable', 'payable', 'other']) {
      expect((await post('/api/accounts', { name: `旧-${type}`, type })).statusCode).toBe(400);
    }
  });
});

describe('流水盈亏统计', () => {
  it('按与列表相同的筛选条件统计全部命中数据（不受分页影响）：盈亏 = 收入 − 支出，借贷不计入', async () => {
    const a = await makeAccount('甲');
    const b = await makeAccount('乙');
    await post('/api/transactions', { occurredOn: '2026-11-01', type: 'income', amount: 100_000, accountId: a.id });
    await post('/api/transactions', { occurredOn: '2026-11-02', type: 'income', amount: 50_050, accountId: b.id });
    await post('/api/transactions', { occurredOn: '2026-11-03', type: 'expense', amount: 30_025, accountId: a.id });
    await post('/api/transactions', { occurredOn: '2026-12-01', type: 'expense', amount: 200_000, accountId: a.id });
    await post('/api/transactions', { occurredOn: '2026-11-04', type: 'loan', amount: 900_000, accountId: a.id });
    await post('/api/transactions', { occurredOn: '2026-11-05', type: 'borrow', amount: 700_000, accountId: a.id });
    // 已删除的流水不计入盈亏
    const removed = (await post('/api/transactions', { occurredOn: '2026-11-06', type: 'income', amount: 12_345, accountId: a.id })).json() as { id: string };
    expect((await delJson(`/api/transactions/${removed.id}`)).statusCode).toBe(200);

    const get = async (qs = '') =>
      (await ctx.app.inject({ url: `/api/transactions/summary${qs}` })).json() as { income: number; expense: number; borrow: number; loan: number; profit: number; count: number };

    // 借款(type=borrow，默认子类型「借出」是出账)统计为 +700_000（别人欠企信）；贷款(type=loan，默认子类型「贷款」是入账)统计为 +900_000
    expect(await get()).toEqual({ income: 150_050, expense: 230_025, borrow: 700_000, loan: 900_000, profit: -79_975, count: 6 });
    // 分页参数不影响统计
    expect(await get('?limit=1&offset=2')).toMatchObject({ income: 150_050, expense: 230_025 });
    // 日期、账户、类型筛选
    expect(await get('?from=2026-11-01&to=2026-11-30')).toEqual({ income: 150_050, expense: 30_025, borrow: 700_000, loan: 900_000, profit: 120_025, count: 5 });
    expect(await get(`?accountId=${b.id}`)).toEqual({ income: 50_050, expense: 0, borrow: 0, loan: 0, profit: 50_050, count: 1 });
    expect(await get('?type=expense')).toEqual({ income: 0, expense: 230_025, borrow: 0, loan: 0, profit: -230_025, count: 2 });
    expect(await get('?type=loan')).toEqual({ income: 0, expense: 0, borrow: 0, loan: 900_000, profit: 0, count: 1 });
    expect(await get('?type=borrow')).toEqual({ income: 0, expense: 0, borrow: 700_000, loan: 0, profit: 0, count: 1 });
    // 没有命中数据
    expect(await get('?from=2030-01-01')).toEqual({ income: 0, expense: 0, borrow: 0, loan: 0, profit: 0, count: 0 });
  });

  it('借款/贷款统计为净额：借出减别人还钱、贷款减还贷', async () => {
    const a = await makeAccount('甲');
    const mk = (type: string, subType: string, amount: number) =>
      post('/api/transactions', { occurredOn: '2026-11-01', type, subType, amount, accountId: a.id });
    expect((await mk('borrow', 'lend', 100_000)).statusCode).toBe(201);
    expect((await mk('borrow', 'repay_in', 30_000)).statusCode).toBe(201);
    expect((await mk('loan', 'loan', 500_000)).statusCode).toBe(201);
    expect((await mk('loan', 'repay_out', 120_000)).statusCode).toBe(201);
    const s = (await ctx.app.inject({ url: '/api/transactions/summary' })).json() as { borrow: number; loan: number; count: number };
    expect(s).toMatchObject({ borrow: 70_000, loan: 380_000, count: 4 });
    // 按子分类筛选时只统计该子类型
    const lend = (await ctx.app.inject({ url: '/api/transactions/summary?type=borrow&subType=lend' })).json() as { borrow: number };
    expect(lend.borrow).toBe(100_000);
  });
});
describe('总览：指定时间段统计', () => {
  it('统计时间段（含首尾）内的收入/支出及按分类、往来单位的去向；借贷不计入，已删除的流水不计入', async () => {
    const a = await makeAccount('甲');
    const cats = (await ctx.app.inject({ url: '/api/categories' })).json() as Array<{ id: string; name: string; kind: string }>;
    const exp1 = cats.find((c) => c.kind === 'expense')!;
    const exp2 = cats.filter((c) => c.kind === 'expense')[1]!;
    const inc1 = cats.find((c) => c.kind === 'income')!;
    const tx = (body: object) => post('/api/transactions', { accountId: a.id, ...body });
    await tx({ occurredOn: '2026-10-01', type: 'income', amount: 100_000, categoryId: inc1.id });
    await tx({ occurredOn: '2026-10-31', type: 'expense', amount: 3_000, categoryId: exp1.id }); // 边界：含首尾
    await tx({ occurredOn: '2026-11-01', type: 'expense', amount: 10_000, categoryId: exp1.id });
    await tx({ occurredOn: '2026-11-15', type: 'expense', amount: 25_050, categoryId: exp2.id });
    await tx({ occurredOn: '2026-11-30', type: 'expense', amount: 700, categoryId: exp2.id });
    await tx({ occurredOn: '2026-11-20', type: 'income', amount: 80_000, categoryId: inc1.id });
    await tx({ occurredOn: '2026-11-21', type: 'loan', amount: 900_000 });
    await tx({ occurredOn: '2026-11-22', type: 'borrow', amount: 800_000 });
    const removed = (await tx({ occurredOn: '2026-11-10', type: 'expense', amount: 999_999, categoryId: exp1.id })).json() as { id: string };
    expect((await delJson(`/api/transactions/${removed.id}`)).statusCode).toBe(200);

    type Period = {
      income: number; expense: number; profit: number; count: number;
      expenseByCategory: Array<{ categoryName: string; amount: number; count: number }>;
      incomeByCategory: Array<{ categoryName: string; amount: number; count: number }>;
      expenseByCounterparty: Array<{ name: string; amount: number; count: number }>;
    };
    const period = async (qs = '') => (await ctx.app.inject({ url: `/api/overview/period${qs}` })).json() as Period;

    const nov = await period('?from=2026-11-01&to=2026-11-30');
    expect(nov).toMatchObject({ income: 80_000, expense: 35_750, profit: 44_250, count: 4 });
    expect(nov.expenseByCategory).toEqual([
      { categoryId: exp2.id, categoryName: exp2.name, amount: 25_750, count: 2 },
      { categoryId: exp1.id, categoryName: exp1.name, amount: 10_000, count: 1 }
    ]);
    expect(nov.incomeByCategory).toMatchObject([{ categoryName: inc1.name, amount: 80_000, count: 1 }]);
    // 未填往来单位的流水归入「未填写」
    expect(nov.expenseByCounterparty).toEqual([{ name: '未填写', amount: 35_750, count: 3 }]);

    // 首尾日期都包含
    expect(await period('?from=2026-10-31&to=2026-11-01')).toMatchObject({ expense: 13_000, income: 0, count: 2 });
    // 只给一端 / 都不给 = 不限
    expect(await period('?from=2026-11-15')).toMatchObject({ income: 80_000, expense: 25_750 });
    expect(await period()).toMatchObject({ income: 180_000, expense: 38_750, profit: 141_250, count: 6 });
    // 没有数据
    expect(await period('?from=2030-01-01&to=2030-12-31')).toMatchObject({ income: 0, expense: 0, profit: 0, count: 0, expenseByCategory: [] });
    // 参数校验
    expect((await ctx.app.inject({ url: '/api/overview/period?from=2026-12-01&to=2026-11-01' })).statusCode).toBe(400);
    expect((await ctx.app.inject({ url: '/api/overview/period?from=bad' })).statusCode).toBe(400);
  });

  it('按往来单位汇总支出去向', async () => {
    const a = await makeAccount('甲');
    const cp = (await post('/api/counterparties', { name: '阿里云' })).json() as { id: string };
    await post('/api/transactions', { occurredOn: '2026-11-02', type: 'expense', amount: 1_000, accountId: a.id, counterpartyId: cp.id });
    await post('/api/transactions', { occurredOn: '2026-11-03', type: 'expense', amount: 2_500, accountId: a.id, counterpartyId: cp.id });
    await post('/api/transactions', { occurredOn: '2026-11-04', type: 'expense', amount: 400, accountId: a.id });
    const res = (await ctx.app.inject({ url: '/api/overview/period?from=2026-11-01&to=2026-11-30' })).json() as {
      expenseByCounterparty: Array<{ name: string; amount: number; count: number }>;
    };
    expect(res.expenseByCounterparty).toEqual([
      { name: '阿里云', amount: 3_500, count: 2 },
      { name: '未填写', amount: 400, count: 1 }
    ]);
  });
});
describe('账户与余额', () => {
  it('余额 = 期初 + 流水；借款(借出)减少余额，贷款(借入)增加余额，且不计入收支统计', async () => {
    const a = await makeAccount('银行A', 100_000);
    const b = await makeAccount('现金', 0);

    const day = new Date().toISOString().slice(0, 8) + '01'; // 本月 1 号，保证落在「本月」统计内
    await post('/api/transactions', { occurredOn: day, type: 'income', amount: 50_000, accountId: a.id });
    await post('/api/transactions', { occurredOn: day, type: 'expense', amount: 20_000, accountId: a.id });
    const borrow = await post('/api/transactions', { occurredOn: day, type: 'borrow', amount: 30_000, accountId: a.id, counterpartyId: ((await post('/api/counterparties', { name: '张三' })).json() as { id: string }).id });
    expect(borrow.statusCode).toBe(201);
    expect((borrow.json() as { lines: Array<{ amount: number }> }).lines).toMatchObject([{ amount: -30_000 }]);
    const loan = await post('/api/transactions', { occurredOn: day, type: 'loan', amount: 200_000, accountId: b.id });
    expect(loan.statusCode).toBe(201);
    expect((loan.json() as { lines: Array<{ amount: number }> }).lines).toMatchObject([{ amount: 200_000 }]);

    const accounts = (await ctx.app.inject({ url: '/api/accounts' })).json() as Array<{ name: string; balance: number }>;
    expect(accounts.find((x) => x.name === '银行A')!.balance).toBe(100_000 + 50_000 - 20_000 - 30_000);
    expect(accounts.find((x) => x.name === '现金')!.balance).toBe(200_000);

    const overview = (await ctx.app.inject({ url: '/api/overview' })).json() as { totalBalance: number; monthIncome: number; monthExpense: number };
    expect(overview.totalBalance).toBe(100_000 + 50_000 - 20_000 - 30_000 + 200_000);
    expect(overview.monthIncome).toBe(50_000);
    expect(overview.monthExpense).toBe(20_000);

    // 借款 / 贷款分开统计：各自按往来单位统计未还余额，不互相抵消，不受时间段影响；贷款未填往来单位 -> 「未填写」
    type Debt = { total: number; items: Array<{ name: string; amount: number }> };
    const debt = (await ctx.app.inject({ url: '/api/overview' })).json() as { borrow: Debt; loan: Debt };
    expect(debt.borrow).toEqual({ total: 30_000, items: [{ name: '张三', amount: 30_000 }] });
    expect(debt.loan).toEqual({ total: 200_000, items: [{ name: '未填写', amount: 200_000 }] });

    const integrity = (await ctx.app.inject({ url: '/api/overview/integrity' })).json() as { ok: boolean };
    expect(integrity.ok).toBe(true);

    // 按类型筛选
    const onlyLoan = (await ctx.app.inject({ url: '/api/transactions?type=loan' })).json() as { total: number };
    expect(onlyLoan.total).toBe(1);
  });

  it('借款/贷款分类：4 个子类型方向正确；省略时取默认；与类型不匹配或收入/支出带子类型 400；列表返回 subType', async () => {
    const a = await makeAccount('银行A', 1_000_000);
    const balance = async () => ((await ctx.app.inject({ url: `/api/accounts/${a.id}` })).json() as { balance: number }).balance;
    const day = '2026-11-01';
    const mk = (type: string, subType: string | undefined, amount = 10_000) =>
      post('/api/transactions', { occurredOn: day, type, ...(subType ? { subType } : {}), amount, accountId: a.id });

    const lend = await mk('borrow', 'lend');
    expect(lend.statusCode).toBe(201);
    expect(lend.json()).toMatchObject({ type: 'borrow', subType: 'lend', lines: [{ amount: -10_000 }] });
    expect(await balance()).toBe(990_000);

    const repayIn = await mk('borrow', 'repay_in', 4_000);
    expect(repayIn.json()).toMatchObject({ subType: 'repay_in', lines: [{ amount: 4_000 }] });
    expect(await balance()).toBe(994_000);

    const loan = await mk('loan', 'loan', 50_000);
    expect(loan.json()).toMatchObject({ subType: 'loan', lines: [{ amount: 50_000 }] });
    const repayOut = await mk('loan', 'repay_out', 20_000);
    expect(repayOut.json()).toMatchObject({ subType: 'repay_out', lines: [{ amount: -20_000 }] });
    expect(await balance()).toBe(994_000 + 50_000 - 20_000);

    // 省略子类型：借款默认「企信借给别人钱」(流出)，贷款默认「贷款」(流入)
    expect((await mk('borrow', undefined, 100)).json()).toMatchObject({ subType: 'lend', lines: [{ amount: -100 }] });
    expect((await mk('loan', undefined, 100)).json()).toMatchObject({ subType: 'loan', lines: [{ amount: 100 }] });

    // 不合法：子类型与类型不匹配、未知子类型、收入/支出带子类型
    expect((await mk('borrow', 'loan')).statusCode).toBe(400);
    expect((await mk('loan', 'repay_in')).statusCode).toBe(400);
    expect((await mk('borrow', 'bogus')).statusCode).toBe(400);
    expect((await mk('income', 'loan')).statusCode).toBe(400);
    expect((await mk('expense', 'lend')).statusCode).toBe(400);
    expect((await mk('income', undefined)).json()).toMatchObject({ subType: null });

    const list = (await ctx.app.inject({ url: '/api/transactions?type=borrow' })).json() as { items: Array<{ subType: string }> };
    expect(list.items.map((t) => t.subType).sort()).toEqual(['lend', 'lend', 'repay_in']);
    expect(((await ctx.app.inject({ url: '/api/overview/integrity' })).json() as { ok: boolean }).ok).toBe(true);

    // 按子类型（分类）筛选：列表与统计同一套条件；未知子类型 400
    const bySub = async (sub: string) => (await ctx.app.inject({ url: `/api/transactions?subType=${sub}` })).json() as { total: number; items: Array<{ subType: string }> };
    expect((await bySub('lend')).total).toBe(2);
    expect((await bySub('repay_in')).items.map((t) => t.subType)).toEqual(['repay_in']);
    expect((await bySub('loan')).total).toBe(2);
    expect((await bySub('repay_out')).total).toBe(1);
    const both = (await ctx.app.inject({ url: '/api/transactions?type=borrow&subType=loan' })).json() as { total: number };
    expect(both.total).toBe(0); // 类型与子类型同时筛选取交集
    expect((await ctx.app.inject({ url: '/api/transactions?subType=bogus' })).statusCode).toBe(400);
  });

  it('编辑借款/贷款分类：切换子类型会重写分录方向，余额随之变化；借款改收入则清空子类型', async () => {
    const a = await makeAccount('银行A', 100_000);
    const balance = async () => ((await ctx.app.inject({ url: `/api/accounts/${a.id}` })).json() as { balance: number }).balance;
    const created = (await post('/api/transactions', { occurredOn: '2026-11-01', type: 'borrow', subType: 'lend', amount: 30_000, accountId: a.id })).json() as { id: string };
    expect(await balance()).toBe(70_000);

    const patch = (body: object) => ctx.app.inject({ method: 'PATCH', url: `/api/transactions/${created.id}`, payload: body });
    const base = { occurredOn: '2026-11-01', amount: 30_000, accountId: a.id };
    const toRepay = await patch({ ...base, type: 'borrow', subType: 'repay_in' });
    expect(toRepay.statusCode).toBe(200);
    expect(toRepay.json()).toMatchObject({ subType: 'repay_in', lines: [{ amount: 30_000 }] });
    expect(await balance()).toBe(130_000);

    const toLoan = await patch({ ...base, type: 'loan', subType: 'repay_out' });
    expect(toLoan.json()).toMatchObject({ type: 'loan', subType: 'repay_out', lines: [{ amount: -30_000 }] });
    expect(await balance()).toBe(70_000);

    const toIncome = await patch({ ...base, type: 'income' });
    expect(toIncome.json()).toMatchObject({ type: 'income', subType: null });
    expect(await balance()).toBe(130_000);
    expect((await patch({ ...base, type: 'income', subType: 'loan' })).statusCode).toBe(400); // 校验失败不改数据
    expect(await balance()).toBe(130_000);
  });

  it('总览「别人欠企信的」「贷款」：还款冲减未还余额，两者互不抵消，不计入收支；余额归零的对象不展示', async () => {
    const a = await makeAccount('银行A', 1_000_000);
    const cp = async (name: string) => ((await post('/api/counterparties', { name })).json() as { id: string }).id;
    const zhang = await cp('张三');
    const li = await cp('李四');
    const bank = await cp('招商银行');
    const day = new Date().toISOString().slice(0, 8) + '01';
    const mk = (type: string, subType: string, amount: number, counterpartyId: string) =>
      post('/api/transactions', { occurredOn: day, type, subType, amount, accountId: a.id, counterpartyId });

    await mk('borrow', 'lend', 100_000, zhang);
    await mk('borrow', 'repay_in', 30_000, zhang); // 张三还了 3 万 -> 欠 7 万
    await mk('borrow', 'lend', 50_000, li);
    await mk('borrow', 'repay_in', 50_000, li); // 李四还清 -> 不展示
    await mk('loan', 'loan', 200_000, bank);
    await mk('loan', 'repay_out', 80_000, bank); // 还贷 8 万 -> 剩 12 万

    type Debt = { total: number; items: Array<{ name: string; amount: number }> };
    const o = (await ctx.app.inject({ url: '/api/overview' })).json() as { borrow: Debt; loan: Debt; totalBalance: number; monthIncome: number; monthExpense: number };
    expect(o.borrow).toEqual({ total: 70_000, items: [{ name: '张三', amount: 70_000 }] });
    expect(o.loan).toEqual({ total: 120_000, items: [{ name: '招商银行', amount: 120_000 }] });
    // 现金流：-10 +3 -5 +5 +20 -8 万
    expect(o.totalBalance).toBe(1_000_000 - 100_000 + 30_000 - 50_000 + 50_000 + 200_000 - 80_000);
    expect(o.monthIncome).toBe(0);
    expect(o.monthExpense).toBe(0);
    expect(((await ctx.app.inject({ url: '/api/overview/integrity' })).json() as { ok: boolean }).ok).toBe(true);
  });

  it('转账类型已移除，借款/贷款必须指定账户', async () => {
    const a = await makeAccount('银行A', 100_000);
    expect((await post('/api/transactions', { occurredOn: '2026-01-10', type: 'transfer', amount: 100, accountId: a.id })).statusCode).toBe(400);
    expect((await post('/api/transactions', { occurredOn: '2026-01-10', type: 'borrow', amount: 100 })).statusCode).toBe(400);
    expect((await post('/api/transactions', { occurredOn: '2026-01-10', type: 'loan', amount: 100 })).statusCode).toBe(400);
  });

  it('删除交易：物理删除，余额回退，分录一并删除，写审计；不存在的交易 404；作废接口已移除', async () => {
    const a = await makeAccount('银行A', 0);
    const tx = (await post('/api/transactions', { occurredOn: '2026-01-10', type: 'income', amount: 8_800, accountId: a.id })).json() as { id: string };
    expect((await ctx.app.inject({ url: `/api/accounts/${a.id}` })).json()).toMatchObject({ balance: 8_800 });

    const res = await delJson(`/api/transactions/${tx.id}`);
    expect(res.statusCode).toBe(200);
    expect((await ctx.app.inject({ url: `/api/accounts/${a.id}` })).json()).toMatchObject({ balance: 0 });
    expect(((await ctx.app.inject({ url: '/api/transactions' })).json() as { total: number }).total).toBe(0);
    expect((await ctx.app.inject({ url: `/api/transactions/${tx.id}` })).statusCode).toBe(404);
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx_line').get()).toEqual({ n: 0 });
    // 审计保留删除前的内容
    const audit = await sql(ctx.db, "SELECT payload FROM audit_log WHERE entity='tx' AND action='delete' AND entity_id=?").get(tx.id) as { payload: string };
    expect(JSON.parse(audit.payload)).toMatchObject({ type: 'income', lines: [{ amount: 8_800 }] });

    expect((await delJson(`/api/transactions/${tx.id}`)).statusCode).toBe(404);
    expect((await post(`/api/transactions/${tx.id}/void`, {})).statusCode).toBe(404);
  });

  describe('编辑交易', () => {
    const create = async (accountId: string, over: object = {}) =>
      (await post('/api/transactions', { occurredOn: '2026-01-10', type: 'expense', amount: 5_000, accountId, ...over })).json() as { id: string };
    const balance = async (id: string) => ((await ctx.app.inject({ url: `/api/accounts/${id}` })).json() as { balance: number }).balance;

    it('可修改全部字段：类型/金额/账户/日期/分类/往来单位/备注；分录重写，余额随之变化，写含前后内容的审计', async () => {
      const a = await makeAccount('银行A', 100_000);
      const b = await makeAccount('银行B', 0);
      const cp = (await post('/api/counterparties', { name: '甲公司' })).json() as { id: string; name: string };
      const tx = await create(a.id);
      expect(await balance(a.id)).toBe(95_000);

      const res = await patchJson(`/api/transactions/${tx.id}`, {
        occurredOn: '2026-02-03', type: 'income', amount: 12_300, accountId: b.id, counterpartyId: cp.id, note: '改成收入'
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        id: tx.id, occurredOn: '2026-02-03', type: 'income', counterpartyId: cp.id, counterparty: '甲公司', note: '改成收入',
        lines: [{ accountId: b.id, amount: 12_300 }]
      });
      expect(await balance(a.id)).toBe(100_000); // 原账户恢复
      expect(await balance(b.id)).toBe(12_300);
      expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx_line WHERE tx_id = ?').get(tx.id)).toEqual({ n: 1 });
      expect((await ctx.app.inject({ url: '/api/transactions/summary' })).json()).toMatchObject({ income: 12_300, expense: 0 });

      const audit = await sql(ctx.db, "SELECT payload FROM audit_log WHERE entity='tx' AND action='update' AND entity_id=?").get(tx.id) as { payload: string };
      expect(JSON.parse(audit.payload)).toMatchObject({
        before: { type: 'expense', lines: [{ accountId: a.id, amount: -5_000 }] },
        after: { type: 'income', amount: 12_300 }
      });
    });

    it('校验与新增一致：金额须为正整数分、账户已归档/不存在、日期格式、往来单位；交易不存在 404；失败时原数据不变', async () => {
      const a = await makeAccount('银行A', 0);
      const old = await makeAccount('旧账户', 0);
      await post(`/api/accounts/${old.id}/archive`, {});
      const tx = await create(a.id);
      const body = { occurredOn: '2026-01-10', type: 'expense', amount: 5_000, accountId: a.id };

      expect((await patchJson(`/api/transactions/${tx.id}`, { ...body, amount: 12.5 })).statusCode).toBe(400);
      expect((await patchJson(`/api/transactions/${tx.id}`, { ...body, amount: 0 })).statusCode).toBe(400);
      expect((await patchJson(`/api/transactions/${tx.id}`, { ...body, occurredOn: '2026/01/10' })).statusCode).toBe(400);
      expect((await patchJson(`/api/transactions/${tx.id}`, { ...body, accountId: old.id })).statusCode).toBe(400);
      expect((await patchJson(`/api/transactions/${tx.id}`, { ...body, accountId: 'nope' })).statusCode).toBe(404);
      expect((await patchJson(`/api/transactions/${tx.id}`, { ...body, counterpartyId: 'nope' })).statusCode).toBe(404);
      expect((await patchJson(`/api/transactions/${tx.id}`, { ...body, type: 'transfer' })).statusCode).toBe(400);
      expect((await patchJson('/api/transactions/nope', body)).statusCode).toBe(404);

      expect(await balance(a.id)).toBe(-5_000); // 都没改动
      expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE action='update' AND entity='tx'").get()).toEqual({ n: 0 });
    });
  });

  it('校验：金额必须为正整数分，余额非 0 不能归档', async () => {
    const a = await makeAccount('银行A', 100);
    expect((await post('/api/transactions', { occurredOn: '2026-01-10', type: 'income', amount: 12.5, accountId: a.id })).statusCode).toBe(400);
    expect((await post('/api/transactions', { occurredOn: '2026-01-10', type: 'borrow', amount: 12.5, accountId: a.id })).statusCode).toBe(400);
    expect((await post(`/api/accounts/${a.id}/archive`, {})).statusCode).toBe(409);
  });
});

describe('Excel 导入', () => {
  it('预览 -> 提交 -> 重复检测 -> 撤销', async () => {
    const acc = await makeAccount('招商银行', 0);
    const file = await xlsx([
      ['2026-02-01', '收入', 1000.5, '招商银行', '其他收入', 'A公司', ''],
      ['2026-02-02', '支出', '200', '招商银行', '经营费', '', '']
    ]);

    const m = multipart(file);
    const preview = (await ctx.app.inject({ method: 'POST', url: '/api/imports/preview', ...m })).json() as { valid: number; errors: unknown[] };
    expect(preview.valid).toBe(2);
    expect(preview.errors).toHaveLength(0);

    const commit = await ctx.app.inject({ method: 'POST', url: '/api/imports/commit', ...m });
    expect(commit.statusCode).toBe(201);
    const batch = commit.json() as { id: string; importedCount: number };
    expect(batch.importedCount).toBe(2);
    expect((await ctx.app.inject({ url: `/api/accounts/${acc.id}` })).json()).toMatchObject({ balance: 100_050 - 20_000 });

    // 同一文件再次导入被拒绝
    expect((await ctx.app.inject({ method: 'POST', url: '/api/imports/commit', ...m })).statusCode).toBe(409);

    // 内容相同但文件不同（多一行）：重复行被检测到
    const file2 = await xlsx([
      ['2026-02-01', '收入', 1000.5, '招商银行', '其他收入', 'A公司', ''],
      ['2026-02-03', '收入', 300, '招商银行', '', '', '']
    ]);
    const m2 = multipart(file2, 'b.xlsx');
    expect((await ctx.app.inject({ method: 'POST', url: '/api/imports/commit', ...m2 })).statusCode).toBe(409);
    const skip = await ctx.app.inject({ method: 'POST', url: '/api/imports/commit?skipDuplicates=true', ...m2 });
    expect(skip.statusCode).toBe(201);
    expect((skip.json() as { importedCount: number }).importedCount).toBe(1);

    // 撤销第一批
    const revert = await post(`/api/imports/${batch.id}/revert`, {});
    expect(revert.statusCode).toBe(200);
    expect((await ctx.app.inject({ url: `/api/accounts/${acc.id}` })).json()).toMatchObject({ balance: 30_000 });
    // 撤销 = 物理删除该批次的流水，导入批次记录保留为「已撤销」
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx WHERE import_batch_id = ?').get(batch.id)).toEqual({ n: 0 });
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='tx' AND action='delete'").get()).toEqual({ n: 2 });
    expect(await sql(ctx.db, 'SELECT status FROM import_batch WHERE id = ?').get(batch.id)).toEqual({ status: 'reverted' });
    // 已撤销的批次不能重复撤销
    expect((await post(`/api/imports/${batch.id}/revert`, {})).statusCode).toBe(409);
  });

  it('有错误行时拒绝导入且不写入任何数据', async () => {
    await makeAccount('招商银行', 0);
    const file = await xlsx([
      ['2026-02-01', '收入', 100, '招商银行', '', '', ''],
      ['not-a-date', '收入', 100, '招商银行', '', '', ''],
      ['2026-02-03', '支出', 100, '不存在的账户', '', '', '']
    ]);
    const m = multipart(file);
    const preview = (await ctx.app.inject({ method: 'POST', url: '/api/imports/preview', ...m })).json() as { errors: unknown[] };
    expect(preview.errors).toHaveLength(2);
    expect((await ctx.app.inject({ method: 'POST', url: '/api/imports/commit', ...m })).statusCode).toBe(422);
    expect(((await ctx.app.inject({ url: '/api/transactions' })).json() as { total: number }).total).toBe(0);
  });
});

async function patchJson(url: string, payload: unknown) {
  return ctx.app.inject({ method: 'PATCH', url, payload: payload as object });
}
const delJson = (url: string) => ctx.app.inject({ method: 'DELETE', url });

describe('收入分类管理', () => {
  const incomeCats = async () =>
    ((await ctx.app.inject({ url: '/api/categories' })).json() as Array<{ id: string; name: string; kind: string; builtin: boolean }>).filter(
      (c) => c.kind === 'income'
    );

  it('默认只有内置的「项目收入」和「其他收入」，均不可编辑/删除', async () => {
    const list = await incomeCats();
    expect(list.map((c) => c.name).sort()).toEqual(['其他收入', '项目收入'].sort());
    expect(list.every((c) => c.builtin)).toBe(true);
    const projectIncome = list.find((c) => c.name === '项目收入')!;
    expect((await patchJson(`/api/categories/${projectIncome.id}`, { name: '改名' })).statusCode).toBe(403);
    expect((await ctx.app.inject({ method: 'DELETE', url: `/api/categories/${projectIncome.id}` })).statusCode).toBe(403);
    // 名称被内置分类占用，不能新建同名分类
    expect((await post('/api/categories', { name: '项目收入', kind: 'income' })).statusCode).toBe(409);
  });

  it('列表中内置分类在前，自定义分类按新增时间倒序', async () => {
    await post('/api/categories', { name: '甲收入', kind: 'income' });
    await post('/api/categories', { name: '乙收入', kind: 'income' });
    await post('/api/categories', { name: '丙收入', kind: 'income' });
    const names = (await incomeCats()).map((c) => c.name);
    expect(names.slice(0, 2)).toEqual(['项目收入', '其他收入']); // 内置在前，「其他收入」为最后一个内置
    expect(names.slice(2)).toEqual(['丙收入', '乙收入', '甲收入']);
  });

  it('可新增、重命名自定义分类；重名被拒绝；内置分类不可编辑', async () => {
    const created = await post('/api/categories', { name: '咨询收入', kind: 'income' });
    expect(created.statusCode).toBe(201);
    const cat = created.json() as { id: string; builtin: boolean };
    expect(cat.builtin).toBe(false);

    expect((await post('/api/categories', { name: '咨询收入', kind: 'income' })).statusCode).toBe(409);

    const renamed = await patchJson(`/api/categories/${cat.id}`, { name: '顾问收入' });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: '顾问收入' });

    // 与已有分类重名
    expect((await patchJson(`/api/categories/${cat.id}`, { name: '其他收入' })).statusCode).toBe(409);
    // 空名称
    expect((await patchJson(`/api/categories/${cat.id}`, { name: '  ' })).statusCode).toBe(400);

    const builtin = (await incomeCats()).find((c) => c.builtin)!;
    expect((await patchJson(`/api/categories/${builtin.id}`, { name: '改名' })).statusCode).toBe(403);
    expect((await patchJson('/api/categories/nope', { name: 'x' })).statusCode).toBe(404);
  });

  it('重命名后历史流水显示新名称，并写入审计', async () => {
    const a = await makeAccount('银行A', 0);
    const cat = (await post('/api/categories', { name: '咨询收入', kind: 'income' })).json() as { id: string };
    await post('/api/transactions', { occurredOn: '2026-01-10', type: 'income', amount: 100, accountId: a.id, categoryId: cat.id });
    await patchJson(`/api/categories/${cat.id}`, { name: '顾问收入' });

    const items = ((await ctx.app.inject({ url: '/api/transactions' })).json() as { items: Array<{ categoryName: string }> }).items;
    expect(items[0]!.categoryName).toBe('顾问收入');
    const audit = await sql(ctx.db, "SELECT action FROM audit_log WHERE entity='category' AND entity_id=? ORDER BY created_at").all(cat.id);
    expect(audit).toEqual([{ action: 'create' }, { action: 'update' }]);
  });
});
describe('删除收入分类（归档式）', () => {
  const del = (id: string) => ctx.app.inject({ method: 'DELETE', url: `/api/categories/${id}` });
  const incomeCats = async () =>
    ((await ctx.app.inject({ url: '/api/categories' })).json() as Array<{ id: string; name: string; kind: string; builtin: boolean; usageCount: number }>).filter(
      (c) => c.kind === 'income'
    );

  it('未使用的分类可删除：从列表消失，名称仍被占用，写审计，不能再编辑/重复删除', async () => {
    const cat = (await post('/api/categories', { name: '咨询收入', kind: 'income' })).json() as { id: string };
    const res = await del(cat.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ movedTransactions: 0 });

    expect((await incomeCats()).map((c) => c.name).sort()).toEqual(['其他收入', '项目收入'].sort());
    // 行仍保留（不物理删除）
    expect(await sql(ctx.db, 'SELECT archived FROM category WHERE id = ?').get(cat.id)).toEqual({ archived: 1 });
    expect(await sql(ctx.db, "SELECT action FROM audit_log WHERE entity='category' AND entity_id=? ORDER BY created_at").all(cat.id)).toEqual([
      { action: 'create' },
      { action: 'delete' }
    ]);
    expect((await post('/api/categories', { name: '咨询收入', kind: 'income' })).statusCode).toBe(409);
    expect((await del(cat.id)).statusCode).toBe(404);
    expect((await patchJson(`/api/categories/${cat.id}`, { name: 'x' })).statusCode).toBe(404);
  });

  it('已被流水使用的分类删除后，流水改挂「其他收入」，余额不变', async () => {
    const a = await makeAccount('银行A', 0);
    const cat = (await post('/api/categories', { name: '咨询收入', kind: 'income' })).json() as { id: string };
    await post('/api/transactions', { occurredOn: '2026-01-10', type: 'income', amount: 100, accountId: a.id, categoryId: cat.id });
    await post('/api/transactions', { occurredOn: '2026-01-11', type: 'income', amount: 200, accountId: a.id, categoryId: cat.id });

    expect((await incomeCats()).find((c) => c.id === cat.id)!.usageCount).toBe(2);
    const res = await del(cat.id);
    expect(res.json()).toEqual({ movedTransactions: 2 });

    const items = ((await ctx.app.inject({ url: '/api/transactions' })).json() as { items: Array<{ categoryName: string }> }).items;
    expect(items.map((i) => i.categoryName)).toEqual(['其他收入', '其他收入']);
    expect(((await ctx.app.inject({ url: `/api/accounts/${a.id}` })).json() as { balance: number }).balance).toBe(300);
  });

  it('内置分类不可删除；不存在的分类 404', async () => {
    const builtin = (await incomeCats()).find((c) => c.builtin)!;
    expect((await del(builtin.id)).statusCode).toBe(403);
    expect((await del('nope')).statusCode).toBe(404);
  });
});
describe('往来单位管理', () => {
  const del = (id: string) => ctx.app.inject({ method: 'DELETE', url: `/api/counterparties/${id}` });
  const listAll = async () => (await ctx.app.inject({ url: '/api/counterparties' })).json() as Array<{ id: string; name: string; builtin: boolean; usageCount: number }>;
  /** 自建的往来单位（不含内置的 上海院/王荣霞/博越/锐辰，内置项见专门用例） */
  const list = async () => (await listAll()).filter((c) => !c.builtin);
  const mk = async (name: string) => (await post('/api/counterparties', { name })).json() as { id: string };

      it('内置往来单位：上海院、王荣霞、博越、锐辰、陈沛默认存在、排在最前；不可编辑/删除（403），名称被占用不能再建', async () => {
    await mk('甲公司');
    const all = await listAll();
    expect(all.map((c) => c.name)).toEqual(['上海院', '王荣霞', '博越', '锐辰', '陈沛', '甲公司']);
    expect(all.map((c) => c.builtin)).toEqual([true, true, true, true, true, false]);

    for (const c of all.filter((x) => x.builtin)) {
      const edit = await patchJson('/api/counterparties/' + c.id, { name: '改名' });
      expect(edit.statusCode).toBe(403);
      expect(edit.json()).toMatchObject({ code: 'BUILTIN_READONLY' });
      const rm = await del(c.id);
      expect(rm.statusCode).toBe(403);
      expect(rm.json()).toMatchObject({ code: 'BUILTIN_READONLY' });
    }
    expect((await listAll()).map((c) => c.name)).toEqual(['上海院', '王荣霞', '博越', '锐辰', '陈沛', '甲公司']); // 都没变
    // 内置名称已被占用，不能再新建同名；也不能把别的单位改成内置名称
    expect((await post('/api/counterparties', { name: '上海院' })).statusCode).toBe(409);
    const other = await mk('乙公司');
    expect((await patchJson('/api/counterparties/' + other.id, { name: '博越' })).statusCode).toBe(409);
  });

  it('内置往来单位可正常用于流水（含项目「支付下家」入账），统计与筛选不受影响', async () => {
    const a = await makeAccount('银行A', 0);
    const sh = (await listAll()).find((c) => c.name === '上海院')!;
    const tx = (await post('/api/transactions', { occurredOn: '2026-01-10', type: 'income', amount: 100, accountId: a.id, counterpartyId: sh.id })).json() as { counterparty: string };
    expect(tx).toMatchObject({ counterparty: '上海院' });
    expect((await listAll()).find((c) => c.id === sh.id)!.usageCount).toBe(1);
    const items = ((await ctx.app.inject({ url: '/api/transactions?counterpartyId=' + sh.id })).json() as { items: unknown[] }).items;
    expect(items).toHaveLength(1);
  });
  it('列表按新增时间倒序，最新新增的排在最前', async () => {
    await mk('甲公司');
    await mk('乙公司');
    await mk('丙公司');
    expect((await list()).map((c) => c.name)).toEqual(['丙公司', '乙公司', '甲公司']);
  });

  it('新增、重命名、重名与空名校验', async () => {
    const cp = await mk('杭州云岚');
    expect((await post('/api/counterparties', { name: '杭州云岚' })).statusCode).toBe(409);
    expect((await post('/api/counterparties', { name: '  ' })).statusCode).toBe(400);

    const renamed = await patchJson(`/api/counterparties/${cp.id}`, { name: '云岚科技' });
    expect(renamed.json()).toMatchObject({ name: '云岚科技' });
    const other = await mk('深圳启明');
    expect((await patchJson(`/api/counterparties/${other.id}`, { name: '云岚科技' })).statusCode).toBe(409);
    expect((await patchJson('/api/counterparties/nope', { name: 'x' })).statusCode).toBe(404);
  });

  it('流水关联往来单位；重命名后流水名称同步；按往来单位筛选', async () => {
    const a = await makeAccount('银行A', 0);
    const cp = await mk('杭州云岚');
    const tx = (await post('/api/transactions', { occurredOn: '2026-01-10', type: 'income', amount: 100, accountId: a.id, counterpartyId: cp.id })).json() as {
      counterpartyId: string;
      counterparty: string;
    };
    expect(tx).toMatchObject({ counterpartyId: cp.id, counterparty: '杭州云岚' });

    await patchJson(`/api/counterparties/${cp.id}`, { name: '云岚科技' });
    const items = ((await ctx.app.inject({ url: `/api/transactions?counterpartyId=${cp.id}` })).json() as { items: Array<{ counterparty: string }> }).items;
    expect(items.map((i) => i.counterparty)).toEqual(['云岚科技']);
    expect((await list()).find((c) => c.id === cp.id)!.usageCount).toBe(1);

    // 不存在的往来单位被拒绝
    expect((await post('/api/transactions', { occurredOn: '2026-01-10', type: 'income', amount: 100, accountId: a.id, counterpartyId: 'nope' })).statusCode).toBe(404);
  });

  it('归档式删除：流水解除关联但保留名称快照，名称仍被占用，写审计', async () => {
    const a = await makeAccount('银行A', 0);
    const cp = await mk('杭州云岚');
    await post('/api/transactions', { occurredOn: '2026-01-10', type: 'income', amount: 100, accountId: a.id, counterpartyId: cp.id });

    const res = await del(cp.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ unlinkedTransactions: 1 });

    expect(await list()).toEqual([]);
    const items = ((await ctx.app.inject({ url: '/api/transactions' })).json() as { items: Array<{ counterparty: string; counterpartyId: string | null }> }).items;
    expect(items[0]).toMatchObject({ counterparty: '杭州云岚', counterpartyId: null });
    expect(await sql(ctx.db, 'SELECT archived FROM counterparty WHERE id = ?').get(cp.id)).toEqual({ archived: 1 });
    expect(await sql(ctx.db, "SELECT action FROM audit_log WHERE entity='counterparty' AND entity_id=? ORDER BY created_at").all(cp.id)).toEqual([
      { action: 'create' },
      { action: 'delete' }
    ]);
    expect((await post('/api/counterparties', { name: '杭州云岚' })).statusCode).toBe(409);
    expect((await del(cp.id)).statusCode).toBe(404);
    expect((await post('/api/transactions', { occurredOn: '2026-01-10', type: 'income', amount: 100, accountId: a.id, counterpartyId: cp.id })).statusCode).toBe(404);
  });

  it('Excel 导入：往来单位按名称匹配已有，不存在则自动创建；预览不写库', async () => {
    await makeAccount('招商银行', 0);
    const existing = await mk('A公司');
    const file = await xlsx([
      ['2026-02-01', '收入', 100, '招商银行', '其他收入', 'A公司', ''],
      ['2026-02-02', '收入', 200, '招商银行', '', 'B公司', ''],
      ['2026-02-03', '收入', 300, '招商银行', '', 'B公司', '']
    ]);
    const m = multipart(file);
    await ctx.app.inject({ method: 'POST', url: '/api/imports/preview', ...m });
    expect((await list()).map((c) => c.name)).toEqual(['A公司']); // 预览不创建

    expect((await ctx.app.inject({ method: 'POST', url: '/api/imports/commit', ...m })).statusCode).toBe(201);
    const cps = await list();
    expect(cps.map((c) => c.name)).toEqual(['B公司', 'A公司']); // 倒序：导入时新建的 B公司 在最前
    expect(cps.find((c) => c.id === existing.id)!.usageCount).toBe(1);
    expect(cps.find((c) => c.name === 'B公司')!.usageCount).toBe(2);
  });
});
describe('区域管理（地市字典）', () => {
  const del = (id: string) => ctx.app.inject({ method: 'DELETE', url: `/api/regions/${id}` });
  const get = async (url: string) => (await ctx.app.inject({ url })).json();
  type R = { id: string; area: string; name: string; usageCount: number };
  const list = async (area?: string) => (await ctx.app.inject({ url: `/api/regions${area ? `?area=${encodeURIComponent(area)}` : ''}` })).json() as R[];
  const mk = async (area: string, name: string) => (await post('/api/regions', { area, name })).json() as R;
  const mkProject = async (area: string, region: string, name: string) =>
    (await post('/api/projects', { area, region, name, contractPrice: 100, qxReceived: 0, qxSubcontractFee: 0, chenPei: 0, qxProfit: 0 })).json() as { id: string };

  it('按区域新增地市，列表按区域顺序 + 名称排序，可按区域筛选；空名、非法区域、同区域重名被拒，不同区域可同名', async () => {
    await mk('安徽铁通', '合肥');
    await mk('甘肃电信', '兰州');
    await mk('甘肃电信', '天水');
    await mk('安徽铁通', '天水'); // 不同区域可同名
    expect((await list()).map((r) => `${r.area}/${r.name}`)).toEqual(['甘肃电信/兰州', '甘肃电信/天水', '安徽铁通/合肥', '安徽铁通/天水']);
    expect((await list('安徽铁通')).map((r) => r.name)).toEqual(['合肥', '天水']);

    expect((await post('/api/regions', { area: '甘肃电信', name: '天水' })).statusCode).toBe(409);
    expect((await post('/api/regions', { area: '甘肃电信', name: '  ' })).statusCode).toBe(400);
    expect((await post('/api/regions', { area: '别处', name: '某地' })).statusCode).toBe(400);
    expect((await ctx.app.inject({ url: '/api/regions?area=别处' })).statusCode).toBe(400);
  });

  it('重命名：同步更新同区域下使用该地市的项目，不影响其他区域；重名 409；不存在 404', async () => {
    const lz = await mk('甘肃电信', '兰州');
    await mk('甘肃电信', '天水');
    await mk('安徽铁通', '兰州');
    const p1 = await mkProject('甘肃电信', '兰州', '甘肃项目');
    const p2 = await mkProject('安徽铁通', '兰州', '安徽项目');

    expect((await list('甘肃电信')).find((r) => r.id === lz.id)!.usageCount).toBe(1);
    const v1 = ((await get(`/api/projects/${p1.id}`)) as { version: number }).version;
    const v2 = ((await get(`/api/projects/${p2.id}`)) as { version: number }).version;
    const res = await patchJson(`/api/regions/${lz.id}`, { name: '兰州市' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: '兰州市', updatedProjects: 1 });
    expect(((await get(`/api/projects/${p1.id}`)) as { region: string }).region).toBe('兰州市');
    expect(((await get(`/api/projects/${p2.id}`)) as { region: string }).region).toBe('兰州'); // 另一区域不受影响
    // 乐观锁：改名同步改了项目的地市文本，必须递增项目 version；否则重命名前打开编辑弹窗的人保存时会静默覆盖新地市名
    expect(((await get(`/api/projects/${p1.id}`)) as { version: number }).version).toBe(v1 + 1);
    expect(((await get(`/api/projects/${p2.id}`)) as { version: number }).version).toBe(v2); // 另一区域的项目没被改动

    expect((await patchJson(`/api/regions/${lz.id}`, { name: '天水' })).statusCode).toBe(409);
    expect((await patchJson(`/api/regions/${lz.id}`, { name: ' ' })).statusCode).toBe(400);
    expect((await patchJson('/api/regions/nope', { name: 'x' })).statusCode).toBe(404);
  });

  it('归档式删除：项目上的地市文本不变，写审计；之后可重新新增（恢复原记录）', async () => {
    const lz = await mk('甘肃电信', '兰州');
    const p = await mkProject('甘肃电信', '兰州', '甘肃项目');

    const res = await del(lz.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ usedByProjects: 1 });
    expect(await list()).toEqual([]);
    expect(((await get(`/api/projects/${p.id}`)) as { region: string }).region).toBe('兰州');
    expect((await del(lz.id)).statusCode).toBe(404);

    const again = await mk('甘肃电信', '兰州');
    expect(again.id).toBe(lz.id);
    expect(await sql(ctx.db, "SELECT action FROM audit_log WHERE entity='region' AND entity_id=? ORDER BY created_at, seq").all(lz.id)).toEqual([
      { action: 'create' },
      { action: 'delete' },
      { action: 'restore' }
    ]);
  });
});
describe('支出分类管理', () => {
  const cats = async () =>
    (await ctx.app.inject({ url: '/api/categories' })).json() as Array<{ id: string; name: string; kind: string; builtin: boolean }>;
  const expenseCats = async () => (await cats()).filter((c) => c.kind === 'expense');
  const del = (id: string) => ctx.app.inject({ method: 'DELETE', url: `/api/categories/${id}` });

  it('默认只有 12 个内置支出分类，且全部锁定（不可编辑/删除）；「其他支出」固定在内置分类的最后一个', async () => {
    const list = await expenseCats();
    expect(list.map((c) => c.name)).toEqual([
      '工资薪酬', '社保', '差旅费', '房租水电', '经营费', '员工报销', '企信支付下家分包费', '企信支付陈沛', '车辆',
      '人情往来', '家庭支出', '其他支出'
    ]);
    expect(list.every((c) => c.builtin)).toBe(true);
    // 新增自定义分类排在全部内置分类之后，「其他支出」仍是最后一个内置分类
    await post('/api/categories', { name: '培训费', kind: 'expense' });
    const after = (await expenseCats()).map((c) => c.name);
    expect(after.indexOf('其他支出')).toBe(11);
    expect(after[12]).toBe('培训费');
    for (const c of list) {
      expect((await patchJson(`/api/categories/${c.id}`, { name: '改名' })).statusCode).toBe(403);
      expect((await del(c.id)).statusCode).toBe(403);
    }
  });

  it('可新增支出分类并编辑；重名按类型区分；删除后流水改挂「其他支出」而非「其他收入」', async () => {
    const a = await makeAccount('银行A', 1000);
    const created = await post('/api/categories', { name: '培训费', kind: 'expense' });
    expect(created.statusCode).toBe(201);
    const cat = created.json() as { id: string; builtin: boolean };
    expect(cat.builtin).toBe(false);
    expect((await post('/api/categories', { name: '培训费', kind: 'expense' })).statusCode).toBe(409);
    expect((await post('/api/categories', { name: '培训费', kind: 'income' })).statusCode).toBe(201); // 收入同名不冲突

    expect((await patchJson(`/api/categories/${cat.id}`, { name: '培训支出' })).json()).toMatchObject({ name: '培训支出' });

    await post('/api/transactions', { occurredOn: '2026-01-10', type: 'expense', amount: 100, accountId: a.id, categoryId: cat.id });
    expect((await del(cat.id)).json()).toEqual({ movedTransactions: 1 });
    const items = ((await ctx.app.inject({ url: '/api/transactions' })).json() as { items: Array<{ categoryName: string }> }).items;
    expect(items[0]!.categoryName).toBe('其他支出');
    expect((await expenseCats()).map((c) => c.name)).not.toContain('培训支出');
  });
});
