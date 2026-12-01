import type { Account, AccountType, ActiveAccountType } from '@fm/shared';
import type { Actor } from '../auth/actor';
import type { Db, Queryable } from '../db/database';
import { raceWindow } from '../testing/hooks';
import { AppError, assertUpdated, assertVersion, newId, nowIso } from '../utils';
import { writeAudit } from './audit';

interface AccountRow {
  id: string;
  name: string;
  type: AccountType;
  currency: string;
  opening_balance: number;
  bank_name: string;
  account_no: string;
  opened_on: string;
  /** 早于新建日期的流水净额（分，流入为正） */
  pre_open_net: number;
  balance: number;
  note: string;
  archived: number;
  created_at: string;
  updated_at: string;
  version: number;
}

/**
 * 余额口径（均由流水实时推导，不单独存储）：
 * - 期初余额 = opening_balance 列（建账时用户输入的数字，不可修改、不会被流水改写）；
 * - pre_open_net = 早于新建日期（opened_on，不含当天）的流水净额；
 * - 未入账金额 = 期初余额 − pre_open_net（历史收入已经入账，会减少它；历史支出会增加它；只读，允许为负）；
 * - 当前余额 = 期初余额 + 新建日期当天及之后的流水之和，早于新建日期的流水不影响它。
 */
const ACCOUNT_SELECT = `
  SELECT a.*,
         COALESCE((
           SELECT SUM(l.amount) FROM tx_line l JOIN tx t ON t.id = l.tx_id
           WHERE l.account_id = a.id AND t.occurred_on < a.opened_on
         ), 0) AS pre_open_net,
         a.opening_balance + COALESCE((
           SELECT SUM(l.amount) FROM tx_line l JOIN tx t ON t.id = l.tx_id
           WHERE l.account_id = a.id AND t.occurred_on >= a.opened_on
         ), 0) AS balance
  FROM account a
`;

