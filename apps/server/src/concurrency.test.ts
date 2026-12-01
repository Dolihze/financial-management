import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp, type TestApp } from './testing/app';
import { setRaceWindow } from './testing/hooks';
import { sql } from './testing/sql';

/**
 * 并发正确性：多用户同时操作时，行锁 / 咨询锁 / 唯一索引必须真的挡住竞态。
 * 每个用例都用 Promise.all 同时发出多个请求（连接池里是不同的数据库连接，真并发），
 * 断言「恰好一个成功、其余按业务规则被拒绝」，且数据保持一致。
 */
let ctx: TestApp;
beforeEach(async () => {
  ctx = await buildTestApp();
  // 把「检查之后、写入之前」的窗口拉长到 60ms，让竞态必然发生：这样去掉锁测试一定变红，才能证明锁真的在起作用
  setRaceWindow(60);
});
afterEach(async () => {
  setRaceWindow(0);
  await ctx.dispose();
});

const post = (url: string, payload: unknown = {}) => ctx.app.inject({ method: 'POST', url, payload: payload as object });
const patch = (url: string, payload: unknown) => ctx.app.inject({ method: 'PATCH', url, payload: payload as object });
const get = async (url: string) => (await ctx.app.inject({ url })).json();
const statuses = (rs: Array<{ statusCode: number }>) => rs.map((r) => r.statusCode).sort();

