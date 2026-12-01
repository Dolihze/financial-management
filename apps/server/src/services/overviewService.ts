import type { BorrowSummary, OverviewSummary, PeriodSummary } from '@fm/shared';
import type { Db } from '../db/database';
import { AccountService } from './accountService';

/** 某个月（YYYY-MM）的日期区间 [起, 止)：用区间条件代替 substr(occurred_on,1,7)，让 occurred_on 的索引可用 */
function monthRange(month: string): { start: string; next: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  const pad = (n: number) => String(n).padStart(2, '0');
  return { start: `${y}-${pad(m)}-01`, next: `${nextY}-${pad(nextM)}-01` };
}

export class OverviewService {
  private readonly accounts: AccountService;

  constructor(
    private readonly db: Db,
    deviceId: string
  ) {
    this.accounts = new AccountService(db, deviceId);
  }

  /** 公司账目总览：现有金额、各账户余额、借款/贷款累计、本月收支、近 6 个月趋势、本月支出分类 */
  async summary(today = new Date()): Promise<OverviewSummary> {
    const accounts = await this.accounts.list();
    const totalBalance = accounts.reduce((s, a) => s + a.balance, 0);

    const month = today.toISOString().slice(0, 7); // YYYY-MM
    const { start, next } = monthRange(month);
    const monthRow = (await this.db.get<{ income: number; expense: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN t.type='income'  THEN l.amount END), 0) AS income,
         COALESCE(SUM(CASE WHEN t.type='expense' THEN -l.amount END), 0) AS expense
       FROM tx t JOIN tx_line l ON l.tx_id = t.id
       WHERE t.occurred_on >= ? AND t.occurred_on < ?`,
      start, next
    ))!;

    const trendRows = await this.db.all<{ month: string; income: number; expense: number }>(
      `SELECT substr(t.occurred_on,1,7) AS month,
              COALESCE(SUM(CASE WHEN t.type='income'  THEN l.amount END), 0) AS income,
              COALESCE(SUM(CASE WHEN t.type='expense' THEN -l.amount END), 0) AS expense
       FROM tx t JOIN tx_line l ON l.tx_id = t.id
       WHERE t.type IN ('income','expense')
       GROUP BY substr(t.occurred_on,1,7) ORDER BY substr(t.occurred_on,1,7) DESC LIMIT 6`
    );

    const byCategory = await this.db.all<OverviewSummary['expenseByCategory'][number]>(
      `SELECT t.category_id AS "categoryId", COALESCE(c.name,'未分类') AS "categoryName", SUM(-l.amount) AS amount
       FROM tx t JOIN tx_line l ON l.tx_id = t.id LEFT JOIN category c ON c.id = t.category_id
       WHERE t.type='expense' AND t.occurred_on >= ? AND t.occurred_on < ?
       GROUP BY t.category_id, c.name ORDER BY SUM(-l.amount) DESC, COALESCE(c.name,'未分类') COLLATE "C"`,
      start, next
    );

    return {
      totalBalance,
      accounts: accounts.map((a) => ({ id: a.id, name: a.name, type: a.type, balance: a.balance })),
      monthIncome: monthRow.income,
      monthExpense: monthRow.expense,
      trend: trendRows.reverse(),
      expenseByCategory: byCategory,
      borrow: await this.debtSummary('borrow'),
      loan: await this.debtSummary('loan')
    };
  }

  /**
   * 借款 / 贷款统计（两者分开，互不抵消）：按往来单位汇总「未还余额」，全部时间累计，不受时间段影响。
   * - 借款 = 企信借给别人钱(出账) − 别人还企信钱(入账) = -SUM(分录)，即别人欠企信的；
   * - 贷款 = 贷款(入账) − 还贷(出账) = SUM(分录)，即企信欠别人的。
   * 余额为 0 的往来单位不展示；还多了则为负数。
   */
  async debtSummary(type: 'borrow' | 'loan'): Promise<BorrowSummary> {
    const net = type === 'borrow' ? 'SUM(-l.amount)' : 'SUM(l.amount)';
    const nameExpr = "CASE WHEN TRIM(t.counterparty) = '' THEN '未填写' ELSE TRIM(t.counterparty) END";
    const rows = await this.db.all<{ name: string; balance: number }>(
      `SELECT ${nameExpr} AS name, ${net} AS balance
       FROM tx t JOIN tx_line l ON l.tx_id = t.id
       WHERE t.type = ?
       GROUP BY ${nameExpr} HAVING ${net} <> 0 ORDER BY ${net} DESC, ${nameExpr} COLLATE "C"`,
      type
    );
    const items = rows.map((r) => ({ name: r.name, amount: r.balance }));
    return { total: items.reduce((s, r) => s + r.amount, 0), items };
  }

  /**
   * 指定时间段（含首尾日期，缺省一端表示不限）内的收入/支出统计与去向明细。
   * 只统计收入/支出；借款/贷款是资金往来，不计入。
   */
  async periodSummary(range: { from?: string; to?: string } = {}): Promise<PeriodSummary> {
    const where = ["t.type IN ('income','expense')"];
    const params: string[] = [];
    if (range.from) {
      where.push('t.occurred_on >= ?');
      params.push(range.from);
    }
    if (range.to) {
      where.push('t.occurred_on <= ?');
      params.push(range.to);
    }
    const whereSql = where.join(' AND ');

    const total = (await this.db.get<{ income: number; expense: number; count: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN t.type='income'  THEN l.amount END), 0) AS income,
         COALESCE(SUM(CASE WHEN t.type='expense' THEN -l.amount END), 0) AS expense,
         COUNT(DISTINCT t.id) AS count
       FROM tx t JOIN tx_line l ON l.tx_id = t.id WHERE ${whereSql}`,
      ...params
    ))!;

    const byCategory = (type: 'income' | 'expense') => {
      const sum = type === 'income' ? 'SUM(l.amount)' : 'SUM(-l.amount)';
      return this.db.all<PeriodSummary['expenseByCategory'][number]>(
        `SELECT t.category_id AS "categoryId", COALESCE(c.name,'未分类') AS "categoryName",
                ${sum} AS amount, COUNT(DISTINCT t.id) AS count
         FROM tx t JOIN tx_line l ON l.tx_id = t.id LEFT JOIN category c ON c.id = t.category_id
         WHERE ${whereSql} AND t.type = ?
         GROUP BY t.category_id, c.name ORDER BY ${sum} DESC, COALESCE(c.name,'未分类') COLLATE "C"`,
        ...params, type
      );
    };

    const byCounterparty = (type: 'income' | 'expense') => {
      const sum = type === 'income' ? 'SUM(l.amount)' : 'SUM(-l.amount)';
      const nameExpr = "CASE WHEN TRIM(t.counterparty) = '' THEN '未填写' ELSE TRIM(t.counterparty) END";
      return this.db.all<PeriodSummary['expenseByCounterparty'][number]>(
        `SELECT ${nameExpr} AS name, ${sum} AS amount, COUNT(DISTINCT t.id) AS count
         FROM tx t JOIN tx_line l ON l.tx_id = t.id
         WHERE ${whereSql} AND t.type = ?
         GROUP BY ${nameExpr} ORDER BY ${sum} DESC, ${nameExpr} COLLATE "C"`,
        ...params, type
      );
    };

    return {
      from: range.from ?? null,
      to: range.to ?? null,
      income: total.income,
      expense: total.expense,
      profit: total.income - total.expense,
      count: total.count,
      expenseByCategory: await byCategory('expense'),
      incomeByCategory: await byCategory('income'),
      expenseByCounterparty: await byCounterparty('expense'),
      incomeByCounterparty: await byCounterparty('income')
    };
  }
  /**
   * 对账校验：每笔交易必须恰有一条分录，且方向与类型（借款/贷款看子类型）一致
   * （收入/贷款/别人还企信钱为流入 > 0，支出/企信借给别人钱/还贷为流出 < 0），否则说明数据被破坏。
   * 子类型为空的历史借款按借出、贷款按借入处理（兜底）。
   */
  async integrityCheck(): Promise<{ ok: boolean; brokenTransactions: string[] }> {
    const rows = await this.db.all<{ id: string }>(
      `SELECT t.id FROM tx t LEFT JOIN tx_line l ON l.tx_id = t.id
       GROUP BY t.id
       HAVING COUNT(l.id) <> 1
           OR (t.type = 'income' AND SUM(l.amount) <= 0)
           OR (t.type = 'expense' AND SUM(l.amount) >= 0)
           OR (t.type = 'borrow' AND COALESCE(t.sub_type,'lend') = 'lend'     AND SUM(l.amount) >= 0)
           OR (t.type = 'borrow' AND COALESCE(t.sub_type,'lend') = 'repay_in' AND SUM(l.amount) <= 0)
           OR (t.type = 'loan'   AND COALESCE(t.sub_type,'loan') = 'loan'      AND SUM(l.amount) <= 0)
           OR (t.type = 'loan'   AND COALESCE(t.sub_type,'loan') = 'repay_out' AND SUM(l.amount) >= 0)`
    );
    return { ok: rows.length === 0, brokenTransactions: rows.map((r) => r.id) };
  }
}