const toAccount = (r: AccountRow): Account => ({
  id: r.id,
  name: r.name,
  type: r.type,
  currency: r.currency,
  openingBalance: r.opening_balance,
  unpostedAmount: r.opening_balance - r.pre_open_net,
  openedOn: r.opened_on,
  bankName: r.bank_name,
  accountNo: r.account_no,
  balance: r.balance,
  note: r.note,
  archived: r.archived === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  version: r.version
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 服务器本地日期 YYYY-MM-DD（不能用 toISOString：UTC 与本地时区会差一天） */
export function localToday(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export interface CreateAccountInput {
  name: string;
  type: ActiveAccountType;
  /** 期初余额（分）：建账时输入，之后不可修改 */
  openingBalance?: number;
  /** 新建日期 YYYY-MM-DD；缺省为今天。早于该日期的流水只调整未入账金额，不影响当前余额 */
  openedOn?: string;
  currency?: string;
  note?: string;
  /** 开户银行、银行卡号：仅银行账户有效，其他类型会被忽略（存空串） */
  bankName?: string;
  accountNo?: string;
}

export class AccountService {
  constructor(private readonly db: Db) {}

  async list(includeArchived = false): Promise<Account[]> {
    const where = includeArchived ? '' : 'WHERE a.archived = 0';
    const rows = await this.db.all<AccountRow>(`${ACCOUNT_SELECT} ${where} ORDER BY a.created_at, a.seq`);
    return rows.map(toAccount);
  }

  async get(id: string, db: Queryable = this.db): Promise<Account> {
    const row = await db.get<AccountRow>(`${ACCOUNT_SELECT} WHERE a.id = ?`, id);
    if (!row) throw new AppError('账户不存在', 404, 'NOT_FOUND');
    return toAccount(row);
  }

  async create(actor: Actor, input: CreateAccountInput): Promise<Account> {
    const dup = await this.db.get('SELECT 1 AS x FROM account WHERE name = ? AND archived = 0', input.name);
    if (dup) throw new AppError(`账户名称已存在: ${input.name}`, 409, 'DUPLICATE');
    const id = newId();
    const now = nowIso();
    const isBank = input.type === 'bank';
    const bankName = isBank ? (input.bankName ?? '') : '';
    const accountNo = isBank ? (input.accountNo ?? '') : '';
    if (isBank && (!bankName || !accountNo)) {
      throw new AppError('银行账户必须填写开户银行和银行卡号', 400, 'VALIDATION');
    }
    const openedOn = input.openedOn ?? localToday();
    if (!DATE_RE.test(openedOn)) throw new AppError('新建日期格式应为 YYYY-MM-DD', 400, 'VALIDATION');
    await this.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO account (id,name,type,currency,opening_balance,opened_on,bank_name,account_no,note,archived,created_at,updated_at,device_id)
         VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?)`,
        id, input.name, input.type, input.currency ?? 'CNY', input.openingBalance ?? 0, openedOn,
        bankName, accountNo, input.note ?? '', now, now, actor.id
      );
      await writeAudit(tx, actor, 'account', id, 'create', { ...input, openedOn, bankName, accountNo });
    });
    return this.get(id);
  }

  /**
   * 编辑账户。期初余额与新建日期都不可修改：前者是建账时的固定数字，后者决定哪些流水计入当前余额，
   * 事后改会让历史余额口径漂移（路由层已拒绝带这两个字段的请求）。
   */
  async update(
    actor: Actor,
    id: string,
    patch: Partial<Pick<CreateAccountInput, 'name' | 'note' | 'type' | 'bankName' | 'accountNo'>>,
    expectedVersion: number
  ): Promise<Account> {
    const current = await this.get(id);
    assertVersion(current.version, expectedVersion, '账户');
    if (current.archived) throw new AppError('账户已归档，不能修改', 409, 'ARCHIVED');
    const name = patch.name ?? current.name;
    const type = patch.type ?? current.type;
    if (name !== current.name) {
      const dup = await this.db.get('SELECT 1 AS x FROM account WHERE name = ? AND archived = 0 AND id <> ?', name, id);
      if (dup) throw new AppError(`账户名称已存在: ${name}`, 409, 'DUPLICATE');
    }
    // 开户银行 / 卡号仅银行账户有效；非银行账户一律存空串
    const isBank = type === 'bank';
    const bankName = isBank ? (patch.bankName ?? current.bankName) : '';
    const accountNo = isBank ? (patch.accountNo ?? current.accountNo) : '';
    if (isBank && (!bankName || !accountNo)) {
      throw new AppError('银行账户必须填写开户银行和银行卡号', 400, 'VALIDATION');
    }
    await this.db.transaction(async (tx) => {
      // 带 version 条件的更新：并发修改时后到者影响 0 行 -> 409 VERSION_CONFLICT
      const { changes } = await tx.run(
        `UPDATE account SET name = ?, type = ?, bank_name = ?, account_no = ?, note = ?, updated_at = ?, version = version + 1, device_id = ?
         WHERE id = ? AND version = ?`,
        name, type, bankName, accountNo, patch.note ?? current.note, nowIso(), actor.id, id, expectedVersion
      );
      assertUpdated(changes, '账户');
      await writeAudit(tx, actor, 'account', id, 'update', {
        ...patch,
        before: {
          name: current.name,
          type: current.type,
          bankName: current.bankName,
          accountNo: current.accountNo,
          note: current.note
        }
      });
    });
    return this.get(id);
  }

  /** 账户不物理删除，只归档；余额不为 0 时禁止归档，避免钱"消失" */
  async archive(actor: Actor, id: string, expectedVersion: number): Promise<Account> {
    await this.get(id); // 不存在 -> 404
    await this.db.transaction(async (tx) => {
      // 先锁住账户行（与记账时对账户的 FOR SHARE 互斥），再在同一事务里读余额并归档：
      // 否则「读到余额为 0 → 别人同时记了一笔 → 仍然归档」会得到一个已归档却有余额的账户。
      await tx.get('SELECT id FROM account WHERE id = ? FOR UPDATE', id);
      const acc = await this.get(id, tx);
      assertVersion(acc.version, expectedVersion, '账户');
      if (acc.balance !== 0) throw new AppError('账户余额不为 0，不能归档', 409, 'BALANCE_NOT_ZERO');
      await raceWindow(); // 测试用：余额已检查、尚未归档
      const { changes } = await tx.run(
        'UPDATE account SET archived = 1, updated_at = ?, version = version + 1, device_id = ? WHERE id = ? AND version = ?',
        nowIso(), actor.id, id, expectedVersion
      );
      assertUpdated(changes, '账户');
      await writeAudit(tx, actor, 'account', id, 'archive');
    });
    return this.get(id);
  }
}