function multipart(file: Buffer, filename = 'a.xlsx') {
  const boundary = '----fmconc';
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { payload: Buffer.concat([head, file, tail]), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

let accountId = '';
beforeEach(async () => {
  const res = await post('/api/accounts', { name: '入账户', type: 'bank', bankName: '测试银行', accountNo: '6222000011112222', openingBalance: 0, openedOn: '2000-01-01' });
  accountId = (res.json() as { id: string }).id;
});

const newProject = async (name: string) =>
  ((await post('/api/projects', { region: '天水', name, contractPrice: 1000, qxReceived: 800, qxSubcontractFee: 400, chenPei: 50, qxProfit: 350 })).json() as { id: string }).id;

describe('并发：唯一性由数据库索引兜底', () => {
  it('同时创建同号批次：恰好一个成功，其余 409', async () => {
    const rs = await Promise.all(Array.from({ length: 6 }, () => post('/api/batches', { batchNo: 11 })));
    expect(statuses(rs)).toEqual([201, 409, 409, 409, 409, 409]);
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM batch WHERE batch_no = 11 AND archived = 0').get()).toEqual({ n: 1 });
  });

  it('同时创建同名项目：恰好一个成功，其余 409 DUPLICATE_NAME', async () => {
    const body = { region: '天水', name: '抢名项目', contractPrice: 1, qxReceived: 0, qxSubcontractFee: 0, chenPei: 0, qxProfit: 0 };
    const rs = await Promise.all(Array.from({ length: 6 }, () => post('/api/projects', body)));
    expect(statuses(rs)).toEqual([201, 409, 409, 409, 409, 409]);
    expect(rs.filter((r) => r.statusCode === 409).every((r) => r.json().code === 'DUPLICATE_NAME')).toBe(true);
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM project WHERE name = '抢名项目'").get()).toEqual({ n: 1 });
  });

  it('同时创建同编号合同（各用不同项目）：恰好一个成功，其余 409，失败的请求不会把项目归入合同', async () => {
    const batchId = ((await post('/api/batches', { batchNo: 12 })).json() as { id: string }).id;
    const ids = await Promise.all(Array.from({ length: 5 }, (_, i) => newProject(`抢号项目${i}`)));
    const rs = await Promise.all(ids.map((projectId) => post('/api/contracts', { batchId, contractNo: 'HT-RACE', projects: [{ projectId, contractPrice: 1000 }] })));
    expect(statuses(rs)).toEqual([201, 409, 409, 409, 409]);
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM contract WHERE contract_no = 'HT-RACE'").get()).toEqual({ n: 1 });
    // 只有成功那个合同带走了一个项目，其余项目仍未结算
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM project WHERE contract_id IS NOT NULL').get()).toEqual({ n: 1 });
  });
});

describe('并发：同一个项目被同时归入两个合同', () => {
  // 注意：这里有两道防线——行锁（让后到者等待并看到先到者的结果）和写入语句里的 `contract_id IS NULL` 守卫（行锁失效时由数据库兜底）。
  // 所以单独去掉行锁，这个用例仍然会通过：这是纵深防御的预期表现，不是漏测。
  it('恰好一个成功，另一个 409 PROJECT_ALREADY_IN_CONTRACT，项目只属于一个合同', async () => {
    const batchId = ((await post('/api/batches', { batchNo: 13 })).json() as { id: string }).id;
    const pid = await newProject('被抢的项目');
    const rs = await Promise.all(
      ['HT-A', 'HT-B', 'HT-C', 'HT-D'].map((contractNo) => post('/api/contracts', { batchId, contractNo, projects: [{ projectId: pid, contractPrice: 1000 }] }))
    );
    expect(statuses(rs)).toEqual([201, 409, 409, 409]);
    expect(rs.filter((r) => r.statusCode === 409).every((r) => r.json().code === 'PROJECT_ALREADY_IN_CONTRACT')).toBe(true);
    const rows = await sql(ctx.db, 'SELECT contract_id FROM project WHERE id = ?').all<{ contract_id: string }>(pid);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.contract_id).toBeTruthy();
  });
});

describe('并发：同一个项目同时入账（企信收到钱）', () => {
  it('恰好入账一次：只产生一笔流水、一条有效入账记录，余额只加一次', async () => {
    const batchId = ((await post('/api/batches', { batchNo: 14 })).json() as { id: string }).id;
    const pid = await newProject('重复入账项目');
    await post('/api/contracts', { batchId, contractNo: 'HT-POST', projects: [{ projectId: pid, contractPrice: 1000 }] });
    const p = await get(`/api/projects/${pid}`);
    const submit = () => patch(`/api/projects/${pid}`, { ...p, shPaid: true, postingAccountId: accountId, postingDate: '2026-03-15' });

    const rs = await Promise.all(Array.from({ length: 6 }, submit));
    // 第一个入账成功；其余看到「已是是」后不再入账（保持 200），或被判定为并发冲突——无论哪种，都只能入账一次
    expect(rs.every((r) => r.statusCode === 200 || r.statusCode === 409)).toBe(true);
    expect(rs.filter((r) => r.statusCode === 200).length).toBeGreaterThanOrEqual(1);

    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM project_posting WHERE project_id = ? AND kind = 'qx_received' AND active = 1").get(pid)).toEqual({ n: 1 });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 1 });
    expect((await get(`/api/accounts/${accountId}`)).balance).toBe(800); // 只加了一次企信实收
    expect((await get('/api/overview/integrity')).ok).toBe(true);
  });

  it('同时「入账」和「回退」交错：最终项目标记、入账记录、流水三者一致', async () => {
    const batchId = ((await post('/api/batches', { batchNo: 15 })).json() as { id: string }).id;
    const pid = await newProject('入账回退交错');
    await post('/api/contracts', { batchId, contractNo: 'HT-FLIP', projects: [{ projectId: pid, contractPrice: 1000 }] });
    const base = await get(`/api/projects/${pid}`);
    // 先入账一次
    expect((await patch(`/api/projects/${pid}`, { ...base, shPaid: true, postingAccountId: accountId, postingDate: '2026-03-15' })).statusCode).toBe(200);
    const posted = await get(`/api/projects/${pid}`);
    // 同时发出：4 个回退 + 4 个再入账
    await Promise.all([
      ...Array.from({ length: 4 }, () => patch(`/api/projects/${pid}`, { ...posted, shPaid: false })),
      ...Array.from({ length: 4 }, () => patch(`/api/projects/${pid}`, { ...posted, shPaid: true, postingAccountId: accountId, postingDate: '2026-03-16' }))
    ]);
    const final = await get(`/api/projects/${pid}`);
    const postings = ((await sql(ctx.db, "SELECT COUNT(*) AS n FROM project_posting WHERE project_id = ? AND kind = 'qx_received' AND active = 1").get(pid)) as { n: number }).n;
    const txs = ((await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()) as { n: number }).n;
    // 不管谁先谁后：标记为是 <=> 恰有一条入账记录 <=> 恰有一笔流水；标记为否 <=> 都没有
    expect(postings).toBe(final.shPaid ? 1 : 0);
    expect(txs).toBe(postings);
    expect((await get(`/api/accounts/${accountId}`)).balance).toBe(postings * 800);
    expect((await get('/api/overview/integrity')).ok).toBe(true);
  });
});

describe('并发：存档与修改交错', () => {
  const doneProject = async (batchNo: number) => {
    const batchId = ((await post('/api/batches', { batchNo })).json() as { id: string }).id;
    const pid = await newProject(`存档项目${batchNo}`);
    const contractId = ((await post('/api/contracts', { batchId, contractNo: `HT-S${batchNo}`, projects: [{ projectId: pid, contractPrice: 1000 }] })).json() as { id: string }).id;
    const p = await get(`/api/projects/${pid}`);
    const cp = ((await post('/api/counterparties', { name: `下家${batchNo}` })).json() as { id: string }).id;
    await patch(`/api/projects/${pid}`, { ...p, shPaid: true, paidSubcontractor: true, paidChenPei: true, postingAccountId: accountId, postingCounterpartyId: cp, postingDate: '2026-03-15' });
    return { batchId, pid, contractId };
  };

  it('存档的同时修改项目：存档生效后，修改要么在存档前完成、要么被 409 BATCH_SEALED 拒绝，不会在存档批次里写入', async () => {
    const { batchId, pid } = await doneProject(21);
    const p = await get(`/api/projects/${pid}`);
    const [sealRes, ...edits] = await Promise.all([
      post('/api/batches/seal', { batchIds: [batchId] }),
      ...Array.from({ length: 5 }, (_, i) => patch(`/api/projects/${pid}`, { ...p, note: `并发备注${i}` }))
    ]);
    expect(sealRes.statusCode).toBe(200);
    // 受控结果：200 成功 / 409 BATCH_SEALED（存档后被拒）/ 409 VERSION_CONFLICT（五个编辑带同一个 version，先提交的那个让其余的版本过期）。
    // 绝不能是 500，也不能有写入落进存档批次（下面「存档后再改」与备注断言守着这一点）
    const controlled = (r: { statusCode: number; json: () => { code?: string } }) =>
      r.statusCode === 200 || (r.statusCode === 409 && ['BATCH_SEALED', 'VERSION_CONFLICT'].includes(r.json().code ?? ''));
    expect(edits.every(controlled), `非受控结果：${edits.map((r) => `${r.statusCode}/${r.json().code ?? ''}`)}`).toBe(true);
    // 存档之后再改一次：必定被拒
    expect((await patch(`/api/projects/${pid}`, { ...p, note: '存档后' })).json()).toMatchObject({ code: 'BATCH_SEALED' });
    const note = ((await get(`/api/projects/${pid}`)) as { note: string }).note;
    expect(note).not.toBe('存档后');
  });

  it('存档的同时往批次里新建合同：新合同要么先于存档（此时存档会因其项目未走完被拒），要么被 BATCH_SEALED 拒绝；存档批次下不会出现存档后新增的合同', async () => {
    const { batchId } = await doneProject(22);
    const extra = await newProject('存档竞态新增项目');
    const [sealRes, createRes] = await Promise.all([
      post('/api/batches/seal', { batchIds: [batchId] }),
      post('/api/contracts', { batchId, contractNo: 'HT-LATE', projects: [{ projectId: extra, contractPrice: 1000 }] })
    ]);
    const batch = await get(`/api/batches/${batchId}`);
    if (batch.sealedAt) {
      // 批次最终是存档状态 => 存档成功；此时新合同必须没写进去（或存档发生在合同创建之后，但那样合同的项目未走完存档应被拒——二者矛盾，所以只可能是前者）
      expect(sealRes.statusCode).toBe(200);
      expect(createRes.statusCode).toBe(409);
      expect(createRes.json().code).toBe('BATCH_SEALED');
      expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM contract WHERE contract_no = 'HT-LATE'").get()).toEqual({ n: 0 });
    } else {
      // 合同先建成，存档因批次里多了未走完的项目被拒
      expect(createRes.statusCode).toBe(201);
      expect(sealRes.statusCode).toBe(409);
    }
  });

  it('同时存档同一批次多次：恰好一个成功，其余 409，只写一条存档审计', async () => {
    const { batchId } = await doneProject(23);
    const rs = await Promise.all(Array.from({ length: 5 }, () => post('/api/batches/seal', { batchIds: [batchId] })));
    expect(statuses(rs)).toEqual([200, 409, 409, 409, 409]);
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='batch' AND action='seal' AND entity_id=?").get(batchId)).toEqual({ n: 1 });
  });

  it('两个请求以相反顺序同时存档同一组批次：不会死锁，二者都完成（一个成功、一个 409）', async () => {
    const a = await doneProject(24);
    const b = await doneProject(25);
    const rs = await Promise.all([
      post('/api/batches/seal', { batchIds: [a.batchId, b.batchId] }),
      post('/api/batches/seal', { batchIds: [b.batchId, a.batchId] })
    ]);
    expect(statuses(rs)).toEqual([200, 409]);
  });
});

describe('并发：重复导入与撤销', () => {
  const txXlsx = async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('s');
    ws.addRow(['日期', '类型', '金额', '账户', '分类', '往来单位', '备注']);
    ws.addRow(['2026-03-01', '收入', 100, '入账户', '', '甲公司', '并发导入']);
    return Buffer.from(await wb.xlsx.writeBuffer());
  };

  it('同一个文件同时导入多次：恰好导入一次（文件哈希咨询锁），其余 409 FILE_ALREADY_IMPORTED', async () => {
    const file = await txXlsx();
    const rs = await Promise.all(
      Array.from({ length: 5 }, () => ctx.app.inject({ method: 'POST', url: '/api/imports/commit', ...multipart(file) }))
    );
    expect(statuses(rs)).toEqual([201, 409, 409, 409, 409]);
    expect(rs.filter((r) => r.statusCode === 409).every((r) => r.json().code === 'FILE_ALREADY_IMPORTED')).toBe(true);
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 1 });
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM counterparty WHERE name = '甲公司'").get()).toEqual({ n: 1 });
  });

  it('两份不同的文件同时导入、都含同一个「新」往来单位：都成功，只创建一个往来单位（唯一冲突后复用，不是 500）', async () => {
    const mk = async (note: string, amount: number) => {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('s');
      ws.addRow(['日期', '类型', '金额', '账户', '分类', '往来单位', '备注']);
      ws.addRow(['2026-03-01', '收入', amount, '入账户', '', '共用新公司', note]);
      return Buffer.from(await wb.xlsx.writeBuffer());
    };
    // 金额各不相同 -> 去重指纹（日期+类型+金额+往来单位+账户，不含备注）各不相同；内容不同 -> 文件哈希不同 -> 不会被文件级咨询锁串行化。
    // 这样四个导入只会在「同时创建同名新往来单位」这一点上竞争（之前只有备注不同，指纹相同，偶尔被去重拦成 409，与本用例要测的无关）
    const files = await Promise.all(['文件甲', '文件乙', '文件丙', '文件丁'].map((n, i) => mk(n, 100 + i)));
    const rs = await Promise.all(files.map((f, i) => ctx.app.inject({ method: 'POST', url: '/api/imports/commit', ...multipart(f, `f${i}.xlsx`) })));
    expect(statuses(rs), JSON.stringify(rs.filter((r) => r.statusCode !== 201).map((r) => r.json()))).toEqual([201, 201, 201, 201]);
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM counterparty WHERE name = '共用新公司'").get()).toEqual({ n: 1 });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 4 });
    // 四笔流水都关联到了同一个往来单位
    expect(await sql(ctx.db, 'SELECT COUNT(DISTINCT counterparty_id) AS n FROM tx').get()).toEqual({ n: 1 });
  });

  it('导入的往来单位名称被一个已删除（归档）的往来单位占用：409，整批不入库（不是 500）', async () => {
    const cp = ((await post('/api/counterparties', { name: '已删除单位' })).json() as { id: string }).id;
    expect((await ctx.app.inject({ method: 'DELETE', url: `/api/counterparties/${cp}` })).statusCode).toBe(200);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('s');
    ws.addRow(['日期', '类型', '金额', '账户', '分类', '往来单位', '备注']);
    ws.addRow(['2026-03-01', '收入', 100, '入账户', '', '已删除单位', 'x']);
    const res = await ctx.app.inject({ method: 'POST', url: '/api/imports/commit', ...multipart(Buffer.from(await wb.xlsx.writeBuffer())) });
    expect([409, 422]).toContain(res.statusCode); // 解析阶段按行报错 422，或事务内兜底 409，都不能是 500
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 });
  });

  it('同一批导入同时撤销：恰好撤销一次，其余 409 ALREADY_REVERTED；只写一条撤销审计', async () => {
    const file = await txXlsx();
    const batch = (await ctx.app.inject({ method: 'POST', url: '/api/imports/commit', ...multipart(file) })).json() as { id: string };
    const rs = await Promise.all(Array.from({ length: 5 }, () => post(`/api/imports/${batch.id}/revert`)));
    expect(statuses(rs)).toEqual([200, 409, 409, 409, 409]);
    expect(await sql(ctx.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity='import_batch' AND action='revert'").get()).toEqual({ n: 1 });
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 0 });
  });
});

