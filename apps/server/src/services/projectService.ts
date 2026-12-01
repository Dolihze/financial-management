import ExcelJS from 'exceljs';
import {
  DEFAULT_PROJECT_AREA,
  PROJECT_AREAS,
  PROJECT_IMPORT_HEADERS,
  PROJECT_IMPORT_LEGACY_HEADERS,
  PROJECT_IMPORT_REQUIRED_HEADERS,
  toCents,
  type ImportRowError,
  type Project,
  type ProjectArea,
  type ProjectImportPreview,
  type ProjectImportResult,
  type CreateProjectInput,
  type ProjectPostingKind,
  type UpdateProjectInput
} from '@fm/shared';
import type { Actor } from '../auth/actor';
import { isUniqueViolation, type Db, type Queryable, type Tx } from '../db/database';
import { raceWindow } from '../testing/hooks';
import { AppError, assertUpdated, assertVersion, newId, nowIso } from '../utils';
import { writeAudit } from './audit';
import type { BlobStore } from './blobStore';
import { MAX_BATCH_NO, UNBATCHED_NO } from './batchService';
import { batchTitleOf, MAX_BATCH_YEAR, MIN_BATCH_YEAR } from '@fm/shared';
import { PROJECT_INCOME_CATEGORY_NAME } from './categoryService';
import { assertContractWritable, assertProjectWritable } from './sealGuard';
import { TransactionService } from './transactionService';

/**
 * 三个「是/否」字段 与 记账流水 的对应关系：
 * - 企信收到钱   -> 收入，金额取「企信实收」（入账类型沿用 qx_received，历史流水不受影响）；只有已归入合同的项目才能设为是
 * - 支付下家       -> 支出，金额取「企信支付下家」
 * - 支付陈沛       -> 支出，金额取「陈沛」
 * 入账流水统一带内置分类（category），备注为「批次合同动作」（见 postingNote）；往来单位：
 * - 企信收到钱 -> 固定为内置往来单位「上海院」；支付陈沛 -> 固定为内置往来单位「陈沛」（均不需要用户选择）；
 * - 支付下家 -> 由用户在入账时选择（必填，postingCounterpartyId）。
 * 是否结算（已结算 / 未结算项目）不再由字段表示，而由项目的合同（contract_id）是否有值判断。
 */
const POSTING_RULES: Record<
  ProjectPostingKind,
  {
    label: string;
    txType: 'income' | 'expense';
    flag: 'shPaid' | 'paidSubcontractor' | 'paidChenPei';
    amount: 'qxReceived' | 'qxSubcontractFee' | 'chenPei';
    /** 入账流水使用的内置分类名称（与 category.kind = txType 对应） */
    category: string;
    /** 入账流水固定使用的内置往来单位名称；null 表示由用户在入账时选择（支付下家） */
    counterparty: string | null;
  }
> = {
  qx_received: { label: '企信收到钱', txType: 'income', flag: 'shPaid', amount: 'qxReceived', category: PROJECT_INCOME_CATEGORY_NAME, counterparty: '上海院' },
  paid_subcontractor: { label: '支付下家', txType: 'expense', flag: 'paidSubcontractor', amount: 'qxSubcontractFee', category: '企信支付下家分包费', counterparty: null },
  paid_chen_pei: { label: '支付陈沛', txType: 'expense', flag: 'paidChenPei', amount: 'chenPei', category: '企信支付陈沛', counterparty: '陈沛' }
};
const POSTING_KINDS = Object.keys(POSTING_RULES) as ProjectPostingKind[];

interface ProjectRow {
  id: string;
  contract_id: string | null;
  contract_no: string;
  batch_no: number | null;
  area: ProjectArea;
  region: string;
  name: string;
  contract_price: number;
  qx_received: number;
  qx_subcontract_fee: number;
  chen_pei: number;
  qx_profit: number;
  sh_paid: number;
  paid_subcontractor: number;
  paid_chen_pei: number;
  note: string;
  created_at: string;
  updated_at: string;
  version: number;
}

const toProject = (r: ProjectRow, postedKinds: ProjectPostingKind[] = []): Project => ({
  id: r.id,
  contractId: r.contract_id,
  contractNo: r.contract_no,
  batchNo: r.batch_no,
  area: r.area,
  region: r.region,
  name: r.name,
  contractPrice: r.contract_price,
  qxReceived: r.qx_received,
  qxSubcontractFee: r.qx_subcontract_fee,
  chenPei: r.chen_pei,
  qxProfit: r.qx_profit,
  shPaid: r.sh_paid === 1,
  paidSubcontractor: r.paid_subcontractor === 1,
  paidChenPei: r.paid_chen_pei === 1,
  note: r.note,
  postedKinds,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  version: r.version
});

/**
 * 一行已校验的导入数据。
 * 除 name / contractPrice（必填列）外，其余字段为 null 表示「Excel 里没有这一列」：
 * 新增项目时取默认值，更新已有项目时保留库里的原值（不覆盖）。
 * 注意区分「没有这一列」(null) 和「有这一列但单元格为空」(空字符串 / 0 / false)，后者是明确的「置空」。
 */
export interface ParsedProjectRow {
  row: number;
  name: string;
  contractPrice: number;
  contractNo: string | null;
  /**
   * Excel「批次」列：undefined = 没有这一列；null = 有这一列但单元格为空。
   * 甘肃电信 = 批次号；安徽铁通 = 年份（解析时已按该行的区域校验过）。
   * 只用于「新建合同」时决定合同归属的批次；已存在合同的批次不会被改动。
   */
  batchNo: number | null | undefined;
  /** 该行用来决定批次区域的区域：Excel「区域」列 > 已有项目当前区域 > 默认甘肃电信 */
  batchArea: ProjectArea;
  /** Excel「区域」列：null = 没有这一列；单元格为空（有这一列）按默认「甘肃电信」处理，已在解析时转换 */
  area: ProjectArea | null;
  region: string | null;
  qxReceived: number | null;
  qxSubcontractFee: number | null;
  chenPei: number | null;
  qxProfit: number | null;
  shPaid: boolean | null;
  paidSubcontractor: boolean | null;
  paidChenPei: boolean | null;
  note: string | null;
}

interface ParseOutcome {
  rows: ParsedProjectRow[];
  errors: ImportRowError[];
  total: number;
}

/** Excel 读取阶段的一行（不碰库）：批次单元格只拆分格式，尚未按区域校验 */
type SheetRow = Omit<ParsedProjectRow, 'batchNo' | 'batchArea'> & {
  /** undefined = 没有「批次」列；null = 有这一列但单元格为空；否则是拆分后的（尚未按区域校验的）批次写法 */
  batchCell: { n: number; kind: 'batch' | 'year' | 'plain'; raw: string } | null | undefined;
};

interface SheetOutcome {
  rows: SheetRow[];
  errors: ImportRowError[];
  total: number;
}

function cellText(v: ExcelJS.CellValue): string {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('richText' in v) return v.richText.map((t) => t.text).join('').trim();
    if ('text' in v) return String(v.text).trim();
    if ('result' in v) return String(v.result ?? '').trim();
    if ('error' in v) return '';
  }
  return String(v).trim();
}

/** 金额单元格：空视为 0；公式单元格取计算结果；其余必须是合法金额。返回整数分。 */
function parseMoney(v: ExcelJS.CellValue, label: string): number {
  if (v != null && typeof v === 'object' && !(v instanceof Date) && 'result' in v) v = v.result as ExcelJS.CellValue;
  if (v == null || (typeof v === 'string' && v.trim() === '')) return 0;
  if (typeof v === 'number') return toCents(v);
  try {
    return toCents(cellText(v));
  } catch {
    throw new Error(`${label}不是有效金额: ${cellText(v)}`);
  }
}

