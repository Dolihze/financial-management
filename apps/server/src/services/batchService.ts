import {
  batchTitleOf,
  DEFAULT_PROJECT_AREA,
  MAX_BATCH_YEAR,
  MIN_BATCH_YEAR,
  type Batch,
  type BatchAttachment,
  type BatchInput,
  type ProjectArea
} from '@fm/shared';
import type { Db } from '../db/database';
import { AppError, newId, nowIso } from '../utils';
import { toBatchAttachment } from './attachmentService';
import { writeAudit } from './audit';
import { assertBatchWritable } from './sealGuard';

interface BatchRow {
  id: string;
  area: ProjectArea;
  batch_no: number;
  note: string;
  sealed_at: string | null;
  created_at: string;
  updated_at: string;
  contract_count: number;
  project_count: number;
  total_price: number;
  qx_received: number;
  qx_profit: number;
}

/** 迁移产生的「未分批」兜底批次的批次号 */
export const UNBATCHED_NO = 0;
/** 批次号上限：防止误输入，且远小于安全整数 */
export const MAX_BATCH_NO = 100_000;

const toBatch = (r: BatchRow, attachments: BatchAttachment[] = []): Batch => ({
  id: r.id,
  area: r.area,
  batchNo: r.batch_no,
  note: r.note,
  attachments,
  sealedAt: r.sealed_at,
  contractCount: r.contract_count,
  projectCount: r.project_count,
  totalPrice: r.total_price,
  qxReceived: r.qx_received,
  qxProfit: r.qx_profit,
  createdAt: r.created_at,
  updatedAt: r.updated_at
});

/** 批次汇总用的 SELECT：金额都是整数分之和，不做浮点运算。批次归属单一区域，其下项目也都是同一区域（见 contractService 的校验） */
const SELECT_BATCH = `
  SELECT b.id, b.area, b.batch_no, b.note, b.sealed_at, b.created_at, b.updated_at,
         (SELECT COUNT(*) FROM contract c WHERE c.batch_id = b.id AND c.archived = 0) AS contract_count,
         (SELECT COUNT(*) FROM project p JOIN contract c ON c.id = p.contract_id
            WHERE c.batch_id = b.id AND c.archived = 0 AND p.archived = 0) AS project_count,
         (SELECT COALESCE(SUM(p.contract_price), 0) FROM project p JOIN contract c ON c.id = p.contract_id
            WHERE c.batch_id = b.id AND c.archived = 0 AND p.archived = 0) AS total_price,
         (SELECT COALESCE(SUM(p.qx_received), 0) FROM project p JOIN contract c ON c.id = p.contract_id
            WHERE c.batch_id = b.id AND c.archived = 0 AND p.archived = 0) AS qx_received,
         (SELECT COALESCE(SUM(p.qx_profit), 0) FROM project p JOIN contract c ON c.id = p.contract_id
            WHERE c.batch_id = b.id AND c.archived = 0 AND p.archived = 0) AS qx_profit
  FROM batch b`;

/** 项目三个流程字段：列名与展示名 */
const FLOW_FLAGS: Array<{ column: 'sh_paid' | 'paid_subcontractor' | 'paid_chen_pei'; label: string }> = [
  { column: 'sh_paid', label: '上海院已支付' },
  { column: 'paid_subcontractor', label: '支付下家' },
  { column: 'paid_chen_pei', label: '支付陈沛' }
];
/** 安徽铁通不使用支付下家 / 支付陈沛：存档只看「企信收到钱」（sh_paid） */
const flowFlagsOf = (area: ProjectArea) => (area === '安徽铁通' ? FLOW_FLAGS.slice(0, 1) : FLOW_FLAGS);
/** 错误信息里最多列出的未走完项目数 */
const MAX_LISTED = 5;

