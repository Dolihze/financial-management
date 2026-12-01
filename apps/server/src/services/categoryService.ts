import type { Category } from '@fm/shared';
import type { Actor } from '../auth/actor';
import type { Db } from '../db/database';
import { AppError, assertUpdated, assertVersion, newId, nowIso } from '../utils';
import { writeAudit } from './audit';

interface CategoryRow {
  id: string;
  name: string;
  kind: 'income' | 'expense';
  parent_id: string | null;
  builtin: number;
  version: number;
  usage?: number;
}

const toCategory = (r: CategoryRow): Category => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  parentId: r.parent_id,
  builtin: r.builtin === 1,
  version: r.version,
  ...(r.usage !== undefined ? { usageCount: r.usage } : {})
});

/** 内置收入分类「项目收入」：未结算项目归入合同（结算）入账时使用 */
export const PROJECT_INCOME_CATEGORY_NAME = '项目收入';

/**
 * 默认分类（均为内置，不可编辑/删除），其余由用户自行新增。
 * 数组顺序即展示顺序（写入 sort_order，从 1 起）；兜底分类「其他收入/其他支出」固定放在各自内置分类的最后。
 * 已有的库在 seedDefaults 之后新增的内置分类，由迁移补写（v7：人情往来、家庭支出），两处顺序要保持一致。
 */
const DEFAULT_CATEGORIES: Array<{ kind: 'income' | 'expense'; names: string[] }> = [
  { kind: 'income', names: [PROJECT_INCOME_CATEGORY_NAME, '其他收入'] },
  {
    kind: 'expense',
    names: [
      '工资薪酬', '社保', '差旅费', '房租水电', '经营费', '员工报销', '企信支付下家分包费', '企信支付陈沛', '车辆',
      '人情往来', '家庭支出', '其他支出'
    ]
  }
];

/** 删除自定义分类时，已使用它的流水改挂到该类型的兜底分类 */
export const FALLBACK_CATEGORY_NAME: Record<'income' | 'expense', string> = {
  income: '其他收入',
  expense: '其他支出'
};

const COLUMNS = 'id,name,kind,parent_id,builtin,version';

export class CategoryService {
  constructor(private readonly db: Db) {}

