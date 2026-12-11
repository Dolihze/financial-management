/**
 * 生成演示用假数据。
 *
 * 用法（在仓库根目录；需要开发用本地 PG 已在运行——`npm run dev:demo` 会自动启动它）：
 *   npm run seed -w @fm/server                 # 写入演示库 financial_management_demo（库里已有数据则报错，不覆盖）
 *   npm run seed -w @fm/server -- --reset      # 清空演示库后重新生成
 *   npm run seed -w @fm/server -- --count=3000 --months=24 --seed=7
 *   默认：50 条流水（含固定月度支出）、时间跨度 3 个月
 *   另外固定生成「项目管理」演示数据：地市字典、甘肃电信 4 个批次 / 安徽铁通 3 个批次、合同、项目
 *   （含已入账、已存档批次与未结算项目），项目入账产生的流水会计入上面的流水总数之外。
 *
 * 预览演示库（会在演示库为空时自动调用本脚本）：
 *   npm run dev:demo
 *
 * 设计要点：
 * - 走服务层（AccountService / TransactionService），不直接写 SQL：数据与真实使用一致，
 *   有审计日志，余额由流水推导。
 * - 固定随机种子：同样参数每次生成完全相同的数据，便于复现问题。
 * - 金额一律整数分，不使用浮点做金额运算。
 * - 安全：拒绝写入真实开发库（financial_management），只允许写演示库或名字含 demo / test 的库；
 *   生产库（任何非 127.0.0.1 的主机）一律拒绝。
 */
import pg from 'pg';
import type { ActiveAccountType, CreateTransactionInput, ProjectArea } from '@fm/shared';
import { getDemoDatabaseUrl } from '../src/config';
import { openDatabase, redactUrl } from '../src/db/database';
import { assertSafeSeedTarget } from './seedGuard';
import { AccountService } from '../src/services/accountService';
import { BatchService } from '../src/services/batchService';
import { CategoryService } from '../src/services/categoryService';
import { ContractService } from '../src/services/contractService';
import { CounterpartyService } from '../src/services/counterpartyService';
import { ProjectService } from '../src/services/projectService';
import { RegionService } from '../src/services/regionService';
import { TransactionService } from '../src/services/transactionService';
import type { Actor } from '../src/auth/actor';


/** seed 脚本的操作人：审计里能看出这批数据是脚本生成的 */
const SEED_ACTOR: Actor = { id: 'seed', name: 'seed 脚本' };

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------
interface Options {
  reset: boolean;
  /** 演示库里已有数据就什么都不做并正常退出（dev:demo 用：首次造数据，之后直接用） */
  ifEmpty: boolean;
  count: number;
  months: number;
  seed: number;
  db: string;
}