/**
 * 批次列：甘肃电信写作「第15批」，导入后只保留数字 15（批次号）；安徽铁通写作「2009年」，导入后只保留年份 2009。
 * 也接受纯数字（含数字单元格、首尾/中间空白）；空值返回 null；其他写法报错，不做猜测。
 * 这里只负责把文本拆成数字；数字合不合法（批次号范围 / 年份范围）取决于该行的区域，由 validateBatchNo 校验。
 * 写法与区域不符（安徽铁通写「第N批」、甘肃电信写「N年」）也由 validateBatchNo 报错。
 */
function parseBatchCell(v: ExcelJS.CellValue): { n: number; kind: 'batch' | 'year' | 'plain'; raw: string } | null {
  const raw = typeof v === 'number' ? String(v) : cellText(v);
  const text = raw.replace(/\s+/g, '');
  if (text === '') return null;
  const m = /^(?:第(\d+)批|(\d+)年|(\d+))$/.exec(text);
  if (!m) throw new Error(`批次格式无法识别: ${raw}（甘肃电信应为「第15批」或数字 15，安徽铁通应为「2009年」或数字 2009）`);
  const n = Number(m[1] ?? m[2] ?? m[3]);
  if (!Number.isSafeInteger(n)) throw new Error(`批次号超出范围: ${raw}`);
  return { n, kind: m[1] !== undefined ? 'batch' : m[2] !== undefined ? 'year' : 'plain', raw };
}

/** 按区域校验批次列：甘肃电信 = 批次号 1 ~ MAX_BATCH_NO；安徽铁通 = 年份 MIN ~ MAX_BATCH_YEAR。返回批次号（安徽铁通为年份） */
function validateBatchNo(area: ProjectArea, p: { n: number; kind: 'batch' | 'year' | 'plain'; raw: string }): number {
  if (area === '安徽铁通') {
    if (p.kind === 'batch') throw new Error(`安徽铁通的批次是年份（如「2009年」），不能写成「${p.raw}」`);
    if (p.n < MIN_BATCH_YEAR || p.n > MAX_BATCH_YEAR) throw new Error(`年份必须是 ${MIN_BATCH_YEAR} ~ ${MAX_BATCH_YEAR}: ${p.raw}`);
    return p.n;
  }
  if (p.kind === 'year') throw new Error(`甘肃电信的批次是批次号（如「第15批」），不能写成「${p.raw}」`);
  if (p.n > MAX_BATCH_NO) throw new Error(`批次号超出范围: ${p.raw}`);
  if (p.n < 1) throw new Error(`批次号必须从 1 开始: ${p.raw}`); // 0 号保留给「未分批」兜底批次
  return p.n;
}

/** 「是否」字段：只有明确写「是」才为真，其他任何内容（含空）一律按「否」 */
const parseYesNo = (v: ExcelJS.CellValue): boolean => cellText(v) === '是';

export class ProjectService {
  private readonly txService: TransactionService;

  constructor(
    private readonly db: Db,
    store?: BlobStore
  ) {
    this.txService = new TransactionService(db, store);
  }

  /** 入账流水的内置分类 id；分类不存在（极端情况，如被手工改库）返回 null，入账仍可进行但不带分类 */
  private async postingCategoryId(db: Queryable, kind: ProjectPostingKind): Promise<string | null> {
    const rule = POSTING_RULES[kind];
    const row = await db.get<{ id: string }>('SELECT id FROM category WHERE kind = ? AND name = ? AND archived = 0', rule.txType, rule.category);
    return row?.id ?? null;
  }

  /**
   * 入账流水的往来单位 id：固定单位的字段（企信收到钱 / 支付陈沛）按名称取内置往来单位；
   * 支付下家取用户选择的 postingCounterpartyId。内置单位不可删改，正常情况下一定存在；
   * 极端情况（如被手工改库）找不到则不带往来单位，入账仍可进行。
   */
  private async postingCounterpartyId(db: Queryable, kind: ProjectPostingKind, chosen: string | undefined): Promise<string | undefined> {
    const fixed = POSTING_RULES[kind].counterparty;
    if (fixed === null) return chosen;
    const row = await db.get<{ id: string }>('SELECT id FROM counterparty WHERE name = ? AND archived = 0', fixed);
    return row?.id;
  }

  /**
   * 入账流水的备注：「批次合同动作」，直接拼接、不加空格（如 `第15批HT-1支付下家甲`）。
   * - 批次：`batchTitleOf`（甘肃电信「第 N 批」/ 未分批，安徽铁通「2025 年」）；
   * - 合同：合同编号；
   * - 动作：企信收到钱 -> 「企信收到钱」；支付下家 -> 「支付 + 所选往来单位名称」；支付陈沛 -> 「支付陈沛」。
   */
  private async postingNote(
    db: Queryable,
    kind: ProjectPostingKind,
    p: { area: ProjectArea; batch_no: number | null; contract_no: string },
    counterpartyId: string | undefined
  ): Promise<string> {
    let action = POSTING_RULES[kind].label;
    if (kind === 'paid_subcontractor') {
      const cp = counterpartyId ? await db.get<{ name: string }>('SELECT name FROM counterparty WHERE id = ?', counterpartyId) : undefined;
      action = `支付${cp?.name ?? '下家'}`;
    }
    // 备注列空间紧张：三段直接拼接，不留空格（批次标题自带的空格也去掉，如「第15批」「2025年」）
    const batch = batchTitleOf(p.area, p.batch_no ?? UNBATCHED_NO).replace(/\s+/g, '');
    return `${batch}${p.contract_no}${action}`;
  }

  /** 各项目当前「有效入账」的字段（有对应流水；流水被删除时入账关联一并删除） */
  private async postedKindsOf(ids: string[], db: Queryable = this.db): Promise<Map<string, ProjectPostingKind[]>> {
    const map = new Map<string, ProjectPostingKind[]>();
    if (ids.length === 0) return map;
    const rows = await db.all<{ projectId: string; kind: ProjectPostingKind }>(
      `SELECT p.project_id AS "projectId", p.kind AS kind FROM project_posting p
       WHERE p.active = 1 AND p.project_id = ANY(?)`,
      ids
    );
    for (const r of rows) map.set(r.projectId, [...(map.get(r.projectId) ?? []), r.kind]);
    return map;
  }

  /**
   * 项目列表（项目只有一张表，是否结算由项目的「合同」字段 contract_id 是否有值区分）：
   * - 传 contractId 时只返回该合同下的项目（合同必须存在）；
   * - 传 settled 时按合同筛选：true = 已结算项目表（已归入合同），false = 未结算项目表（未归入合同）。
   */
  async list(contractId?: string, settled?: boolean, area?: ProjectArea): Promise<Project[]> {
    if (contractId !== undefined) {
      const hit = await this.db.get('SELECT 1 AS x FROM contract WHERE id = ? AND archived = 0', contractId);
      if (!hit) throw new AppError('合同不存在', 404, 'NOT_FOUND');
    }
    const where = ['archived = 0'];
    const args: unknown[] = [];
    if (contractId !== undefined) {
      where.push('contract_id = ?');
      args.push(contractId);
    }
    if (settled !== undefined) where.push(settled ? 'contract_id IS NOT NULL' : 'contract_id IS NULL');
    if (area !== undefined) {
      where.push('area = ?');
      args.push(area);
    }
    const rows = await this.db.all<ProjectRow>(`SELECT * FROM project WHERE ${where.join(' AND ')} ORDER BY created_at DESC, seq DESC`, ...args);
    const posted = await this.postedKindsOf(rows.map((r) => r.id));
    return rows.map((r) => toProject(r, posted.get(r.id) ?? []));
  }