/**
 * 批次管理（项目管理第一层：批次 → 合同 → 项目）。
 * - 批次号为正整数，在未归档批次中唯一；备注可空。
 * - 「删除」= 归档，不物理删除；只有批次下没有任何（未归档）合同时才能删除，避免合同失去归属。
 * - 0 号「未分批」兜底批次：不能改号、不能删除，但可以改备注。
 * - 存档（sealed_at 有值）：手动挑选批次进入存档，存档时再校验一次——批次下每个项目的
 *   「上海院已支付 / 支付下家 / 支付陈沛」都必须为是（安徽铁通不使用后两项，只要求「企信收到钱」= 上海院已支付为是），否则整体拒绝。存档批次整批只读（批次、合同、项目、文件
 *   都不能再改，见 sealGuard.ts），要改必须先取消存档。空批次（没有项目）可以存档。
 */
export class BatchService {
  constructor(
    private readonly db: Db,
    private readonly deviceId: string
  ) {}

  /** 一次性取多个批次的附件（按上传时间先后），避免 N+1 查询 */
  private attachmentsOf(ids: string[]): Map<string, BatchAttachment[]> {
    const map = new Map<string, BatchAttachment[]>();
    if (ids.length === 0) return map;
    const rows = this.db
      .prepare(`SELECT * FROM batch_attachment WHERE batch_id IN (${ids.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY created_at, rowid`)
      .all(...ids) as Array<Parameters<typeof toBatchAttachment>[0]>;
    for (const a of rows) {
      const arr = map.get(a.batch_id) ?? [];
      arr.push(toBatchAttachment(a));
      map.set(a.batch_id, arr);
    }
    return map;
  }

  /**
   * 批次列表。sealed 省略 = 全部；false = 正在结算中（未存档）；true = 存档。
   * 传 area 只返回该区域的批次。批次号 / 年份倒序：最新的排在最前；0 号「未分批」兜底批次天然排在最后。
   */
  list(sealed?: boolean, area?: ProjectArea): Batch[] {
    const conds = ['b.archived = 0'];
    const args: string[] = [];
    if (sealed !== undefined) conds.push(sealed ? 'b.sealed_at IS NOT NULL' : 'b.sealed_at IS NULL');
    if (area !== undefined) {
      conds.push('b.area = ?');
      args.push(area);
    }
    const rows = this.db.prepare(`${SELECT_BATCH} WHERE ${conds.join(' AND ')} ORDER BY b.batch_no DESC`).all(...args) as BatchRow[];
    const files = this.attachmentsOf(rows.map((r) => r.id));
    return rows.map((r) => toBatch(r, files.get(r.id) ?? []));
  }

  get(id: string): Batch {
    const row = this.db.prepare(`${SELECT_BATCH} WHERE b.id = ? AND b.archived = 0`).get(id) as BatchRow | undefined;
    if (!row) throw new AppError('批次不存在', 404, 'NOT_FOUND');
    return toBatch(row, this.attachmentsOf([id]).get(id) ?? []);
  }

  /** 按区域 + 批次号（安徽铁通为年份）取可用批次（导入用） */
  findByNo(area: ProjectArea, batchNo: number): { id: string; batchNo: number } | undefined {
    const row = this.db.prepare('SELECT id, batch_no FROM batch WHERE area = ? AND batch_no = ? AND archived = 0').get(area, batchNo) as
      | { id: string; batch_no: number }
      | undefined;
    return row ? { id: row.id, batchNo: row.batch_no } : undefined;
  }