  /** 首次启动时写入默认分类 */
  async seedDefaults(): Promise<void> {
    const count = (await this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM category'))!.c;
    if (count > 0) return;
    await this.db.transaction(async (tx) => {
      for (const group of DEFAULT_CATEGORIES) {
        for (const [i, name] of group.names.entries()) {
          await tx.run(
            'INSERT INTO category (id,name,kind,parent_id,created_at,builtin,sort_order) VALUES (?,?,?,NULL,?,?,?)',
            newId(), name, group.kind, nowIso(), 1, i + 1
          );
        }
      }
    });
  }

  /** 列出可选分类（已归档的不返回） */
  async list(): Promise<Category[]> {
    const rows = await this.db.all<CategoryRow>(
      `SELECT c.id,c.name,c.kind,c.parent_id,c.builtin,c.version,
              (SELECT COUNT(*) FROM tx t WHERE t.category_id = c.id) AS usage
       FROM category c WHERE c.archived = 0 ORDER BY c.kind, c.builtin DESC, c.sort_order ASC, c.created_at DESC, c.seq DESC`
    );
    return rows.map(toCategory);
  }

  async create(actor: Actor, input: { name: string; kind: 'income' | 'expense'; parentId?: string | null }): Promise<Category> {
    const name = input.name.trim();
    await this.assertNameFree(input.kind, name);
    const id = newId();
    await this.db.transaction(async (tx) => {
      await tx.run('INSERT INTO category (id,name,kind,parent_id,created_at) VALUES (?,?,?,?,?)', id, name, input.kind, input.parentId ?? null, nowIso());
      await writeAudit(tx, actor, 'category', id, 'create', { name, kind: input.kind });
    });
    return this.get(id);
  }

  /** 取一个可操作（未归档、非内置）的分类 */
  private async getEditable(id: string, action: '编辑' | '删除'): Promise<Category> {
    const row = await this.db.get<CategoryRow & { archived: number }>(`SELECT ${COLUMNS}, archived FROM category WHERE id = ?`, id);
    if (!row || row.archived === 1) throw new AppError('分类不存在', 404, 'NOT_FOUND');
    if (row.builtin === 1) throw new AppError(`内置分类不可${action}`, 403, 'BUILTIN_READONLY');
    return toCategory(row);
  }

  /** 该分类被多少笔流水使用（含已作废，因为删除会一并改挂） */
  async usageCount(id: string): Promise<number> {
    return (await this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM tx WHERE category_id = ?', id))!.c;
  }

  /**
   * 删除分类（归档式，不物理删除）：已使用该分类的流水改挂到同类型的内置兜底分类（收入=「其他收入」），
   * 然后把分类归档；写审计。返回被改挂的流水数。内置分类不可删除。
   */
  async remove(actor: Actor, id: string, expectedVersion: number): Promise<{ movedTransactions: number }> {
    const cur = await this.getEditable(id, '删除');
    assertVersion(cur.version, expectedVersion, '分类');
    const fallback = await this.db.get<{ id: string }>(
      'SELECT id FROM category WHERE kind = ? AND name = ? AND builtin = 1 AND archived = 0',
      cur.kind, FALLBACK_CATEGORY_NAME[cur.kind]
    );
    const used = await this.usageCount(id);
    if (used > 0 && !fallback) throw new AppError('缺少兜底分类，无法删除已被使用的分类', 409, 'NO_FALLBACK');
    await this.db.transaction(async (tx) => {
      if (used > 0) {
        await tx.run('UPDATE tx SET category_id = ?, updated_at = ?, version = version + 1 WHERE category_id = ?', fallback!.id, nowIso(), id);
      }
      const { changes } = await tx.run('UPDATE category SET archived = 1, version = version + 1 WHERE id = ? AND version = ?', id, expectedVersion);
      assertUpdated(changes, '分类');
      await writeAudit(tx, actor, 'category', id, 'delete', {
        name: cur.name,
        movedTransactions: used,
        movedTo: used > 0 ? fallback!.id : null
      });
    });
    return { movedTransactions: used };
  }

  /** 重命名分类；内置分类不可编辑 */
  async update(actor: Actor, id: string, input: { name: string }, expectedVersion: number): Promise<Category> {
    const cur = await this.getEditable(id, '编辑');
    assertVersion(cur.version, expectedVersion, '分类');
    const name = input.name.trim();
    if (name !== cur.name) await this.assertNameFree(cur.kind, name);
    await this.db.transaction(async (tx) => {
      const { changes } = await tx.run('UPDATE category SET name = ?, version = version + 1 WHERE id = ? AND version = ?', name, id, expectedVersion);
      assertUpdated(changes, '分类');
      await writeAudit(tx, actor, 'category', id, 'update', { from: cur.name, to: name });
    });
    return this.get(id);
  }

  async get(id: string): Promise<Category> {
    const row = await this.db.get<CategoryRow>(`SELECT ${COLUMNS} FROM category WHERE id = ?`, id);
    if (!row) throw new AppError('分类不存在', 404, 'NOT_FOUND');
    return toCategory(row);
  }

  async findByName(kind: 'income' | 'expense', name: string): Promise<Category | undefined> {
    const row = await this.db.get<CategoryRow>(`SELECT ${COLUMNS} FROM category WHERE kind = ? AND name = ? AND archived = 0`, kind, name);
    return row ? toCategory(row) : undefined;
  }

  private async assertNameFree(kind: 'income' | 'expense', name: string): Promise<void> {
    if (!name) throw new AppError('分类名称不能为空');
    const dup = await this.db.get<{ archived: number }>('SELECT archived FROM category WHERE kind = ? AND name = ?', kind, name);
    if (dup) {
      throw new AppError(dup.archived ? `分类名称已被历史分类占用: ${name}，请换一个名称` : `分类已存在: ${name}`, 409, 'DUPLICATE');
    }
  }
}