function parseArgs(argv: string[]): Options {
  const flag = (name: string) => argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  const value = (name: string, fallback: string) => {
    const f = flag(name);
    return f?.includes('=') ? f.slice(f.indexOf('=') + 1) : fallback;
  };
  const num = (name: string, fallback: number) => {
    const n = Number(value(name, String(fallback)));
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} 必须是正整数`);
    return n;
  };
  return {
    reset: Boolean(flag('reset')),
    ifEmpty: Boolean(flag('if-empty')),
    count: num('count', 50),
    months: num('months', 3),
    seed: num('seed', 20260101),
    db: value('db', getDemoDatabaseUrl())
  };
}

// ---------------------------------------------------------------------------
// 可复现的伪随机数（mulberry32）
// ---------------------------------------------------------------------------
function makeRng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    /** [min, max] 闭区间整数 */
    int: (min: number, max: number) => Math.floor(next() * (max - min + 1)) + min,
    pick: <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!,
    /** 按权重挑选 */
    weighted: <T>(items: ReadonlyArray<readonly [T, number]>): T => {
      const total = items.reduce((s, [, w]) => s + w, 0);
      let r = next() * total;
      for (const [item, w] of items) {
        r -= w;
        if (r <= 0) return item;
      }
      return items[items.length - 1]![0];
    }
  };
}

// ---------------------------------------------------------------------------
// 素材
// ---------------------------------------------------------------------------
const ACCOUNTS: Array<{ name: string; type: ActiveAccountType; opening: number; note: string; bankName?: string; accountNo?: string }> = [
  { name: '招商银行基本户', type: 'bank', opening: 80_000_000, note: '主结算账户，尾号 8826', bankName: '招商银行杭州分行', accountNo: '571900000010888826' },
  { name: '工商银行一般户', type: 'bank', opening: 12_000_000, note: '工资代发、社保扣缴', bankName: '工商银行杭州西湖支行', accountNo: '1202020000000123456' },

  { name: '支付宝企业账户', type: 'alipay', opening: 2_000_000, note: '线上收款' },
  { name: '微信商户号', type: 'wechat', opening: 800_000, note: '小程序收款' }
];

const CUSTOMERS = ['杭州云岚科技', '深圳启明电子', '上海瑞丰贸易', '北京远景咨询', '成都锦程物流', '苏州恒达制造', '广州博雅文化', '武汉楚天实业', '南京金陵软件', '宁波海润进出口'];
const SUPPLIERS = ['东莞精工五金', '宁波鑫达包装', '佛山永盛材料', '京东企业购', '得力办公直营', '顺丰速运', '中国移动', '国家电网', '链家地产', '阿里云'];
const STAFF = ['张伟', '王芳', '李娜', '刘洋', '陈静', '杨磊', '赵敏', '黄涛'];
const CITIES = ['上海', '深圳', '北京', '成都', '杭州', '西安'];

type Kind = 'income' | 'expense';
interface Template {
  kind: Kind;
  category: string;
  weight: number;
  /** 金额范围（元），生成时转整数分 */
  range: readonly [number, number];
  /** 返回 [摘要, 往来单位] */
  make: (r: ReturnType<typeof makeRng>) => readonly [string, string];
  /** 常用账户名（按权重） */
  accounts: ReadonlyArray<readonly [string, number]>;
}

const TEMPLATES: Template[] = [
  {
    kind: 'income', category: '主营业务收入', weight: 38, range: [3_000, 180_000],
    make: (r) => { const c = r.pick(CUSTOMERS); return [`${c}货款`, c]; },
    accounts: [['招商银行基本户', 8], ['支付宝企业账户', 1], ['微信商户号', 1]]
  },
  {
    kind: 'income', category: '其他业务收入', weight: 6, range: [500, 20_000],
    make: (r) => { const c = r.pick(CUSTOMERS); return [`${c}技术服务费`, c]; },
    accounts: [['招商银行基本户', 1]]
  },
  {
    kind: 'income', category: '利息收入', weight: 2, range: [20, 900],
    make: () => ['活期存款利息', '招商银行'],
    accounts: [['招商银行基本户', 3], ['工商银行一般户', 1]]
  },
  {
    kind: 'income', category: '其他收入', weight: 2, range: [100, 3_000],
    make: () => ['废品处理收入', '回收站'],
    accounts: [['支付宝企业账户', 1]]
  },
  {
    kind: 'expense', category: '其他支出', weight: 22, range: [2_000, 120_000],
    make: (r) => { const s = r.pick(SUPPLIERS.slice(0, 4)); return [`${s}采购原材料`, s]; },
    accounts: [['招商银行基本户', 9], ['工商银行一般户', 1]]
  },
  {
    kind: 'expense', category: '经营费', weight: 12, range: [30, 2_800],
    make: (r) => { const s = r.pick(['得力办公直营', '京东企业购']); return [r.pick(['打印纸与耗材', '办公椅采购', '文具用品', '饮用水与茶歇', '保洁用品']), s]; },
    accounts: [['支付宝企业账户', 4], ['微信商户号', 3], ['招商银行基本户', 1]]
  },
  {
    kind: 'expense', category: '差旅费', weight: 8, range: [200, 6_500],
    make: (r) => { const p = r.pick(STAFF); return [`${p}${r.pick(CITIES)}出差${r.pick(['机票', '高铁票', '住宿费', '餐补', '打车费'])}`, p]; },
    accounts: [['招商银行基本户', 3], ['微信商户号', 2], ['支付宝企业账户', 2]]
  },
  {
    kind: 'expense', category: '经营费', weight: 5, range: [800, 30_000],
    make: (r) => [r.pick(['信息流广告投放', '展会摊位费', '宣传物料制作', '短视频代运营']), r.pick(['巨量引擎', '会展中心', '广告公司'])],
    accounts: [['支付宝企业账户', 3], ['招商银行基本户', 2]]
  },
  {
    kind: 'expense', category: '其他支出', weight: 4, range: [50, 5_000],
    make: (r) => [r.pick(['快递费', '汽车加油', '团建活动', '维修费', '会务费']), r.pick(['顺丰速运', '中石化', '本地商户'])],
    accounts: [['微信商户号', 3], ['支付宝企业账户', 2], ['招商银行基本户', 1]]
  }
];

// ---------------------------------------------------------------------------
// 日期工具（本地日期字符串，避免 toISOString 的时区偏移）
// ---------------------------------------------------------------------------
const pad = (n: number) => String(n).padStart(2, '0');
const fmt = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const lastDayOf = (y: number, m: number) => new Date(y, m + 1, 0).getDate();

/** 金额：元 -> 整数分，并抹成"像真账"的取整（多数为整十/整百，少数带角分） */
function yuanToCents(r: ReturnType<typeof makeRng>, min: number, max: number): number {
  const yuan = r.int(min, max);
  const style = r.next();
  if (style < 0.55) return Math.round(yuan / 100) * 100 * 100 || min * 100; // 整百
  if (style < 0.8) return Math.round(yuan / 10) * 10 * 100 || min * 100; // 整十
  return yuan * 100 + r.int(0, 99); // 带角分
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  const opt = parseArgs(process.argv.slice(2));

  // 安全：只允许写本机的、名字带 demo / test 的库；绝不碰真实开发库，更不能碰远程（生产）库。
  // 之后一律用守卫返回的「干净连接串」连库（不含查询参数），保证检查的值就是 pg 实际连接的值
  const { url: dbUrl, database: dbName } = assertSafeSeedTarget(opt.db);

  // 演示库不存在时先创建（库本身，不是表）；--reset 时清空整个 schema 后重建
  await ensureDatabaseExists(dbUrl);
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  try {
    const hasData = (await admin.query("SELECT to_regclass('public.account') AS t")).rows[0].t !== null;
    if (hasData) {
      if (opt.ifEmpty && !opt.reset) {
        console.log(`演示库「${dbName}」里已有数据，直接使用（加 --reset 可清空重新生成）。`);
        return;
      }
      if (!opt.reset) throw new Error(`演示库「${dbName}」里已有数据。加 --reset 清空后重新生成。`);
      await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    }
  } finally {
    await admin.end();
  }

  const actor = SEED_ACTOR;
  const db = await openDatabase(dbUrl);
  const accounts = new AccountService(db);
  const categories = new CategoryService(db);
  const counterparties = new CounterpartyService(db);
  const txs = new TransactionService(db);

  await categories.seedDefaults();
  // 默认只有「其他收入」；演示库额外新增几个用户自定义收入分类
  for (const name of ['主营业务收入', '其他业务收入', '利息收入']) await categories.create(actor, { name, kind: 'income' });

  const r = makeRng(opt.seed);

  // 1) 账户
  const accId = new Map<string, string>();
  for (const a of ACCOUNTS) {
    accId.set(a.name, (await accounts.create(actor, { name: a.name, type: a.type, openingBalance: a.opening, bankName: a.bankName, accountNo: a.accountNo, note: a.note })).id);
  }
  const catId = new Map((await categories.list()).map((c) => [`${c.kind}:${c.name}`, c.id] as const));
  const A = (name: string) => accId.get(name)!;
  // 往来单位：规划流水时只记「名称」（同步，保持随机序列不变），入库前统一把名称解析成 id（不存在则经服务层创建，保证有审计日志）。
  // 内置往来单位（迁移已写入）直接复用。
  const cpIds = new Map<string, string>();
  for (const c of await counterparties.list()) cpIds.set(c.name, c.id);
  const CP = (name: string): string => name; // 规划阶段：counterpartyId 暂存往来单位「名称」，入库前替换成真实 id

  // 2) 流水：开始日期 = 今天往前 months 个月
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth() - opt.months + 1, 1);
  const spanDays = Math.max(1, Math.round((today.getTime() - start.getTime()) / 86_400_000));

  const planned: CreateTransactionInput[] = [];

  // 2a) 固定的月度支出：房租、工资、社保、税费(其他支出)、云服务（让总览趋势有规律）
  for (let i = 0; i < opt.months; i++) {
    const ym = new Date(start.getFullYear(), start.getMonth() + i, 1);
    const y = ym.getFullYear();
    const m = ym.getMonth();
    const day = (d: number) => fmt(new Date(y, m, Math.min(d, lastDayOf(y, m))));
    const notFuture = (s: string) => s <= fmt(today);
    const fixed: Array<{ d: number; who: string; cat: string; yuan: number; acc: string }> = [
      { d: 1, who: '链家地产', cat: '房租水电', yuan: 18_000, acc: '招商银行基本户' },
      { d: 10, who: '全体员工', cat: '工资薪酬', yuan: 52_000 + r.int(-3, 3) * 1_000, acc: '工商银行一般户' },
      { d: 12, who: '社保局', cat: '社保', yuan: 14_800, acc: '工商银行一般户' },
      { d: 15, who: '税务局', cat: '其他支出', yuan: 6_000 + r.int(0, 12) * 500, acc: '招商银行基本户' },
      { d: 20, who: '阿里云', cat: '经营费', yuan: 1_280 + r.int(0, 8) * 10, acc: '支付宝企业账户' }
    ];
    for (const f of fixed) {
      if (!notFuture(day(f.d))) continue;
      const tx: CreateTransactionInput = {
        occurredOn: day(f.d), type: 'expense', amount: f.yuan * 100,
        accountId: A(f.acc), categoryId: catId.get(`expense:${f.cat}`) ?? null, counterpartyId: CP(f.who)
      };
      planned.push(tx);
    }
  }

  // 2b) 随机的日常收支
  const randomCount = Math.max(0, opt.count - planned.length);
  const loanShare = 0.07; // 借款/贷款占随机流水的比例
  const incomeTemplates = TEMPLATES.filter((t) => t.kind === 'income');
  const expenseTemplates = TEMPLATES.filter((t) => t.kind === 'expense');
  // 收入占比略低于支出，但单笔更大，整体让现金流为正
  const pickTemplate = () =>
    r.next() < 0.42
      ? r.weighted(incomeTemplates.map((t) => [t, t.weight] as const))
      : r.weighted(expenseTemplates.map((t) => [t, t.weight] as const));

  for (let i = 0; i < randomCount; i++) {
    const date = fmt(addDays(start, r.int(0, spanDays)));
    if (r.next() < loanShare) {
      // 借款（借出，出账）/ 贷款（借入，入账）
      const flow = r.pick([
        ['borrow', '招商银行基本户', '员工'],
        ['borrow', '招商银行基本户', '合作方'],
        ['loan', '招商银行基本户', '招商银行'],
        ['loan', '工商银行一般户', '股东']
      ] as const);
      planned.push({
        occurredOn: date, type: flow[0], amount: yuanToCents(r, 500, 30_000),
        accountId: A(flow[1]), counterpartyId: CP(flow[2])
      });
      continue;
    }
    const t = pickTemplate();
    const [, who] = t.make(r); // 模板仍返回摘要以保持随机序列不变，但摘要已不再入库
    planned.push({
      occurredOn: date, type: t.kind, amount: yuanToCents(r, t.range[0], t.range[1]),
      accountId: A(r.weighted(t.accounts)), categoryId: catId.get(`${t.kind}:${t.category}`) ?? null, counterpartyId: CP(who)
    });
  }

  // 按日期排序后入账，让 created_at 与业务日期大致同序，列表更自然
  planned.sort((a, b) => a.occurredOn.localeCompare(b.occurredOn));

  // 保护：避免个别账户（如现金）被随机支出刷成大额负数，先试算，不足则补一笔「贷款」（借入资金）
  const running = new Map(ACCOUNTS.map((a) => [a.name, a.opening] as const));
  const idToName = new Map([...accId].map(([n, id]) => [id, n] as const));
  const ensured: CreateTransactionInput[] = [];
  for (const p of planned) {
    const name = idToName.get(p.accountId!)!;
    const delta = p.type === 'income' || p.type === 'loan' ? p.amount : -p.amount;
    if (delta < 0 && (running.get(name) ?? 0) + delta < 0 && name !== '招商银行基本户') {
      const topUp = Math.ceil((-(running.get(name)! + delta) + 200_000) / 10_000) * 10_000;
      ensured.push({
        occurredOn: p.occurredOn, type: 'loan',
        amount: topUp, accountId: A(name), counterpartyId: CP('股东')
      });
      running.set(name, running.get(name)! + topUp);
    }
    ensured.push(p);
    running.set(name, (running.get(name) ?? 0) + delta);
  }

  // 3) 往来单位名称 -> id：不存在的经服务层创建（有审计日志）
  for (const name of new Set(ensured.map((p) => p.counterpartyId).filter((n): n is string => Boolean(n)))) {
    if (!cpIds.has(name)) cpIds.set(name, (await counterparties.create(actor, { name })).id);
  }
  for (const p of ensured) if (p.counterpartyId) p.counterpartyId = cpIds.get(p.counterpartyId)!;

  // 4) 入库（整批一个事务，速度快且要么全成功）
  await db.transaction(async (tx) => {
    for (const p of ensured) await txs.insertWithinTx(tx, actor, p);
  });

  // 4b) 项目管理：独立的随机数发生器，不影响上面流水的随机序列（同种子下流水与以前完全一致）
  const proj = await seedProjects(db, actor, makeRng(opt.seed + 1), { main: A('招商银行基本户'), secondary: A('工商银行一般户') }, today);

  // 5) 归档一个零余额的旧账户，演示"归档"（不影响总览）
  const old = await accounts.create(actor, { name: '原中国银行账户（已销户）', type: 'bank', bankName: '中国银行杭州分行', accountNo: '368900000099001122', openingBalance: 0, note: '2024 年销户' });
  await accounts.archive(actor, old.id, old.version);

  // 汇总
  const list = await accounts.list();
  const all = await txs.list({ limit: 1 });
  console.log(`\n演示库: ${redactUrl(dbUrl)}`);
  console.log(`种子=${opt.seed}  时间跨度=${opt.months} 个月  流水=${all.total} 笔（含项目入账 ${proj.postings} 笔）`);
  console.log(`项目管理：批次 ${proj.batches} 个、合同 ${proj.contracts} 个、项目 ${proj.projects} 个（其中未结算 ${proj.unsettled} 个）\n`);
  console.log('账户余额：');
  for (const a of list) console.log(`  ${a.name.padEnd(14, '　')} ${(a.balance / 100).toFixed(2).padStart(14)} 元`);
  const total = list.reduce((s, a) => s + a.balance, 0);
  console.log(`  ${'合计'.padEnd(14, '　')} ${(total / 100).toFixed(2).padStart(14)} 元`);
  const negative = list.filter((a) => a.balance < 0);
  if (negative.length) console.log(`\n提示：${negative.map((a) => a.name).join('、')} 余额为负，可换 --seed 重新生成`);
  console.log('\n预览：');
  console.log('  npm run dev:demo');

  await db.close();
}

// ---------------------------------------------------------------------------
// 项目管理演示数据：地市字典 → 批次 → 合同 → 项目（含入账与存档）
// ---------------------------------------------------------------------------
const REGIONS: Record<ProjectArea, string[]> = {
  甘肃电信: ['兰州', '天水', '白银', '酒泉', '张掖', '平凉', '庆阳', '定西'],
  安徽铁通: ['合肥', '芜湖', '蚌埠', '安庆', '黄山', '阜阳']
};

const PROJECT_KINDS = ['光缆线路改造', '基站配套建设', '机房动力升级', '宽带接入扩容', '传输网优化', '管道修复', '智慧园区弱电', '数据中心布线', '5G 室分覆盖', '铁塔共享改造'];

interface ProjectPlan {
  name: string;
  region: string;
  /** 合同价（分） */
  price: number;
  qxReceived: number;
  qxSubcontractFee: number;
  chenPei: number;
  qxProfit: number;
}

/** 入账进度：每个项目走到哪一步（甘肃电信三步，安徽铁通只有第一步） */
type Progress = 'none' | 'received' | 'paidDown' | 'all';

/**
 * 生成一个项目的金额（整数分）：企信实收 = 合同价的 85% ~ 100%，下家 / 陈沛为合同价的一部分，
 * 利润 = 实收 − 下家 − 陈沛。全部在「元」上取整后再 ×100，避免浮点分。
 */
function planProject(r: ReturnType<typeof makeRng>, area: ProjectArea, used: Set<string>): ProjectPlan {
  const region = r.pick(REGIONS[area]);
  let name = '';
  do {
    name = `${area === '甘肃电信' ? '甘肃' : '安徽'}${region}${r.pick(PROJECT_KINDS)}${r.int(1, 9)}期`;
  } while (used.has(name));
  used.add(name);
  const priceYuan = r.int(20, 300) * 1_000; // 2 万 ~ 30 万，整千元
  const receivedYuan = Math.round((priceYuan * r.int(85, 100)) / 100 / 100) * 100;
  const subYuan = area === '甘肃电信' ? Math.round((priceYuan * r.int(35, 55)) / 100 / 100) * 100 : 0;
  const chenYuan = area === '甘肃电信' ? Math.round((priceYuan * r.int(3, 8)) / 100 / 100) * 100 : 0;
  return {
    name,
    region,
    price: priceYuan * 100,
    qxReceived: receivedYuan * 100,
    qxSubcontractFee: subYuan * 100,
    chenPei: chenYuan * 100,
    qxProfit: (receivedYuan - subYuan - chenYuan) * 100
  };
}

async function seedProjects(
  db: Awaited<ReturnType<typeof openDatabase>>,
  actor: Actor,
  r: ReturnType<typeof makeRng>,
  accountIds: { main: string; secondary: string },
  today: Date
): Promise<{ batches: number; contracts: number; projects: number; unsettled: number; postings: number }> {
  const regions = new RegionService(db);
  const batches = new BatchService(db);
  const contracts = new ContractService(db);
  const projects = new ProjectService(db);
  const counterparties = new CounterpartyService(db);

  // 地市字典
  for (const area of Object.keys(REGIONS) as ProjectArea[]) {
    for (const name of REGIONS[area]) await regions.create(actor, { area, name });
  }

  // 支付下家的往来单位：除内置的博越 / 锐辰 / 王荣霞外，再补两个下家
  const subs = ['博越', '锐辰', '王荣霞'];
  const known = new Map((await counterparties.list()).map((c) => [c.name, c.id] as const));
  for (const name of ['华信通信工程', '安泰线路工程']) {
    if (!known.has(name)) known.set(name, (await counterparties.create(actor, { name })).id);
    subs.push(name);
  }
  const subId = (name: string) => known.get(name)!;

  const used = new Set<string>();
  let postings = 0;
  const stat = { batches: 0, contracts: 0, projects: 0, unsettled: 0 };
  const daysAgo = (n: number) => fmt(addDays(today, -n));

  /**
   * 建一个批次：每个合同 1~3 个项目；progress 决定每个合同下项目走到哪一步入账。
   * 入账通过 ProjectService.update 的「否 → 是」切换完成（生成流水 + 关联 + 审计），与真实操作一致。
   */
  async function buildBatch(
    area: ProjectArea,
    batchNo: number,
    note: string,
    contractNos: string[],
    progressOf: (contractIdx: number) => Progress,
    postedDaysAgo: number
  ): Promise<string> {
    const batch = await batches.create(actor, { area, batchNo, note });
    stat.batches += 1;
    for (let ci = 0; ci < contractNos.length; ci++) {
      const plans = Array.from({ length: r.int(1, 3) }, () => planProject(r, area, used));
      // 先建未结算项目，再归入合同
      const created = [];
      for (const p of plans) {
        created.push(
          await projects.create(actor, {
            area, region: p.region, name: p.name, contractPrice: p.price,
            qxReceived: p.qxReceived, qxSubcontractFee: p.qxSubcontractFee, chenPei: p.chenPei, qxProfit: p.qxProfit
          })
        );
      }
      await contracts.create(actor, {
        batchId: batch.id,
        contractNo: contractNos[ci]!,
        note: ci === 0 ? '框架合同' : '',
        projects: created.map((p) => ({ projectId: p.id, contractPrice: p.contractPrice }))
      });
      stat.contracts += 1;
      stat.projects += created.length;

      const progress = progressOf(ci);
      if (progress === 'none') continue;
      for (const c of created) {
        const cur = await projects.get(c.id);
        const wantDown = area === '甘肃电信' && (progress === 'paidDown' || progress === 'all');
        const wantChen = area === '甘肃电信' && progress === 'all';
        const date = daysAgo(postedDaysAgo + r.int(0, 20));
        const postingsInput: NonNullable<Parameters<ProjectService['update']>[2]['postings']> = {
          qx_received: { accountId: accountIds.main, date }
        };
        if (wantDown) postingsInput.paid_subcontractor = { accountId: accountIds.main, date, counterpartyId: subId(r.pick(subs)) };
        if (wantChen) postingsInput.paid_chen_pei = { accountId: accountIds.secondary, date };
        await projects.update(actor, c.id, {
          version: cur.version,
          region: cur.region,
          name: cur.name,
          contractPrice: cur.contractPrice,
          qxReceived: cur.qxReceived,
          qxSubcontractFee: cur.qxSubcontractFee,
          chenPei: cur.chenPei,
          qxProfit: cur.qxProfit,
          shPaid: true,
          paidSubcontractor: wantDown,
          paidChenPei: wantChen,
          postings: postingsInput
        });
        postings += 1 + Number(wantDown) + Number(wantChen);
      }
    }
    return batch.id;
  }

  // 甘肃电信：第 1 批全部走完并存档；第 2 批部分入账；第 3 批只归入合同（未入账）；第 4 批为空批次
  const sealed1 = await buildBatch('甘肃电信', 1, '2025 年首批结算，已全部收付完毕', ['GS-2025-001', 'GS-2025-002', 'GS-2025-003'], () => 'all', 150);
  await buildBatch('甘肃电信', 2, '', ['GS-2025-004', 'GS-2025-005', 'GS-2025-006', 'GS-2025-007'], (i) => (['all', 'paidDown', 'received', 'none'] as const)[i]!, 80);
  await buildBatch('甘肃电信', 3, '进行中，待企信收款', ['GS-2026-001', 'GS-2026-002'], (i) => (i === 0 ? 'received' : 'none'), 30);
  await batches.create(actor, { area: '甘肃电信', batchNo: 4, note: '预留批次' });
  stat.batches += 1;

  // 安徽铁通：按年份分批，只有「企信收到钱」一步；2023 年全部走完并存档
  const sealed2 = await buildBatch('安徽铁通', 2023, '2023 年度结算', ['AH-2023-001', 'AH-2023-002'], () => 'received', 200);
  await buildBatch('安徽铁通', 2024, '', ['AH-2024-001', 'AH-2024-002', 'AH-2024-003'], (i) => (i === 0 ? 'received' : 'none'), 60);
  await buildBatch('安徽铁通', 2025, '', ['AH-2025-001'], () => 'none', 20);

  // 存档两个已走完流程的批次（演示「存档」页）
  for (const id of [sealed1, sealed2]) {
    const b = await batches.get(id);
    await batches.seal(actor, [{ id, version: b.version }]);
  }

  // 未结算项目（未归入合同）：两个区域各若干个，演示「未结算项目」页与加入合同
  for (const [area, n] of [['甘肃电信', 6], ['安徽铁通', 4]] as const) {
    for (let i = 0; i < n; i++) {
      const p = planProject(r, area, used);
      await projects.create(actor, {
        area, region: p.region, name: p.name, contractPrice: p.price,
        qxReceived: p.qxReceived, qxSubcontractFee: p.qxSubcontractFee, chenPei: p.chenPei, qxProfit: p.qxProfit,
        note: i % 3 === 0 ? '待签合同' : undefined
      });
      stat.projects += 1;
      stat.unsettled += 1;
    }
  }

  return { ...stat, postings };
}

/** 目标库（不是表）不存在时创建它：连到同一实例的 postgres 维护库去 CREATE DATABASE */
async function ensureDatabaseExists(url: string): Promise<void> {
  const u = new URL(url);
  const dbName = u.pathname.replace(/^\//, '');
  u.pathname = '/postgres';
  const client = new pg.Client({ connectionString: u.toString() });
  await client.connect();
  try {
    const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    // 库名已通过上面的 demo/test 名称校验，且 CREATE DATABASE 不支持参数化，这里只允许安全字符
    if (exists.rowCount === 0) {
      if (!/^[A-Za-z0-9_]+$/.test(dbName)) throw new Error(`数据库名「${dbName}」含有不允许的字符`);
      await client.query(`CREATE DATABASE ${dbName}`);
    }
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(`\n生成失败: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
