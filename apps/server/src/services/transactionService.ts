import { createHash } from 'node:crypto';
import {
  TRANSACTION_SUB_TYPES,
  TRANSACTION_TYPE_SUB_TYPES,
  TRANSACTION_TYPE_LABELS,
  fromCents,
  isInflow,
  type CreateTransactionInput,
  type Transaction,
  type TransactionAttachment,
  type TransactionLine,
  type TransactionSubType,
  type TransactionType
} from '@fm/shared';
import type { Actor } from '../auth/actor';
import type { Db, Queryable } from '../db/database';
import { raceWindow } from '../testing/hooks';
import { AppError, assertUpdated, assertVersion, newId, nowIso } from '../utils';
import { toAttachment } from './attachmentService';
import { writeAudit } from './audit';
import type { BlobStore } from './blobStore';

interface TxRow {
  id: string;
  occurred_on: string;
  type: TransactionType;
  sub_type: TransactionSubType | null;
  summary: string;
  category_id: string | null;
  category_name: string | null;
  counterparty_id: string | null;
  counterparty: string;
  note: string;
  import_batch_id: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

interface LineRow {
  id: string;
  tx_id: string;
  account_id: string;
  account_name: string;
  amount: number;
}

export interface TransactionQuery {
  accountId?: string;
  type?: TransactionType;
  categoryId?: string;
  /** 借款/贷款的分类（子类型）筛选 */
  subType?: TransactionSubType;
  counterpartyId?: string;
  from?: string;
  to?: string;
  keyword?: string;
  limit?: number;
  offset?: number;
}

/** 备注里的金额文本：整数分 -> 「元」两位小数（金额转换统一走 @fm/shared，不做浮点运算） */
const centsText = (cents: number): string => fromCents(cents);

/** 导入去重指纹：日期 + 类型 + 金额 + 往来单位 + 账户 */
export function makeFingerprint(parts: {
  occurredOn: string;
  type: string;
  amount: number;
  counterparty: string;
  accountKey: string;
}): string {
  return createHash('sha1')
    .update([parts.occurredOn, parts.type, parts.amount, parts.counterparty.trim(), parts.accountKey].join('|'))
    .digest('hex');
}

/**
 * 解析并校验子类型：收入/支出不能带子类型；借款/贷款省略时取默认（借款=lend，贷款=loan），
 * 且必须属于该类型（借款只能是 lend/repay_in，贷款只能是 loan/repay_out）。
 */
export function resolveSubType(input: Pick<CreateTransactionInput, 'type' | 'subType'>): TransactionSubType | null {
  const allowed = TRANSACTION_TYPE_SUB_TYPES[input.type];
  if (!allowed) throw new AppError('未知的交易类型');
  if (allowed.length === 0) {
    if (input.subType) throw new AppError(`${TRANSACTION_TYPE_LABELS[input.type]}不能指定借款/贷款分类`);
    return null;
  }
  const sub = input.subType ?? allowed[0]!;
  if (!(TRANSACTION_SUB_TYPES as readonly string[]).includes(sub) || !allowed.includes(sub)) {
    throw new AppError(`${TRANSACTION_TYPE_LABELS[input.type]}的分类不合法`);
  }
  return sub;
}

/**
 * 将业务入参展开为分录（均为与「外部」的往来，单账户单分录）。
 * 流入（收入 / 别人还企信钱 / 贷款）=入账户 +amt；流出（支出 / 企信借别人钱 / 还贷）=出账户 -amt。
 */
export function buildLines(input: CreateTransactionInput): Array<{ accountId: string; amount: number }> {
  if (!Number.isInteger(input.amount) || input.amount <= 0) {
    throw new AppError('金额必须为大于 0 的整数分');
  }
  const sub = resolveSubType(input);
  const inflow = isInflow(input.type, sub);
  if (!input.accountId) {
    throw new AppError(`${TRANSACTION_TYPE_LABELS[input.type]}必须指定${inflow ? '入账' : '出账'}账户`);
  }
  return [{ accountId: input.accountId, amount: inflow ? input.amount : -input.amount }];
}

/**
 * 流水服务。
 *
 * 约定：名字以 `WithinTx` 结尾的方法必须在调用方已开启的事务里执行，第一个参数就是那个事务连接（tx），
 * 方法内的所有读写都通过它进行，这样多个服务的写入能在同一个数据库事务里一起提交或回滚。
 * 其余方法自己开事务。
 */
export class TransactionService {
  constructor(
    private readonly db: Db,
    /** 附件目录：删除流水时清理磁盘上的附件文件；不传则只删记录（导入/项目等内部使用的实例不需要） */
    private readonly store?: BlobStore
  ) {}