  /**
   * 新建项目（未结算项目表的「新建项目」）：不归属合同（即未结算）、企信收到钱/支付下家/支付陈沛 = 否，不入账。
   * 项目名称在未归档项目中唯一（Excel 导入以名称匹配）。
   */
  async create(actor: Actor, input: CreateProjectInput): Promise<Project> {
    const name = input.name.trim();
    if (!name) throw new AppError('项目名称不能为空', 400, 'VALIDATION');
    const clash = await this.db.get('SELECT 1 AS x FROM project WHERE name = ? AND archived = 0', name);
    if (clash) throw new AppError(`项目名称「${name}」已存在，请换一个名称`, 409, 'DUPLICATE_NAME');
    const id = newId();
    const now = nowIso();
    await this.db.transaction(async (tx) => {
      try {
        await tx.transaction((sp) =>
          sp.run(
            `INSERT INTO project (id,contract_id,contract_no,batch_no,area,region,name,contract_price,qx_received,qx_subcontract_fee,chen_pei,qx_profit,
                                  sh_paid,paid_subcontractor,paid_chen_pei,note,archived,created_at,updated_at,device_id)
             VALUES (?,NULL,'',NULL,?,?,?,?,?,?,?,?,0,0,0,?,0,?,?,?)`,
            id, input.area ?? DEFAULT_PROJECT_AREA, input.region.trim(), name,
            input.contractPrice, input.qxReceived, input.qxSubcontractFee, input.chenPei, input.qxProfit,
            (input.note ?? '').trim(), now, now, actor.id
          )
        );
      } catch (e) {
        // 并发创建同名项目：由部分唯一索引兜底
        if (isUniqueViolation(e)) throw new AppError(`项目名称「${name}」已存在，请换一个名称`, 409, 'DUPLICATE_NAME');
        throw e;
      }
      await writeAudit(tx, actor, 'project', id, 'create', {
        name, area: input.area ?? DEFAULT_PROJECT_AREA, region: input.region.trim(), contractPrice: input.contractPrice
      });
    });
    return this.get(id);
  }

  /** 已有的地市（未归档项目里出现过的非空地市，去重，按名称排序），供下拉选择 */
  async regions(): Promise<string[]> {
    const rows = await this.db.all<{ region: string }>(`SELECT region FROM (SELECT DISTINCT region FROM project WHERE archived = 0 AND region <> '') r ORDER BY region COLLATE "C"`);
    return rows.map((r) => r.region);
  }

  async get(id: string, db: Queryable = this.db): Promise<Project> {
    const row = await db.get<ProjectRow>('SELECT * FROM project WHERE id = ? AND archived = 0', id);
    if (!row) throw new AppError('项目不存在', 404, 'NOT_FOUND');
    return toProject(row, (await this.postedKindsOf([id], db)).get(id) ?? []);
  }

  /**
   * 批量重算（项目进度页勾选若干项目 →「批量计算」）：按调用方给出的四个金额（整数分，由前端按合同价与公式算出）
   * 覆盖每个项目的 企信实收 / 企信支付下家 / 陈沛 / 企信利润；合同价与是/否标记不变。
   * - 未入账字段：只改项目上的金额；
   * - 已入账字段：同一事务内调整对应流水的金额，并在该流水备注追加修改记录（备注里标明「批量计算」）；
   * - 全部项目在同一个事务内处理，任何一个失败（项目不存在、批次已存档、金额非法）整批回滚；
   * - 已入账字段的新金额必须大于 0（流水金额不能为 0）。
   * 返回每个项目更新后的状态与被调整的流水数。
   */
  async batchRecalc(
    actor: Actor,
    items: Array<{ id: string; version: number; qxReceived: number; qxSubcontractFee: number; chenPei: number; qxProfit: number }>
  ): Promise<{ projects: Project[]; adjustedTransactions: number }> {
    if (items.length === 0) throw new AppError('请至少选择一个项目', 400, 'VALIDATION');
    const ids = items.map((i) => i.id);
    if (new Set(ids).size !== ids.length) throw new AppError('项目重复', 400, 'VALIDATION');

    const adjusted = await this.db.transaction(async (tx) => {
      // 先按 id 顺序锁住全部项目行（固定顺序避免死锁），再读取当前状态：校验与写入基于同一份、不会被并发修改的数据
      await tx.all('SELECT id FROM project WHERE id = ANY(?) ORDER BY id FOR UPDATE', [...ids].sort());

      // 项目存在、所在批次未存档、已入账字段的新金额 > 0
      const currents = new Map<string, Project>();
      for (const it of items) {
        const cur = await this.get(it.id, tx);
        await assertProjectWritable(tx, it.id);
        assertVersion(cur.version, it.version, `项目「${cur.name}」`);
        for (const kind of cur.postedKinds) {
          const rule = POSTING_RULES[kind];
          if (it[rule.amount] <= 0) {
            throw new AppError(`项目「${cur.name}」的「${rule.label}」已入账，计算后的金额为 0，无法调整流水。请先在项目里回退该入账`, 400, 'VALIDATION');
          }
        }
        currents.set(it.id, cur);
      }

      let count = 0;
      const now = nowIso();
      for (const it of items) {
        const cur = currents.get(it.id)!;
        const { changes } = await tx.run(
          'UPDATE project SET qx_received=?, qx_subcontract_fee=?, chen_pei=?, qx_profit=?, updated_at=?, version=version+1, device_id=? WHERE id=? AND version=?',
          it.qxReceived, it.qxSubcontractFee, it.chenPei, it.qxProfit, now, actor.id, it.id, it.version
        );
        assertUpdated(changes, `项目「${cur.name}」`);
        const postings: Array<{ kind: ProjectPostingKind; action: 'adjust'; txId: string; amount: number; previousAmount: number }> = [];
        for (const kind of cur.postedKinds) {
          const rule = POSTING_RULES[kind];
          if (it[rule.amount] === cur[rule.amount]) continue;
          const link = (await tx.get<{ txId: string }>(
            'SELECT tx_id AS "txId" FROM project_posting WHERE project_id = ? AND kind = ? AND active = 1',
            it.id, kind
          ))!;
          if (await this.txService.adjustAmountWithinTx(tx, actor, link.txId, it[rule.amount], `${cur.name} · ${rule.label}，批量计算`)) count += 1;
          postings.push({ kind, action: 'adjust', txId: link.txId, amount: it[rule.amount], previousAmount: cur[rule.amount] });
        }
        await writeAudit(tx, actor, 'project', it.id, 'batch_recalc', {
          before: {
            qxReceived: cur.qxReceived, qxSubcontractFee: cur.qxSubcontractFee, chenPei: cur.chenPei, qxProfit: cur.qxProfit
          },
          after: { qxReceived: it.qxReceived, qxSubcontractFee: it.qxSubcontractFee, chenPei: it.chenPei, qxProfit: it.qxProfit },
          postings
        });
      }
      return count;
    });
    return { projects: await Promise.all(ids.map((id) => this.get(id))), adjustedTransactions: adjusted };
  }

  /**
   * 修改项目（详情页整体保存），并在同一个数据库事务内完成入账/回退：
   * - 字段从「否」切到「是」：按规则生成一笔流水（需 postingAccountId），记录关联；
   * - 字段从「是」切到「否」：删除之前生成的那笔流水（物理删除，写审计），解除关联；
   * - 字段保持「是」且已入账、金额有修改：调整对应流水的金额，并在流水备注追加修改记录（金额须大于 0）；
   * 任何一步失败整体回滚，项目与流水不会出现只改了一半。
   * 项目名称是 Excel 导入的匹配键，不能与其他未归档项目重名。
   */
  async update(actor: Actor, id: string, input: UpdateProjectInput): Promise<Project> {
    // 整个「读取 → 校验 → 写入」都在同一个事务里，并先锁住这个项目行：
    // 同一个项目的并发修改（含入账 / 回退）按顺序执行，不会基于过期状态重复入账或互相覆盖。
    const revertedFiles = await this.db.transaction(async (tx) => {
      const locked = await tx.get('SELECT id FROM project WHERE id = ? AND archived = 0 FOR UPDATE', id);
      if (!locked) throw new AppError('项目不存在', 404, 'NOT_FOUND');
      await raceWindow(); // 测试用：拿到项目行锁（或没拿到锁时）之后、读取状态之前，放大并发窗口
      return this.updateWithinTx(tx, actor, id, input);
    });
    await this.txService.deleteFiles(revertedFiles); // 事务提交后清理被删流水的附件文件
    return this.get(id);
  }

