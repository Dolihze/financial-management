import type { Counterparty } from '@fm/shared';
import type { Actor } from '../auth/actor';
import type { Db } from '../db/database';
import { AppError, assertUpdated, assertVersion, newId, nowIso } from '../utils';
import { writeAudit } from './audit';

interface Row {
  id: string;
  name: string;
  builtin: number;
  version: number;
  usage?: number;
}

const toCounterparty = (r: Row): Counterparty => ({
  id: r.id,
  name: r.name,
  builtin: r.builtin === 1,
  version: r.version,
  ...(r.usage !== undefined ? { usageCount: r.usage } : {})
});

/**
 * 往来单位主数据。
 * - tx.counterparty_id 关联主数据；tx.counterparty 保留为名称快照（用于搜索/展示/导入去重）。
 * - 重命名：同步更新关联流水的名称快照。
 * - 删除：归档式（不物理删除），关联流水的 counterparty_id 置空，但名称快照保留。
 * - 内置单位（builtin=1：上海院、王荣霞、博越、锐辰、陈沛，由迁移 v1 写入）：不可编辑/删除，列表排在最前。
 */
export class CounterpartyService {
  constructor(private readonly db: Db) {}

  async list(): Promise<Counterparty[]> {
    const rows = await this.db.all<Row>(
      `SELECT c.id, c.name, c.builtin, c.version, (SELECT COUNT(*) FROM tx t WHERE t.counterparty_id = c.id) AS usage
       FROM counterparty c WHERE c.archived = 0
       ORDER BY c.builtin DESC, c.sort_order ASC, c.created_at DESC, c.seq DESC`
    );
    return rows.map(toCounterparty);
  }

  async get(id: string): Promise<Counterparty> {
    const row = await this.db.get<Row>('SELECT id, name, builtin, version FROM counterparty WHERE id = ? AND archived = 0', id);
    if (!row) throw new AppError('往来单位不存在', 404, 'NOT_FOUND');
    return toCounterparty(row);
  }

  /** 按名称取可用的往来单位（导入用） */
  async findByName(name: string): Promise<Counterparty | undefined> {
    const row = await this.db.get<Row>('SELECT id, name, builtin, version FROM counterparty WHERE name = ? AND archived = 0', name);
    return row ? toCounterparty(row) : undefined;
  }

  async create(actor: Actor, input: { name: string }): Promise<Counterparty> {
    const name = input.name.trim();
    await this.assertNameFree(name);
    const id = newId();
    await this.db.transaction(async (tx) => {
      await tx.run('INSERT INTO counterparty (id,name,created_at) VALUES (?,?,?)', id, name, nowIso());
      await writeAudit(tx, actor, 'counterparty', id, 'create', { name });
    });
    return this.get(id);
  }

  async update(actor: Actor, id: string, input: { name: string }, expectedVersion: number): Promise<Counterparty> {
    const cur = await this.getEditable(id, '编辑');
    assertVersion(cur.version, expectedVersion, '往来单位');
    const name = input.name.trim();
    if (name !== cur.name) await this.assertNameFree(name);
    await this.db.transaction(async (tx) => {
      const { changes: updated } = await tx.run('UPDATE counterparty SET name = ?, version = version + 1 WHERE id = ? AND version = ?', name, id, expectedVersion);
      assertUpdated(updated, '往来单位');
      await tx.run('UPDATE tx SET counterparty = ?, updated_at = ?, version = version + 1 WHERE counterparty_id = ?', name, nowIso(), id);
      await writeAudit(tx, actor, 'counterparty', id, 'update', { from: cur.name, to: name });
    });
    return this.get(id);
  }

  /** 归档式删除；返回被解除关联的流水数 */
  async remove(actor: Actor, id: string, expectedVersion: number): Promise<{ unlinkedTransactions: number }> {
    const cur = await this.getEditable(id, '删除');
    assertVersion(cur.version, expectedVersion, '往来单位');
    const unlinked = await this.db.transaction(async (tx) => {
      const { changes } = await tx.run(
        'UPDATE tx SET counterparty_id = NULL, updated_at = ?, version = version + 1 WHERE counterparty_id = ?',
        nowIso(), id
      );
      const { changes: archived } = await tx.run('UPDATE counterparty SET archived = 1, version = version + 1 WHERE id = ? AND version = ?', id, expectedVersion);
      assertUpdated(archived, '往来单位');
      await writeAudit(tx, actor, 'counterparty', id, 'delete', { name: cur.name, unlinkedTransactions: changes });
      return changes;
    });
    return { unlinkedTransactions: unlinked };
  }

  /** 取一个可操作（未归档、非内置）的往来单位 */
  private async getEditable(id: string, action: '编辑' | '删除'): Promise<Counterparty> {
    const cur = await this.get(id);
    if (cur.builtin) throw new AppError(`内置往来单位不可${action}`, 403, 'BUILTIN_READONLY');
    return cur;
  }

  private async assertNameFree(name: string): Promise<void> {
    if (!name) throw new AppError('往来单位名称不能为空');
    const dup = await this.db.get<{ archived: number }>('SELECT archived FROM counterparty WHERE name = ?', name);
    if (dup) {
      throw new AppError(
        dup.archived ? `名称已被历史往来单位占用: ${name}，请换一个名称` : `往来单位已存在: ${name}`,
        409,
        'DUPLICATE'
      );
    }
  }
}