describe('并发：账户与流水', () => {
  it('同时给同一账户记很多笔流水：余额等于所有成功流水之和（没有丢失更新）', async () => {
    const rs = await Promise.all(
      Array.from({ length: 20 }, (_, i) => post('/api/transactions', { occurredOn: '2026-03-01', type: 'income', amount: 100 + i, accountId }))
    );
    expect(rs.every((r) => r.statusCode === 201)).toBe(true);
    const expected = Array.from({ length: 20 }, (_, i) => 100 + i).reduce((s, v) => s + v, 0);
    expect((await get(`/api/accounts/${accountId}`)).balance).toBe(expected);
    expect(await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get()).toEqual({ n: 20 });
  });

  it('同时编辑和删除同一笔流水：互不破坏——结果受控（200 / 404 / 409 VERSION_CONFLICT），不留孤儿分录，余额与剩余流水一致', async () => {
    const tx = (await post('/api/transactions', { occurredOn: '2026-03-01', type: 'income', amount: 500, accountId })).json() as { id: string };
    const rs = await Promise.all([
      ...Array.from({ length: 4 }, (_, i) => patch(`/api/transactions/${tx.id}`, { occurredOn: '2026-03-02', type: 'income', amount: 600 + i, accountId })),
      ctx.app.inject({ method: 'DELETE', url: `/api/transactions/${tx.id}` })
    ]);
    // 并发冲突必须得到受控的结果，绝不能是 500：没有行锁时，编辑会在被删掉的流水上崩溃成 500。
    // 受控结果：200 成功 / 404 已不存在 / 409 VERSION_CONFLICT（别人先改了，version 已变，乐观锁拒绝）
    expect(rs.map((r) => r.statusCode).filter((c) => ![200, 404, 409].includes(c)), `出现了非受控状态码：${rs.map((r) => r.statusCode)}`).toEqual([]);
    expect(rs.filter((r) => r.statusCode === 409).every((r) => r.json().code === 'VERSION_CONFLICT')).toBe(true);

    // 乐观锁下「删除」不一定赢：若某次编辑先提交，删除带着旧 version 被拒（409），流水留下——这正是乐观锁要的（不删用户没看过的新内容）。
    // 不变量：流水要么被删光（0 笔 0 分录 余额 0），要么恰好剩 1 笔且恰好 1 条分录、余额 = 该笔金额；绝不出现孤儿分录。
    const txCount = (await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx').get() as { n: number }).n;
    const lineCount = (await sql(ctx.db, 'SELECT COUNT(*) AS n FROM tx_line').get() as { n: number }).n;
    expect(lineCount).toBe(txCount);
    expect(txCount === 0 || txCount === 1).toBe(true);
    const balance = (await get(`/api/accounts/${accountId}`)).balance;
    if (txCount === 0) expect(balance).toBe(0);
    else {
      const left = (await sql(ctx.db, 'SELECT SUM(amount) AS s FROM tx_line').get() as { s: number }).s;
      expect(balance).toBe(left);
    }
  });

  it('记账的同时归档该账户（错开启动时刻，多轮）：永远不会出现「已归档、却有余额」的账户', async () => {
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // 记账先开始、归档稍后到达（落在记账「检查账户 -> 写入」的窗口里），以及归档先开始、记账稍后到达，两种交错都覆盖
    for (const [round, archiveFirst] of [[0, false], [1, false], [2, true], [3, true]] as const) {
      const a = ((await post('/api/accounts', { name: `交错账户${round}`, type: 'alipay', openingBalance: 0, openedOn: '2000-01-01' })).json() as { id: string }).id;
      const record = () => post('/api/transactions', { occurredOn: '2026-03-01', type: 'income', amount: 700, accountId: a });
      const archive = () => post(`/api/accounts/${a}/archive`);
      const [txRes, archRes] = archiveFirst
        ? await Promise.all([archive(), delay(25).then(record)]).then(([x, y]) => [y, x] as const)
        : await Promise.all([record(), delay(25).then(archive)]);
      const acc = await get(`/api/accounts/${a}`);
      // 核心不变量：已归档的账户余额必须为 0（归档时要求余额为 0，之后也不能再被记账）
      expect(acc.archived && acc.balance !== 0, `第 ${round} 轮：已归档账户出现余额 ${acc.balance}（记账 ${txRes.statusCode} / 归档 ${archRes.statusCode}）`).toBe(false);
      // 两个请求不会都成功：归档成功说明账户当时没有余额，这时记账必须被拒
      expect(txRes.statusCode === 201 && archRes.statusCode === 200, `第 ${round} 轮：记账与归档都成功了`).toBe(false);
    }
  });
});