  /** update 的事务内部分：返回被回退（删除）的入账流水的附件文件名，供调用方在提交后清理磁盘文件 */
  private async updateWithinTx(tx: Tx, actor: Actor, id: string, input: UpdateProjectInput): Promise<string[]> {
    const current = await this.get(id, tx);
    // 先查存档只读、再比对 version：改存档批次里的数据，「已存档」比「版本过期」更有用（存档本身会让版本无关紧要）
    await assertProjectWritable(tx, id); // 项目所在批次已存档则只读
    assertVersion(current.version, input.version, '项目');
    const name = input.name.trim();
    if (!name) throw new AppError('项目名称不能为空', 400, 'VALIDATION');
    const clash = await tx.get('SELECT 1 AS x FROM project WHERE name = ? AND archived = 0 AND id <> ?', name, id);
    if (clash) throw new AppError(`项目名称「${name}」已存在，请换一个名称`, 409, 'DUPLICATE_NAME');

    // 区域严格一致：项目的区域必须与所在合同的批次区域相同。已归入合同的项目不能把区域改成与批次不同的值
    const newArea = input.area ?? current.area;
    if (current.contractId && newArea !== current.area) {
      const own = await tx.get<{ area: ProjectArea }>('SELECT b.area FROM contract c JOIN batch b ON b.id = c.batch_id WHERE c.id = ?', current.contractId);
      if (own && own.area !== newArea) {
        throw new AppError(
          `项目所在合同属于${own.area}的批次，不能把区域改成${newArea}。请先把项目移出合同或换到${newArea}的合同`,
          409,
          'AREA_MISMATCH'
        );
      }
    }

    // 换合同：只能换到已有的未归档合同；批次号随新合同派生。不支持通过此接口把未归合同的项目归入合同、或移出合同。
    let moveTo: { id: string; contractNo: string; batchNo: number | null } | null = null;
    if (input.contractId !== undefined && input.contractId !== current.contractId) {
      if (!current.contractId) {
        throw new AppError('项目尚未归入合同，请在合同管理中把它加入合同', 409, 'PROJECT_NOT_IN_CONTRACT');
      }
      const c = await tx.get<{ id: string; contractNo: string; batchNo: number; area: ProjectArea; batchId: string }>(
        `SELECT c.id, c.contract_no AS "contractNo", b.batch_no AS "batchNo", b.area AS area, b.id AS "batchId"
         FROM contract c JOIN batch b ON b.id = c.batch_id WHERE c.id = ? AND c.archived = 0`,
        input.contractId
      );
      if (!c) throw new AppError('所选合同不存在', 404, 'NOT_FOUND');
      // 锁住目标批次后再检查存档状态，避免与并发存档交错
      await tx.get('SELECT id FROM batch WHERE id = ? FOR UPDATE', c.batchId);
      await assertContractWritable(tx, c.id); // 也不能换到存档批次下的合同
      if (c.area !== newArea) {
        throw new AppError(`项目属于${newArea}，不能换到${c.area}的合同下`, 409, 'AREA_MISMATCH');
      }
      moveTo = { id: c.id, contractNo: c.contractNo, batchNo: c.batchNo === UNBATCHED_NO ? null : c.batchNo };
    }

    // 先算出需要入账/回退的字段并做业务校验（还没写库）
    const toPost: ProjectPostingKind[] = [];
    const toRevert: ProjectPostingKind[] = [];
    const toAdjust: ProjectPostingKind[] = [];
    for (const kind of POSTING_KINDS) {
      const rule = POSTING_RULES[kind];
      const wasYes = current[rule.flag];
      // 该字段在入参里省略时，视为保持当前值：既不入账也不回退（如未结算项目页的编辑不涉及「企信收到钱」）
      const isYes = input[rule.flag] ?? wasYes;
      const posted = current.postedKinds.includes(kind);
      // 企信收到钱只对已结算（已归入合同）的项目有意义：未归入合同的项目不能切换为是
      if (kind === 'qx_received' && !wasYes && isYes && !current.contractId) {
        throw new AppError('项目尚未归入合同（未结算），不能将「企信收到钱」设为是', 409, 'PROJECT_NOT_IN_CONTRACT');
      }
      if (!wasYes && isYes) toPost.push(kind);
      else if (wasYes && !isYes && posted) toRevert.push(kind);
      else if (wasYes && isYes && posted && input[rule.amount] !== current[rule.amount]) {
        // 已入账字段允许修改金额：同一事务内调整对应流水的金额，并在流水备注里留下修改记录
        if (input[rule.amount] <= 0) {
          throw new AppError(
            `「${rule.label}」已入账，金额必须大于 0。如需清零请先切换为「否」回退入账`,
            400,
            'VALIDATION'
          );
        }
        toAdjust.push(kind);
      }
      // wasYes && !isYes && !posted：历史标记（Excel 导入的「是」，没有流水），只改标记，不报错
    }
    for (const kind of toPost) {
      const rule = POSTING_RULES[kind];
      if (input[rule.amount] <= 0) throw new AppError(`「${rule.label}」切换为「是」需要入账，但对应金额必须大于 0`, 400, 'VALIDATION');
    }
    // 每个入账字段各自的账户 / 日期 / 往来单位：postings[kind] 优先，缺省回退到顶层的 postingAccountId / postingDate / postingCounterpartyId
    // （前端每次切换「是」都单独选择，互不覆盖；旧调用方只传顶层，则所有字段共用）。未指定日期用服务器本地日期
    // （不能用 toISOString，UTC 与本地时区会差一天）。
    const localToday = (() => {
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    })();
    const choiceOf = (kind: ProjectPostingKind) => {
      const c = input.postings?.[kind];
      return {
        accountId: c?.accountId ?? input.postingAccountId,
        date: c?.date ?? input.postingDate ?? localToday,
        counterpartyId: c?.counterpartyId ?? input.postingCounterpartyId
      };
    };
    for (const kind of toPost) {
      if (!choiceOf(kind).accountId) {
        throw new AppError('切换为「是」会入账，请选择入账账户', 400, 'POSTING_ACCOUNT_REQUIRED');
      }
    }
    // 支付下家入账必须指明收款的往来单位（下家）；企信收到钱 / 支付陈沛固定使用内置往来单位，传了往来单位也忽略
    if (toPost.includes('paid_subcontractor')) {
      const counterpartyId = choiceOf('paid_subcontractor').counterpartyId;
      if (!counterpartyId) {
        throw new AppError('「支付下家」切换为「是」会入账，请选择往来单位', 400, 'POSTING_COUNTERPARTY_REQUIRED');
      }
      const cp = await tx.get('SELECT 1 AS x FROM counterparty WHERE id = ? AND archived = 0', counterpartyId);
      if (!cp) throw new AppError('所选往来单位不存在', 404, 'NOT_FOUND');
    }

    const revertedFiles: string[] = [];
    try {
      const { changes } = await tx.transaction((sp) =>
        sp.run(
          `UPDATE project SET area=?, region=?, name=?, contract_price=?, qx_received=?, qx_subcontract_fee=?,
                  chen_pei=?, qx_profit=?, sh_paid=?, paid_subcontractor=?, paid_chen_pei=?, note=?, updated_at=?, version=version+1, device_id=? WHERE id=? AND version=?`,
          input.area ?? current.area, input.region.trim(), name,
          input.contractPrice, input.qxReceived, input.qxSubcontractFee, input.chenPei, input.qxProfit,
          (input.shPaid ?? current.shPaid) ? 1 : 0,
          input.paidSubcontractor ? 1 : 0, input.paidChenPei ? 1 : 0,
          input.note === undefined ? current.note : input.note.trim(), nowIso(), actor.id, id, input.version
        )
      );
      assertUpdated(changes, '项目');
    } catch (e) {
      // 并发改成同一个名称：由部分唯一索引兜底
      if (isUniqueViolation(e)) throw new AppError(`项目名称「${name}」已存在，请换一个名称`, 409, 'DUPLICATE_NAME');
      throw e;
    }
    if (moveTo) {
      await tx.run('UPDATE project SET contract_id = ?, contract_no = ?, batch_no = ?, updated_at = ?, version = version + 1 WHERE id = ?', moveTo.id, moveTo.contractNo, moveTo.batchNo, nowIso(), id);
    }

    const now = nowIso();
    const postings: Array<{
      kind: ProjectPostingKind;
      action: 'post' | 'revert' | 'adjust';
      txId: string;
      amount: number;
      /** adjust 时为调整前的金额 */
      previousAmount?: number;
      date?: string;
      /** post 时入账到的账户 */
      accountId?: string;
    }> = [];

    // 已入账字段的金额变化：调整原流水金额并在其备注追加修改记录（项目名称取修改后的名称）
    for (const kind of toAdjust) {
      const rule = POSTING_RULES[kind];
      const link = (await tx.get<{ txId: string }>('SELECT tx_id AS "txId" FROM project_posting WHERE project_id = ? AND kind = ? AND active = 1', id, kind))!;
      await this.txService.adjustAmountWithinTx(tx, actor, link.txId, input[rule.amount], `${name} · ${rule.label}，在项目中修改金额`);
      postings.push({ kind, action: 'adjust', txId: link.txId, amount: input[rule.amount], previousAmount: current[rule.amount] });
    }

    for (const kind of toRevert) {
      const link = (await tx.get<{ id: string; txId: string }>('SELECT id, tx_id AS "txId" FROM project_posting WHERE project_id = ? AND kind = ? AND active = 1', id, kind))!;
      // 删除入账流水（物理删除，连带 project_posting 关联一并删除；回退记录保留在本次项目审计的 postings 里）
      const posted = await this.txService.get(link.txId, tx);
      const amount = Math.abs(posted.lines.reduce((s, l) => s + l.amount, 0));
      revertedFiles.push(...(await this.txService.removeWithinTx(tx, actor, link.txId)));
      postings.push({ kind, action: 'revert', txId: link.txId, amount });
    }

    // 入账流水备注：批次 + 合同 + 动作（见 postingNote）。用保存后的项目行取批次 / 合同（含本次换合同）
    const saved = toPost.length
      ? (await tx.get<{ area: ProjectArea; batch_no: number | null; contract_no: string }>('SELECT area, batch_no, contract_no FROM project WHERE id = ?', id))!
      : null;
    for (const kind of toPost) {
      const rule = POSTING_RULES[kind];
      const amount = input[rule.amount];
      const choice = choiceOf(kind);
      const counterpartyId = await this.postingCounterpartyId(tx, kind, choice.counterpartyId); // 企信收到钱 / 陈沛固定，支付下家由用户选
      // insertWithinTx 复用外层事务连接（原来的嵌套事务不再需要）
      const txId = await this.txService.insertWithinTx(tx, actor, {
        occurredOn: choice.date,
        type: rule.txType,
        amount,
        accountId: choice.accountId,
        categoryId: await this.postingCategoryId(tx, kind), // 内置分类
        counterpartyId,
        note: await this.postingNote(tx, kind, saved!, counterpartyId)
      });
      try {
        await tx.transaction((sp) =>
          sp.run('INSERT INTO project_posting (id, project_id, kind, tx_id, active, created_at) VALUES (?,?,?,?,1,?)', newId(), id, kind, txId, now)
        );
      } catch (e) {
        // 同一项目同一类型只能有一条有效入账：并发重复入账由部分唯一索引兜底
        if (isUniqueViolation(e)) throw new AppError(`「${rule.label}」已入账，请刷新后重试`, 409, 'ALREADY_POSTED');
        throw e;
      }
      postings.push({ kind, action: 'post', txId, amount, date: choice.date, accountId: choice.accountId });
    }

    await writeAudit(tx, actor, 'project', id, 'update', {
      before: current,
      after: { ...input, name, ...(moveTo ? { contractNo: moveTo.contractNo, batchNo: moveTo.batchNo } : {}) },
      postings
    });
    return revertedFiles;
  }