  /** 校验入参并展开分录；返回分录与往来单位名称快照（新增与编辑共用） */
  private async prepare(
    db: Queryable,
    input: CreateTransactionInput
  ): Promise<{
    lines: Array<{ accountId: string; amount: number }>;
    counterpartyName: string;
    subType: TransactionSubType | null;
  }> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.occurredOn)) throw new AppError('日期格式应为 YYYY-MM-DD');

    const subType = resolveSubType(input);
    const lines = buildLines(input);

    for (const aid of lines.map((l) => l.accountId)) {
      // FOR SHARE：记账期间不允许这个账户被并发归档（归档要拿更新锁，会等本事务结束）
      const acc = await db.get<{ archived: number }>('SELECT archived FROM account WHERE id = ? FOR SHARE', aid);
      if (!acc) throw new AppError(`账户不存在: ${aid}`, 404, 'NOT_FOUND');
      if (acc.archived === 1) throw new AppError('账户已归档，不能记账');
    }

    // 往来单位：必须是存在且未删除的主数据；同时写入名称快照
    let counterpartyName = '';
    if (input.counterpartyId) {
      const cp = await db.get<{ name: string }>('SELECT name FROM counterparty WHERE id = ? AND archived = 0 FOR SHARE', input.counterpartyId);
      if (!cp) throw new AppError('往来单位不存在或已删除', 404, 'NOT_FOUND');
      counterpartyName = cp.name;
    }
    return { lines, counterpartyName, subType };
  }

  /** 在已有事务内插入一笔交易（导入、项目入账批量调用复用） */
  async insertWithinTx(
    tx: Queryable,
    actor: Actor,
    input: CreateTransactionInput,
    extra: { importBatchId?: string; fingerprint?: string } = {}
  ): Promise<string> {
    const { lines, counterpartyName, subType } = await this.prepare(tx, input);

    const id = newId();
    const now = nowIso();
    await tx.run(
      `INSERT INTO tx (id,occurred_on,type,sub_type,summary,category_id,counterparty_id,counterparty,note,status,import_batch_id,fingerprint,created_at,updated_at,version,device_id)
       VALUES (?,?,?,?,?,?,?,?,?,'normal',?,?,?,?,1,?)`,
      id,
      input.occurredOn,
      input.type,
      subType,
      '', // summary 列保留（历史数据），新交易不再录入
      input.categoryId ?? null,
      input.counterpartyId ?? null,
      counterpartyName,
      input.note ?? '',
      extra.importBatchId ?? null,
      extra.fingerprint ?? null,
      now,
      now,
      actor.id
    );
    for (const l of lines) {
      await tx.run('INSERT INTO tx_line (id,tx_id,account_id,amount) VALUES (?,?,?,?)', newId(), id, l.accountId, l.amount);
    }
    await writeAudit(tx, actor, 'tx', id, 'create', input);
    return id;
  }

  async create(actor: Actor, input: CreateTransactionInput): Promise<Transaction> {
    const id = await this.db.transaction((tx) => this.insertWithinTx(tx, actor, input));
    return this.get(id);
  }

  async get(id: string, db: Queryable = this.db): Promise<Transaction> {
    const row = await db.get<TxRow>(
      `SELECT t.*, c.name AS category_name FROM tx t LEFT JOIN category c ON c.id = t.category_id WHERE t.id = ?`,
      id
    );
    if (!row) throw new AppError('交易不存在', 404, 'NOT_FOUND');
    return (await this.hydrate(db, [row]))[0]!;
  }

  /** 列表与统计共用的筛选条件 */
  private buildFilter(q: TransactionQuery): { whereSql: string; params: unknown[] } {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.type) {
      where.push('t.type = ?');
      params.push(q.type);
    }
    if (q.categoryId) {
      where.push('t.category_id = ?');
      params.push(q.categoryId);
    }
    if (q.subType) {
      where.push('t.sub_type = ?');
      params.push(q.subType);
    }
    if (q.counterpartyId) {
      where.push('t.counterparty_id = ?');
      params.push(q.counterpartyId);
    }
    if (q.from) {
      where.push('t.occurred_on >= ?');
      params.push(q.from);
    }
    if (q.to) {
      where.push('t.occurred_on <= ?');
      params.push(q.to);
    }
    if (q.keyword) {
      // ILIKE：与迁移前（SQLite 的 LIKE 对 ASCII 不区分大小写）保持一致，搜 abc 能找到 ABC
      where.push(`(t.summary ILIKE ? ESCAPE '\\' OR t.counterparty ILIKE ? ESCAPE '\\' OR t.note ILIKE ? ESCAPE '\\')`);
      // 关键字里的 % _ \ 是字面字符，不当通配符
      const like = `%${q.keyword.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      params.push(like, like, like);
    }
    if (q.accountId) {
      where.push('EXISTS (SELECT 1 FROM tx_line l WHERE l.tx_id = t.id AND l.account_id = ?)');
      params.push(q.accountId);
    }
    return { whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
  }

  async list(q: TransactionQuery = {}): Promise<{ items: Transaction[]; total: number }> {
    const { whereSql, params } = this.buildFilter(q);
    const total = (await this.db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM tx t ${whereSql}`, ...params))!.c;
    const rows = await this.db.all<TxRow>(
      `SELECT t.*, c.name AS category_name FROM tx t LEFT JOIN category c ON c.id = t.category_id
       ${whereSql} ORDER BY t.occurred_on DESC, t.created_at DESC, t.seq DESC LIMIT ? OFFSET ?`,
      ...params, q.limit ?? 50, q.offset ?? 0
    );
    return { items: await this.hydrate(this.db, rows), total };
  }

  /**
   * 按与 list 相同的筛选条件统计盈亏（忽略分页）：
   * 收入合计、支出合计（正数）、盈亏 = 收入 − 支出；借款/贷款是资金往来，不计入盈亏，单独统计（口径同总览，为净额）：
   * - borrow（企信借别人钱）= 借出 − 别人还企信钱 = Σ(−分录)；
   * - loan（贷款）= 贷款 − 还贷 = Σ分录。
   * count 为命中的全部流水笔数（含借款/贷款）。
   */
  async summary(q: TransactionQuery = {}): Promise<{ income: number; expense: number; borrow: number; loan: number; profit: number; count: number }> {
    const { whereSql, params } = this.buildFilter(q);
    const row = (await this.db.get<{ income: number; expense: number; borrow: number; loan: number; count: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN t.type = 'income'  THEN l.amount END), 0) AS income,
         COALESCE(SUM(CASE WHEN t.type = 'expense' THEN -l.amount END), 0) AS expense,
         COALESCE(SUM(CASE WHEN t.type = 'borrow'  THEN -l.amount END), 0) AS borrow,
         COALESCE(SUM(CASE WHEN t.type = 'loan'    THEN l.amount END), 0) AS loan,
         COUNT(DISTINCT t.id) AS count
       FROM tx t JOIN tx_line l ON l.tx_id = t.id
       ${whereSql}`,
      ...params
    ))!;
    return { ...row, profit: row.income - row.expense };
  }

  /**
   * 编辑流水（全部字段）：校验规则与新增一致；分录整体重写（金额/账户/类型可变），余额由流水实时推导。
   * 审计里同时记录修改前后的内容。
   */
  async update(actor: Actor, id: string, input: CreateTransactionInput, expectedVersion: number): Promise<Transaction> {
    await this.db.transaction(async (tx) => {
      // 锁住这笔流水后再读、再检查、再写：同一笔流水的并发编辑/删除按顺序执行，不会互相覆盖
      const locked = await tx.get('SELECT id FROM tx WHERE id = ? FOR UPDATE', id);
      if (!locked) throw new AppError('交易不存在', 404, 'NOT_FOUND');
      const before = await this.get(id, tx);
      assertVersion(before.version, expectedVersion, '流水');
      await this.assertNotProjectPosting(tx, id);
      const { lines, counterpartyName, subType } = await this.prepare(tx, input);
      await raceWindow(); // 测试用：检查已通过、尚未写入
      const { changes } = await tx.run(
        `UPDATE tx SET occurred_on = ?, type = ?, sub_type = ?, category_id = ?, counterparty_id = ?, counterparty = ?, note = ?,
                updated_at = ?, version = version + 1, device_id = ? WHERE id = ? AND version = ?`,
        input.occurredOn,
        input.type,
        subType,
        input.categoryId ?? null,
        input.counterpartyId ?? null,
        counterpartyName,
        input.note ?? '',
        nowIso(),
        actor.id,
        id,
        expectedVersion
      );
      assertUpdated(changes, '流水');
      await tx.run('DELETE FROM tx_line WHERE tx_id = ?', id);
      for (const l of lines) {
        await tx.run('INSERT INTO tx_line (id,tx_id,account_id,amount) VALUES (?,?,?,?)', newId(), id, l.accountId, l.amount);
      }
      await writeAudit(tx, actor, 'tx', id, 'update', {
        before: {
          occurredOn: before.occurredOn,
          type: before.type,
          subType: before.subType,
          categoryId: before.categoryId,
          counterpartyId: before.counterpartyId,
          note: before.note,
          lines: before.lines.map((l) => ({ accountId: l.accountId, amount: l.amount }))
        },
        after: { ...input, subType }
      });
    });
    return this.get(id);
  }

  /**
   * 在调用方的事务内调整一笔「项目入账流水」的金额（仅供项目入账字段的金额变化使用，不对外开放）：
   * - 分录金额改为新值（保持原来的收入/支出方向与账户）；余额由流水推导，随之变化；
   * - 在流水备注末尾追加一行修改记录，保证每次修改都能在记账流水里看到；
   * - 写 tx 审计（含修改前后的金额与原因）。
   * 金额没变时什么都不做并返回 false。
   */
  async adjustAmountWithinTx(tx: Queryable, actor: Actor, id: string, newAmount: number, reason: string): Promise<boolean> {
    if (!Number.isInteger(newAmount) || newAmount <= 0) throw new AppError('金额必须为大于 0 的整数分');
    await tx.get('SELECT id FROM tx WHERE id = ? FOR UPDATE', id);
    const cur = await this.get(id, tx);
    const line = cur.lines[0];
    if (!line || cur.lines.length !== 1) throw new AppError('流水分录异常，无法调整金额', 409, 'TX_LINES_INVALID');
    const oldAmount = Math.abs(line.amount);
    if (oldAmount === newAmount) return false;
    const signed = line.amount < 0 ? -newAmount : newAmount;
    const stamp = nowIso();
    const record = `[${stamp.slice(0, 16).replace('T', ' ')}] 金额由 ${centsText(oldAmount)} 调整为 ${centsText(newAmount)}（${reason}）`;
    const note = cur.note ? `${cur.note}\n${record}` : record;
    await tx.run('UPDATE tx_line SET amount = ? WHERE id = ?', signed, line.id);
    await tx.run('UPDATE tx SET note = ?, updated_at = ?, version = version + 1, device_id = ? WHERE id = ?', note, stamp, actor.id, id);
    await writeAudit(tx, actor, 'tx', id, 'adjust_amount', {
      before: { amount: oldAmount, note: cur.note },
      after: { amount: newAmount, note },
      reason
    });
    return true;
  }

  /**
   * 在调用方的事务内物理删除一笔流水：分录、附件记录、项目入账关联一并删除，写审计（审计保留删除前的内容）。
   * 返回被删除附件在磁盘上的文件名，由调用方在事务提交后清理磁盘文件。
   */
  async removeWithinTx(tx: Queryable, actor: Actor, id: string): Promise<string[]> {
    await tx.get('SELECT id FROM tx WHERE id = ? FOR UPDATE', id);
    const cur = await this.get(id, tx);
    const files = (await tx.all<{ stored_name: string }>('SELECT stored_name FROM tx_attachment WHERE tx_id = ?', id)).map((r) => r.stored_name);
    await tx.run('DELETE FROM project_posting WHERE tx_id = ?', id);
    await tx.run('DELETE FROM tx_attachment WHERE tx_id = ?', id);
    await tx.run('DELETE FROM tx_line WHERE tx_id = ?', id);
    await tx.run('DELETE FROM tx WHERE id = ?', id);
    await writeAudit(tx, actor, 'tx', id, 'delete', {
      occurredOn: cur.occurredOn,
      type: cur.type,
      subType: cur.subType,
      categoryId: cur.categoryId,
      counterpartyId: cur.counterpartyId,
      counterparty: cur.counterparty,
      note: cur.note,
      importBatchId: cur.importBatchId,
      lines: cur.lines.map((l) => ({ accountId: l.accountId, amount: l.amount })),
      attachments: cur.attachments.map((a) => ({ fileName: a.fileName, size: a.size }))
    });
    return files;
  }

  /**
   * 由项目入账生成的流水（有未回退的 project_posting 关联）不能单独编辑/删除：
   * 否则项目的「是/否」标记与账上金额会不一致。需要在项目里把对应字段切回「否」来回退入账。
   * 只用于用户直接操作的入口；项目回退、导入撤销走 removeWithinTx，不受此限制。
   */
  private async assertNotProjectPosting(db: Queryable, id: string): Promise<void> {
    const linked = await db.get('SELECT 1 AS x FROM project_posting WHERE tx_id = ? AND active = 1', id);
    if (linked) {
      throw new AppError(
        '该流水由项目入账自动生成，不能单独编辑或删除。请在项目中把对应字段切换为「否」回退入账',
        409,
        'TX_LINKED_TO_PROJECT'
      );
    }
  }

  /** 删除流水（物理删除）。磁盘上的附件文件在提交后清理（清理失败不影响删除结果）。 */
  async remove(actor: Actor, id: string, expectedVersion: number): Promise<void> {
    const files = await this.db.transaction(async (tx) => {
      const locked = await tx.get('SELECT id FROM tx WHERE id = ? FOR UPDATE', id);
      if (!locked) throw new AppError('交易不存在', 404, 'NOT_FOUND');
      const cur = await tx.get<{ version: number }>('SELECT version FROM tx WHERE id = ?', id);
      assertVersion(cur!.version, expectedVersion, '流水');
      await this.assertNotProjectPosting(tx, id);
      await raceWindow(); // 测试用：检查已通过、尚未删除
      return this.removeWithinTx(tx, actor, id);
    });
    await this.deleteFiles(files);
  }

  /** 清理存储里的文件（事务提交后调用）：尽力而为，失败只记日志，不影响已提交的删除结果 */
  async deleteFiles(storedNames: string[]): Promise<void> {
    if (!this.store) return;
    for (const f of storedNames) {
      try {
        await this.store.delete(f);
      } catch (e) {
        console.error(`[attachments] 清理文件失败（已忽略，可稍后人工清理）: ${f}`, e);
      }
    }
  }

  private async hydrate(db: Queryable, rows: TxRow[]): Promise<Transaction[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const lineRows = await db.all<LineRow>(
      `SELECT l.*, a.name AS account_name FROM tx_line l JOIN account a ON a.id = l.account_id
       WHERE l.tx_id = ANY(?)`,
      ids
    );
    const byTx = new Map<string, TransactionLine[]>();
    for (const l of lineRows) {
      const arr = byTx.get(l.tx_id) ?? [];
      arr.push({ id: l.id, accountId: l.account_id, accountName: l.account_name, amount: l.amount });
      byTx.set(l.tx_id, arr);
    }
    const attachmentRows = await db.all<Parameters<typeof toAttachment>[0]>(
      'SELECT * FROM tx_attachment WHERE tx_id = ANY(?) AND deleted_at IS NULL ORDER BY created_at, seq',
      ids
    );
    const attachmentsByTx = new Map<string, TransactionAttachment[]>();
    for (const a of attachmentRows) {
      const arr = attachmentsByTx.get(a.tx_id) ?? [];
      arr.push(toAttachment(a));
      attachmentsByTx.set(a.tx_id, arr);
    }
    const linkedRows = await db.all<{ tx_id: string }>('SELECT DISTINCT tx_id FROM project_posting WHERE active = 1 AND tx_id = ANY(?)', ids);
    const linked = new Set(linkedRows.map((r) => r.tx_id));
    return rows.map((r) => ({
      id: r.id,
      occurredOn: r.occurred_on,
      type: r.type,
      subType: r.sub_type,
      summary: r.summary,
      categoryId: r.category_id,
      categoryName: r.category_name,
      counterpartyId: r.counterparty_id,
      counterparty: r.counterparty,
      note: r.note,
      importBatchId: r.import_batch_id,
      linkedToProject: linked.has(r.id),
      lines: byTx.get(r.id) ?? [],
      attachments: attachmentsByTx.get(r.id) ?? [],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      version: r.version
    }));
  }
}