  /**
   * 校验批次号 / 年份并保证同一区域内唯一：
   * 甘肃电信 1 ~ MAX_BATCH_NO 的整数（第 N 批）；安徽铁通 MIN_BATCH_YEAR ~ MAX_BATCH_YEAR 的整数年份。
   */
  private assertBatchNo(area: ProjectArea, batchNo: number, exceptId?: string): void {
    const label = area === '安徽铁通' ? '年份' : '批次号';
    const [min, max] = area === '安徽铁通' ? [MIN_BATCH_YEAR, MAX_BATCH_YEAR] : [1, MAX_BATCH_NO];
    if (!Number.isInteger(batchNo) || batchNo < min || batchNo > max) {
      throw new AppError(`${label}必须是 ${min} ~ ${max} 的整数`, 400, 'VALIDATION');
    }
    const clash = this.db
      .prepare('SELECT 1 FROM batch WHERE area = ? AND batch_no = ? AND archived = 0 AND id <> ?')
      .get(area, batchNo, exceptId ?? '');
    if (clash) throw new AppError(`${area}的${label}「${batchNo}」已存在`, 409, 'DUPLICATE_BATCH_NO');
  }

  create(input: BatchInput): Batch {
    const area = input.area ?? DEFAULT_PROJECT_AREA;
    this.assertBatchNo(area, input.batchNo);
    const note = (input.note ?? '').trim();
    const id = newId();
    const now = nowIso();
    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO batch (id, area, batch_no, note, archived, created_at, updated_at, device_id) VALUES (?,?,?,?,0,?,?,?)')
        .run(id, area, input.batchNo, note, now, now, this.deviceId);
      writeAudit(this.db, this.deviceId, 'batch', id, 'create', { area, batchNo: input.batchNo, note });
    })();
    return this.get(id);
  }

  /** 修改批次号（安徽铁通为年份）/备注，区域不能改。批次号变化会同步到其下项目的冗余批次号 */
  update(id: string, input: BatchInput): Batch {
    const cur = this.get(id);
    assertBatchWritable(this.db, id);
    if (input.area !== undefined && input.area !== cur.area) {
      throw new AppError('批次的区域不能修改', 400, 'VALIDATION');
    }
    const note = (input.note ?? '').trim();
    const renumber = input.batchNo !== cur.batchNo;
    if (cur.batchNo === UNBATCHED_NO && cur.area === DEFAULT_PROJECT_AREA) {
      if (renumber) throw new AppError('「未分批」批次不能修改批次号', 403, 'BUILTIN_BATCH');
    } else if (renumber) {
      this.assertBatchNo(cur.area, input.batchNo, id);
    }
    const now = nowIso();
    this.db.transaction(() => {
      this.db.prepare('UPDATE batch SET batch_no = ?, note = ?, updated_at = ? WHERE id = ?').run(input.batchNo, note, now, id);
      if (renumber) {
        this.db
          .prepare(
            `UPDATE project SET batch_no = ?, updated_at = ?
             WHERE archived = 0 AND contract_id IN (SELECT id FROM contract WHERE batch_id = ? AND archived = 0)`
          )
          .run(input.batchNo, now, id);
      }
      writeAudit(this.db, this.deviceId, 'batch', id, 'update', {
        area: cur.area,
        before: { batchNo: cur.batchNo, note: cur.note },
        after: { batchNo: input.batchNo, note }
      });
    })();
    return this.get(id);
  }

  /** 「删除」批次 = 归档；批次下还有合同时拒绝（合同必须归属某个批次） */
  remove(id: string): Batch {
    const cur = this.get(id);
    assertBatchWritable(this.db, id);
    if (cur.batchNo === UNBATCHED_NO && cur.area === DEFAULT_PROJECT_AREA) throw new AppError('「未分批」批次不能删除', 403, 'BUILTIN_BATCH');
    if (cur.contractCount > 0) {
      throw new AppError(`批次下还有 ${cur.contractCount} 个合同，请先把合同移到其他批次或删除后再删除批次`, 409, 'BATCH_HAS_CONTRACTS');
    }
    this.db.transaction(() => {
      this.db.prepare('UPDATE batch SET archived = 1, updated_at = ? WHERE id = ?').run(nowIso(), id);
      writeAudit(this.db, this.deviceId, 'batch', id, 'archive', { batchNo: cur.batchNo, note: cur.note });
    })();
    return cur;
  }

  /**
   * 批次下还没走完流程的项目。
   * 甘肃电信：上海院已支付 / 支付下家 / 支付陈沛 任一不为是；
   * 安徽铁通：不使用支付下家 / 支付陈沛，只看「企信收到钱」（sh_paid）是否为是。
   */
  private unfinishedOf(batchId: string, area: ProjectArea): Array<{ name: string; contractNo: string; missing: string[] }> {
    const flags = flowFlagsOf(area);
    const rows = this.db
      .prepare(
        `SELECT p.name, c.contract_no AS contractNo, p.sh_paid, p.paid_subcontractor, p.paid_chen_pei
         FROM project p JOIN contract c ON c.id = p.contract_id
         WHERE c.batch_id = ? AND c.archived = 0 AND p.archived = 0
           AND (${flags.map((f) => `p.${f.column} = 0`).join(' OR ')})
         ORDER BY c.contract_no, p.created_at, p.rowid`
      )
      .all(batchId) as Array<{ name: string; contractNo: string; sh_paid: number; paid_subcontractor: number; paid_chen_pei: number }>;
    return rows.map((r) => ({
      name: r.name,
      contractNo: r.contractNo,
      missing: flags.filter((f) => r[f.column] !== 1).map((f) => f.label)
    }));
  }

  /**
   * 存档：手动挑选的若干批次。校验与写库在同一事务里，任一批次不满足（已存档 / 还有未走完流程的项目）整体拒绝，
   * 都不存档。空批次（没有任何项目）允许存档。返回存档后的批次。
   */
  seal(batchIds: string[]): Batch[] {
    const ids = [...new Set(batchIds)];
    if (ids.length === 0) throw new AppError('请至少选择一个批次', 400, 'VALIDATION');
    const now = nowIso();
    this.db.transaction(() => {
      const problems: string[] = [];
      const targets: Batch[] = [];
      for (const id of ids) {
        const b = this.get(id); // 不存在 -> 404
        const title = batchTitleOf(b.area, b.batchNo);
        if (b.sealedAt) {
          problems.push(`「${title}」已经是存档状态`);
          continue;
        }
        const unfinished = this.unfinishedOf(id, b.area);
        if (unfinished.length > 0) {
          const shown = unfinished
            .slice(0, MAX_LISTED)
            .map((u) => `「${u.name}」（合同 ${u.contractNo}，未完成：${u.missing.join('、')}）`)
            .join('；');
          const more = unfinished.length > MAX_LISTED ? ` 等共 ${unfinished.length} 个项目` : '';
          problems.push(`「${title}」下还有 ${unfinished.length} 个项目没有走完全部流程：${shown}${more}`);
          continue;
        }
        targets.push(b);
      }
      if (problems.length > 0) {
        throw new AppError(
          `不能存档：${problems.join('。')}。甘肃电信需上海院已支付、支付下家、支付陈沛全部为「是」，安徽铁通需企信收到钱为「是」才能存档`,
          409,
          'BATCH_NOT_FINISHED'
        );
      }
      const mark = this.db.prepare('UPDATE batch SET sealed_at = ?, updated_at = ? WHERE id = ?');
      for (const b of targets) {
        mark.run(now, now, b.id);
        writeAudit(this.db, this.deviceId, 'batch', b.id, 'seal', { batchNo: b.batchNo, projectCount: b.projectCount });
      }
    })();
    return ids.map((id) => this.get(id));
  }

  /** 取消存档：把批次放回「正在结算中」。只对已存档的批次有效 */
  unseal(batchId: string): Batch {
    const b = this.get(batchId);
    if (!b.sealedAt) throw new AppError('该批次不是存档状态', 409, 'BATCH_NOT_SEALED');
    this.db.transaction(() => {
      this.db.prepare('UPDATE batch SET sealed_at = NULL, updated_at = ? WHERE id = ?').run(nowIso(), batchId);
      writeAudit(this.db, this.deviceId, 'batch', batchId, 'unseal', { batchNo: b.batchNo });
    })();
    return this.get(batchId);
  }
}