  /**
   * 「删除」项目：按规则不物理删除，只归档（列表与详情不再可见，名称可被新项目复用）。
   * 已入账（有对应有效流水）的项目不能删除：否则流水会失去来源。需先把对应字段切回「否」回退入账。
   */
  async archive(actor: Actor, id: string, expectedVersion: number): Promise<Project> {
    const current = await this.get(id);
    await this.db.transaction(async (tx) => {
      await tx.get('SELECT id FROM project WHERE id = ? FOR UPDATE', id);
      await assertProjectWritable(tx, id);
      assertVersion(current.version, expectedVersion, '项目'); // 存档只读优先于版本比对；真正防覆盖的是下面带 version 条件的 UPDATE
      // 锁住项目后重新读取入账状态：避免与并发的入账交错
      const posted = await this.postedKindsOf([id], tx);
      const kinds = posted.get(id) ?? [];
      if (kinds.length > 0) {
        const labels = kinds.map((k) => POSTING_RULES[k].label).join('、');
        throw new AppError(`项目已入账（${labels}），不能直接删除。请先将这些字段切换为「否」回退入账后再删除`, 409, 'PROJECT_HAS_POSTINGS');
      }
      const { changes } = await tx.run(
        'UPDATE project SET archived = 1, updated_at = ?, version = version + 1, device_id = ? WHERE id = ? AND version = ?',
        nowIso(), actor.id, id, expectedVersion
      );
      assertUpdated(changes, '项目');
      await writeAudit(tx, actor, 'project', id, 'archive', { name: current.name, contractNo: current.contractNo });
    });
    return current; // 返回被归档的项目（与其他接口一致，始终返回 JSON）
  }

  /** 生成导入模板：第 1 行表头，第 2 行合计（项目名称为「合计」，导入时忽略），之后为数据 */
  async buildTemplate(): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('项目导入');
    ws.addRow([...PROJECT_IMPORT_HEADERS]);
    ws.addRow(['', '', '', '', '合计', 1500000, 1000000, 600000, 100000, 300000, '', '', '', '']);
    ws.addRow(['HT-2026-001', '第1批', '甘肃电信', '天水', '示例项目A', 1000000, 800000, 400000, 50000, 200000, '是', '是', '否', '']);
    // 未结算项目：合同编号留空（有合同编号 = 已归入合同 = 已结算项目）；企信收到钱只是标记，导入不入账
    ws.addRow(['', '', '安徽铁通', '合肥', '示例项目B', 500000, 200000, 200000, 50000, 100000, '否', '否', '否', '示例备注']);
    ws.getRow(1).font = { bold: true };
    ws.columns.forEach((c) => (c.width = 18));
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  /**
   * 第 1 步（不碰数据库）：读取并解析 Excel，校验单元格格式与「同一文件内项目名称重复」。
   * 这一步只消耗 CPU，可以放在事务和锁的外面执行；与库里数据有关的校验放在 validateAgainstDb。
   * 返回的每一行里，批次列已按「Excel 区域列 > 默认甘肃电信」解析（已有项目的区域要查库才知道，见 validateAgainstDb 的重解析）。
   */
  private async readSheet(buffer: Buffer): Promise<SheetOutcome> {
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    } catch {
      throw new AppError('无法解析 Excel 文件，请确认是 .xlsx 格式');
    }
    const ws = wb.worksheets[0];
    if (!ws) throw new AppError('Excel 中没有工作表');

    // 按表头名称定位列，不依赖列顺序；缺列直接报错
    const headerRow = ws.getRow(1);
    const colOf = new Map<string, number>();
    headerRow.eachCell((cell, col) => {
      const t = cellText(cell.value).replace(/\s+/g, '');
      if (t && !colOf.has(t)) colOf.set(t, col);
    });
    // 新表头缺失时，回退到旧表头（如「企信支付下家」缺失则找「企信支付下家分包费」）
    for (const [now, legacy] of Object.entries(PROJECT_IMPORT_LEGACY_HEADERS)) {
      if (!colOf.has(now) && colOf.has(legacy)) colOf.set(now, colOf.get(legacy)!);
    }
    // 只有「项目名称」「合同价」必须有；其余列都可以整列缺失
    const missing = PROJECT_IMPORT_REQUIRED_HEADERS.filter((h) => !colOf.has(h));
    if (missing.length > 0) throw new AppError(`Excel 第一行缺少必填表头: ${missing.join('、')}`, 422, 'IMPORT_HEADER_MISSING');
    type Header = (typeof PROJECT_IMPORT_HEADERS)[number];
    const has = (h: Header) => colOf.has(h);
    const cell = (row: ExcelJS.Row, h: Header) => (has(h) ? row.getCell(colOf.get(h)!).value : null);
    const knownCols = PROJECT_IMPORT_HEADERS.filter((h) => has(h));

    const rows: SheetRow[] = [];
    const errors: ImportRowError[] = [];
    const seen = new Map<string, number>(); // 项目名称 -> 首次出现的行号（项目名称是唯一键）
    let total = 0;

    ws.eachRow((excelRow, rowNumber) => {
      if (rowNumber <= 1) return; // 第 1 行表头
      if (knownCols.every((h) => cellText(cell(excelRow, h)) === '')) return; // 空行（只看表里存在的列）
      // 非数据行：合计行（项目名称为「合计」），以及重复表头的说明行（项目名称与表头同名）。
      // 不按固定行号跳过，这样「第 2 行合计」和「第 2 行说明 + 第 3 行合计」两种 Excel 结构都能导入。
      const rowName = cellText(cell(excelRow, '项目名称')).replace(/\s+/g, '');
      if (rowName === '合计' || rowName === '项目名称') return;
      total += 1;
      try {
        const name = cellText(cell(excelRow, '项目名称'));
        if (!name) throw new Error('项目名称不能为空');
        if (name.length > 100) throw new Error('项目名称不能超过 100 个字符');
        const dupRow = seen.get(name);
        if (dupRow !== undefined) throw new Error(`项目名称「${name}」与第 ${dupRow} 行重复`);

        // 没有这一列 -> null / undefined（表示「不涉及」）；有这一列 -> 按单元格内容解析（空单元格也是明确的值）
        const text = (h: Header, max: number, label: string): string | null => {
          if (!has(h)) return null;
          const v = cellText(cell(excelRow, h));
          if (v.length > max) throw new Error(`${label}不能超过 ${max} 个字符`);
          return v;
        };
        const money = (h: Header): number | null => (has(h) ? parseMoney(cell(excelRow, h), h) : null);
        const yesNo = (h: Header): boolean | null => (has(h) ? parseYesNo(cell(excelRow, h)) : null);
        // 区域：没有这一列 -> null（不涉及）；单元格为空 -> 默认「甘肃电信」；其他值必须是支持的区域
        const parseArea = (): ProjectArea | null => {
          if (!has('区域')) return null;
          const v = cellText(cell(excelRow, '区域'));
          if (!v) return DEFAULT_PROJECT_AREA;
          if (!(PROJECT_AREAS as readonly string[]).includes(v)) throw new Error(`区域「${v}」不支持，只能是：${PROJECT_AREAS.join('、')}`);
          return v as ProjectArea;
        };

        rows.push({
          row: rowNumber,
          name,
          contractPrice: parseMoney(cell(excelRow, '合同价'), '合同价'),
          contractNo: text('合同编号', 50, '合同编号'),
          // 批次单元格先只做格式拆分；它该按哪个区域校验，要等知道「已有项目当前区域」之后（validateAgainstDb）才能定
          batchCell: has('批次') ? parseBatchCell(cell(excelRow, '批次')) : undefined,
          area: parseArea(),
          region: text('地市', 50, '地市'),
          qxReceived: money('企信实收'),
          qxSubcontractFee: money('企信支付下家'),
          chenPei: money('陈沛'),
          qxProfit: money('企信利润'),
          shPaid: yesNo('企信收到钱'),
          paidSubcontractor: yesNo('支付下家'),
          paidChenPei: yesNo('支付陈沛'),
          note: text('备注', 500, '备注')
        });
        seen.set(name, rowNumber);
      } catch (e) {
        errors.push({ row: rowNumber, message: e instanceof Error ? e.message : String(e) });
      }
    });
    return { rows, errors, total };
  }

  /**
   * 第 2 步（查库校验）：把项目、合同、批次用**固定条数的批量查询**一次性取回内存，再逐行在内存里判断，
   * 不再逐行查库（几千行的导入也只有个位数次查询，持有锁的时间和行数基本无关）。
   * 规则与此前完全一致：批次列按区域校验、合同必须填写才能「企信收到钱」、区域严格一致、不能触碰存档批次。
   * 错误信息里的行号是 Excel 的行号。db 传事务连接时，校验与随后的写入在同一事务里。
   */
  private async validateAgainstDb(db: Queryable, sheet: SheetOutcome): Promise<ParseOutcome> {
    const errors: ImportRowError[] = [...sheet.errors];
    const names = [...new Set(sheet.rows.map((r) => r.name))];

    // 1) 已有项目（含当前区域、合同归属、是否已标记企信收到钱）与它们的已入账字段
    const existing = await this.existingByName(db, names);
    const curRows =
      existing.size === 0
        ? []
        : await db.all<{ id: string; area: ProjectArea; contract_no: string; contract_id: string | null; sh_paid: number }>(
            'SELECT id, area, contract_no, contract_id, sh_paid FROM project WHERE id = ANY(?)',
            [...existing.values()].map((v) => v.id)
          );
    const curById = new Map(curRows.map((r) => [r.id, r]));

    // 2) 这些已有项目当前所在的批次（用于「不能改存档批次里的项目」）
    const ownBatchRows =
      curRows.length === 0
        ? []
        : await db.all<{ projectId: string; area: ProjectArea; batchNo: number; sealedAt: string | null }>(
            `SELECT p.id AS "projectId", b.area AS area, b.batch_no AS "batchNo", b.sealed_at AS "sealedAt"
             FROM project p JOIN contract c ON c.id = p.contract_id JOIN batch b ON b.id = c.batch_id
             WHERE p.id = ANY(?)`,
            curRows.map((r) => r.id)
          );
    const ownBatchByProject = new Map(ownBatchRows.map((r) => [r.projectId, r]));

    // 3) Excel 里引用到的合同编号 -> 已存在合同所在批次（区域 / 批次号 / 是否存档）
    const contractNos = [...new Set(sheet.rows.map((r) => r.contractNo).filter((n): n is string => Boolean(n)))];
    const contractRows =
      contractNos.length === 0
        ? []
        : await db.all<{ contractNo: string; area: ProjectArea; batchNo: number; sealedAt: string | null }>(
            `SELECT c.contract_no AS "contractNo", b.area AS area, b.batch_no AS "batchNo", b.sealed_at AS "sealedAt"
             FROM contract c JOIN batch b ON b.id = c.batch_id WHERE c.contract_no = ANY(?) AND c.archived = 0`,
            contractNos
          );
    const contractByNo = new Map(contractRows.map((r) => [r.contractNo, r]));

    // 4) 新合同将落入的批次是否已存档：按 (区域, 批次号) 一次取回所有可能用到的批次
    //    先在内存里解出每一行最终的区域与批次号（批次列要按区域校验，区域取决于 Excel 区域列 / 已有项目当前区域）
    const resolved: ParsedProjectRow[] = [];
    for (const r of sheet.rows) {
      try {
        const hit = existing.get(r.name);
        const cur = hit ? curById.get(hit.id) : undefined;
        // 项目导入后的有效区域：Excel 区域列 > 已有项目当前区域 > 默认甘肃电信；批次列（批次号 / 年份）按它来解释
        const batchArea = r.area ?? cur?.area ?? DEFAULT_PROJECT_AREA;
        let batchNo: number | null | undefined;
        if (r.batchCell !== undefined) batchNo = r.batchCell === null ? null : validateBatchNo(batchArea, r.batchCell);
        const { batchCell: _batchCell, ...rest } = r;
        resolved.push({ ...rest, batchNo, batchArea });
      } catch (e) {
        errors.push({ row: r.row, message: e instanceof Error ? e.message : String(e) });
      }
    }
    const batchKeys = new Set<string>();
    for (const r of resolved) if (r.contractNo && !contractByNo.has(r.contractNo)) batchKeys.add(`${r.batchArea}\u0000${r.batchNo ?? UNBATCHED_NO}`);
    const batchRows =
      batchKeys.size === 0
        ? []
        : await db.all<{ area: ProjectArea; batchNo: number; sealedAt: string | null }>(
            `SELECT area, batch_no AS "batchNo", sealed_at AS "sealedAt" FROM batch
             WHERE archived = 0 AND (area, batch_no) IN (SELECT * FROM unnest(?::text[], ?::int[]))`,
            [...batchKeys].map((k) => k.split('\u0000')[0]),
            [...batchKeys].map((k) => Number(k.split('\u0000')[1]))
          );
    const batchByKey = new Map(batchRows.map((b) => [`${b.area}\u0000${b.batchNo}`, b]));

    // 5) 逐行在内存里判断（规则与旧实现一致）。三类检查各自按行追加错误，最后统一按 Excel 行号排序
    const newContractArea = new Map<string, { area: ProjectArea; row: number }>();
    for (const r of resolved) {
      const hit = existing.get(r.name);
      const cur = hit ? curById.get(hit.id) : undefined;

      // —— 「企信收到钱」只对已结算（已归入合同）的项目有意义 ——
      const inContract = r.contractNo !== null ? r.contractNo !== '' : Boolean(cur?.contract_id);
      if (!inContract) {
        const posted = hit?.posted.includes('qx_received') ?? false;
        const paid = posted ? true : r.shPaid !== null ? r.shPaid : cur ? cur.sh_paid === 1 : false;
        if (paid) {
          errors.push({
            row: r.row,
            message: `项目「${r.name}」没有合同编号（未结算），但「企信收到钱」为「是」：请先填写合同编号，或将「企信收到钱」改为「否」`
          });
        }
      }

      // —— 区域严格一致 ——
      const area = r.area ?? cur?.area ?? DEFAULT_PROJECT_AREA;
      const effectiveContractNo = r.contractNo !== null ? r.contractNo : cur?.contract_id ? cur.contract_no : '';
      if (effectiveContractNo) {
        const own = contractByNo.get(effectiveContractNo);
        if (own) {
          if (own.area !== area) {
            errors.push({
              row: r.row,
              message: `项目「${r.name}」属于${area}，但合同「${effectiveContractNo}」属于${own.area}的批次：甘肃电信和安徽铁通的项目不能放在同一个合同里`
            });
          }
        } else {
          const prev = newContractArea.get(effectiveContractNo);
          if (prev && prev.area !== area) {
            errors.push({
              row: r.row,
              message: `合同「${effectiveContractNo}」下的项目区域不一致：第 ${prev.row} 行是${prev.area}，这一行是${area}`
            });
          } else {
            if (!prev) newContractArea.set(effectiveContractNo, { area, row: r.row });
            if (area === '安徽铁通' && r.batchNo == null) {
              errors.push({ row: r.row, message: `安徽铁通的新合同「${effectiveContractNo}」必须填写批次（年份，如「2009年」）` });
            }
          }
        }
      }

      // —— 不能触碰存档批次 ——
      const reasons: string[] = [];
      const ownBatch = hit ? ownBatchByProject.get(hit.id) : undefined;
      if (ownBatch?.sealedAt) reasons.push(`该项目目前在已存档的「${batchTitleOf(ownBatch.area, ownBatch.batchNo)}」里`);
      if (r.contractNo) {
        const c = contractByNo.get(r.contractNo);
        if (c) {
          if (c.sealedAt) reasons.push(`合同编号「${r.contractNo}」属于已存档的「${batchTitleOf(c.area, c.batchNo)}」`);
        } else {
          // 新合同：落在 Excel 批次列指定的批次（没填 = 未分批）；该批次已存档则不能往里创建
          const no = r.batchNo ?? UNBATCHED_NO;
          const target = batchByKey.get(`${r.batchArea}\u0000${no}`);
          if (target?.sealedAt) reasons.push(`新合同「${r.contractNo}」将创建在已存档的「${batchTitleOf(r.batchArea, no)}」里`);
        }
      }
      if (reasons.length > 0) {
        errors.push({ row: r.row, message: `项目「${r.name}」涉及存档批次，不能导入：${reasons.join('；')}。请先在「存档」页取消存档` });
      }
    }
    // 报告顺序：按 Excel 行号，同一行内保持检查的先后（稳定排序）
    errors.sort((a, b) => a.row - b.row);
    return { rows: resolved, errors, total: sheet.total };
  }

  /** 读取并校验：不碰库的解析 + 批量查库校验（预览用；确认导入时两步分开，见 commit） */
  private async parse(buffer: Buffer, db: Queryable = this.db): Promise<ParseOutcome> {
    return this.validateAgainstDb(db, await this.readSheet(buffer));
  }

  /** 库中已存在（未归档）的项目：名称 -> id 及其已入账字段 */
  private async existingByName(db: Queryable, names: string[]): Promise<Map<string, { id: string; posted: ProjectPostingKind[] }>> {
    const found = new Map<string, { id: string; posted: ProjectPostingKind[] }>();
    if (names.length === 0) return found;
    const hits = await db.all<{ id: string; name: string }>('SELECT id, name FROM project WHERE name = ANY(?) AND archived = 0', [...new Set(names)]);
    for (const h of hits) found.set(h.name, { id: h.id, posted: [] });
    const posted = await this.postedKindsOf([...found.values()].map((v) => v.id), db);
    for (const v of found.values()) v.posted = posted.get(v.id) ?? [];
    return found;
  }

  /** 预览：不写库 */
  async preview(buffer: Buffer): Promise<ProjectImportPreview> {
    const { rows, errors, total } = await this.parse(buffer);
    const existing = await this.existingByName(this.db, rows.map((r) => r.name));
    const partially = [...existing.values()].filter((v) => v.posted.length > 0).length;
    return { total, toCreate: rows.length - existing.size, toUpdate: existing.size, toUpdatePartially: partially, errors };
  }

  /**
   * 确认导入：整批一个事务；有错误行时拒绝导入。以项目名称匹配：已存在则更新，否则新增。
   * 已入账（有对应有效流水）的字段，其「是」标记和对应金额不会被 Excel 覆盖，以保证流水与项目账实一致；
   * 导入本身不生成任何流水（Excel 里的「是」只是标记）。
   *
   * 并发：先做一次事务外的快速校验（尽早失败）；真正写库前，在事务内用咨询锁串行化所有项目导入，
   * 并基于事务内的最新数据重新解析校验一遍（存档批次、区域、合同等规则），避免「校验通过 → 别人同时改了数据 → 仍按旧判断写入」。
   */
  async commit(actor: Actor, buffer: Buffer, fileName: string): Promise<ProjectImportResult> {
    // 1) 事务和锁之外：读取并解析 Excel（只耗 CPU，只做一次），再用当前库数据做一次快速校验——有错尽早失败，不占锁
    const sheet = await this.readSheet(buffer);
    const first = await this.validateAgainstDb(this.db, sheet);
    if (first.errors.length > 0) throw new AppError(`存在 ${first.errors.length} 行错误，请修正后重新导入`, 422, 'IMPORT_INVALID');

    const now = nowIso();
    return this.db.transaction(async (tx) => {
      // 项目导入整体串行：同一时刻只允许一个导入在写（导入是低频的批量操作，串行化的代价可忽略）
      await tx.run('SELECT pg_advisory_xact_lock(hashtext(?))', 'project-import');
      // 2) 锁内：只用固定条数的批量查询、基于事务内的最新数据重新校验（不再重复解析 Excel，也不逐行查库），
      //    持锁时间与行数基本无关；校验与随后的写入在同一事务里，避免「校验通过 → 别人同时改了数据 → 仍按旧判断写入」
      const { rows, errors, total } = await this.validateAgainstDb(tx, sheet);
      if (errors.length > 0) throw new AppError(`存在 ${errors.length} 行错误，请修正后重新导入`, 422, 'IMPORT_INVALID');

      let created = 0;
      let updated = 0;
      let skippedPosted = 0;
      const existing = await this.existingByName(tx, rows.map((r) => r.name));
      // 锁住将被更新的已有项目行（按 id 排序，避免死锁），之后读取到的就是不会再被并发修改的状态
      const lockIds = [...existing.values()].map((v) => v.id).sort();
      if (lockIds.length) await tx.all('SELECT id FROM project WHERE id = ANY(?) ORDER BY id FOR UPDATE', lockIds);
      // 锁住后重新取已入账状态
      const postedNow = await this.postedKindsOf(lockIds, tx);
      for (const v of existing.values()) v.posted = postedNow.get(v.id) ?? [];

      // Excel 里的批次号（安徽铁通为年份）-> 批次 id：该区域的批次表里没有就自动创建（本批内同一区域同一批次号只创建一次）。
      // 批次号 null（Excel 没填）-> 甘肃电信的 0 号「未分批」兜底批次（安徽铁通没有未分批，已在解析阶段拒绝）
      const batchIds = new Map<string, string>();
      const batchIdOf = async (area: ProjectArea, batchNo: number | null): Promise<string> => {
        const no = batchNo ?? UNBATCHED_NO;
        const key = `${area}:${no}`;
        const cached = batchIds.get(key);
        if (cached) return cached;
        const hit = await tx.get<{ id: string }>('SELECT id FROM batch WHERE area = ? AND batch_no = ? AND archived = 0', area, no);
        let id = hit?.id;
        if (!id) {
          id = newId();
          await tx.run(
            'INSERT INTO batch (id, area, batch_no, note, archived, created_at, updated_at, device_id) VALUES (?,?,?,?,0,?,?,?)',
            id, area, no, no === UNBATCHED_NO ? '未分批' : '', now, now, actor.id
          );
          await writeAudit(tx, actor, 'batch', id, 'import_create', { fileName, area, batchNo: no });
        }
        batchIds.set(key, id);
        return id;
      };
      // Excel 里的合同编号 -> 合同：合同表里没有就自动创建（本批内同一编号只创建一次），新合同归属该行 Excel 的批次（建在该行区域下）；
      // 已存在的合同保持原来所属的批次（批次以合同为准，不被 Excel 的批次列改动）
      const contracts = new Map<string, { id: string; batchNo: number }>();
      const contractOf = async (
        contractNo: string,
        area: ProjectArea,
        excelBatchNo: number | null
      ): Promise<{ id: string; batchNo: number } | null> => {
        if (!contractNo) return null;
        const cached = contracts.get(contractNo);
        if (cached) return cached;
        let found = await tx.get<{ id: string; batchNo: number }>(
          'SELECT c.id, b.batch_no AS "batchNo" FROM contract c JOIN batch b ON b.id = c.batch_id WHERE c.contract_no = ? AND c.archived = 0',
          contractNo
        );
        if (!found) {
          const id = newId();
          await tx.run(
            'INSERT INTO contract (id, contract_no, batch_id, archived, created_at, updated_at, device_id) VALUES (?,?,?,0,?,?,?)',
            id, contractNo, await batchIdOf(area, excelBatchNo), now, now, actor.id
          );
          await writeAudit(tx, actor, 'contract', id, 'import_create', {
            fileName, contractNo, area, batchNo: excelBatchNo ?? UNBATCHED_NO
          });
          found = { id, batchNo: excelBatchNo ?? UNBATCHED_NO };
        }
        contracts.set(contractNo, found);
        return found;
      };
      /** 项目冗余的批次号随合同走：「未分批」对应 NULL；无合同的项目没有批次 */
      const projectBatchNo = (c: { batchNo: number } | null): number | null => (c === null || c.batchNo === UNBATCHED_NO ? null : c.batchNo);
      const b = (v: boolean | null, fallback: number): number => (v === null ? fallback : v ? 1 : 0);
      for (const r of rows) {
        const hit = existing.get(r.name);
        if (hit) {
          // 更新已有项目：Excel 里没有的列保持库里原值；已入账的字段（标记 + 金额）无论如何都保持库里的值
          const cur = (await tx.get<ProjectRow>('SELECT * FROM project WHERE id = ?', hit.id))!;
          const keep = (kind: ProjectPostingKind) => hit.posted.includes(kind);
          const pick = <T>(excel: T | null, current: T): T => (excel === null ? current : excel);
          // 合同归属：Excel 没有「合同编号」列时不动；有这一列则按单元格走（空 = 脱离合同）
          const contractNo = r.contractNo === null ? cur.contract_no : r.contractNo;
          const contract = r.contractNo === null ? null : await contractOf(r.contractNo, r.batchArea, r.batchNo ?? null);
          const contractId = r.contractNo === null ? cur.contract_id : (contract?.id ?? null);
          const money = [
            r.contractPrice,
            keep('qx_received') ? cur.qx_received : pick(r.qxReceived, cur.qx_received),
            keep('paid_subcontractor') ? cur.qx_subcontract_fee : pick(r.qxSubcontractFee, cur.qx_subcontract_fee),
            keep('paid_chen_pei') ? cur.chen_pei : pick(r.chenPei, cur.chen_pei),
            pick(r.qxProfit, cur.qx_profit)
          ] as const;
          const flags = [
            keep('qx_received') ? 1 : b(r.shPaid, cur.sh_paid),
            keep('paid_subcontractor') ? 1 : b(r.paidSubcontractor, cur.paid_subcontractor),
            keep('paid_chen_pei') ? 1 : b(r.paidChenPei, cur.paid_chen_pei)
          ] as const;
          // 批次号随合同走：没有「合同编号」列 -> 合同归属不动，批次号也保持；否则取（可能新建的）合同所属批次
          const batchNo = r.contractNo === null ? cur.batch_no : projectBatchNo(contract);
          await tx.run(
            `UPDATE project SET contract_id=?, contract_no=?, batch_no=?, area=?, region=?, contract_price=?, qx_received=?, qx_subcontract_fee=?, chen_pei=?,
                    qx_profit=?, sh_paid=?, paid_subcontractor=?, paid_chen_pei=?, note=?, updated_at=?, version=version+1, device_id=? WHERE id=?`,
            contractId, contractNo, batchNo, pick(r.area, cur.area), pick(r.region, cur.region), ...money, ...flags,
            pick(r.note, cur.note), now, actor.id, hit.id
          );
          await writeAudit(tx, actor, 'project', hit.id, 'import_update', {
            fileName, name: r.name, contractNo, keptPostedKinds: hit.posted
          });
          updated += 1;
          if (hit.posted.length > 0) skippedPosted += 1;
        } else {
          // 新增项目：Excel 里没有的列用默认值（文字空、金额 0、批次空、是否类为否）
          const contractNo = r.contractNo ?? '';
          const contract = await contractOf(contractNo, r.batchArea, r.batchNo ?? null);
          const contractId = contract?.id ?? null;
          const id = newId();
          const money = [r.contractPrice, r.qxReceived ?? 0, r.qxSubcontractFee ?? 0, r.chenPei ?? 0, r.qxProfit ?? 0] as const;
          const flags = [b(r.shPaid, 0), b(r.paidSubcontractor, 0), b(r.paidChenPei, 0)] as const;
          await tx.run(
            `INSERT INTO project (id,contract_id,contract_no,batch_no,area,region,name,contract_price,qx_received,qx_subcontract_fee,chen_pei,qx_profit,
                                  sh_paid,paid_subcontractor,paid_chen_pei,note,archived,created_at,updated_at,device_id)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?)`,
            id, contractId, contractNo, projectBatchNo(contract), r.area ?? DEFAULT_PROJECT_AREA, r.region ?? '', r.name, ...money, ...flags,
            r.note ?? '', now, now, actor.id
          );
          await writeAudit(tx, actor, 'project', id, 'import_create', { fileName, name: r.name, contractNo });
          created += 1;
        }
      }
      return { total, created, updated, skippedPosted };
    });
  }
}
