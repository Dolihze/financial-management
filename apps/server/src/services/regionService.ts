import { PROJECT_AREAS, type ProjectArea, type Region } from '@fm/shared';
import type { Actor } from '../auth/actor';
import type { Db } from '../db/database';
import { AppError, newId, nowIso } from '../utils';
import { writeAudit } from './audit';

interface Row {
  id: string;
  area: ProjectArea;
  name: string;
  usage?: number;
}

const toRegion = (r: Row): Region => ({
  id: r.id,
  area: r.area,
  name: r.name,
  ...(r.usage !== undefined ? { usageCount: r.usage } : {})
});

/**
 * 地市字典（区域管理）。
 * - 区域本身固定为 PROJECT_AREAS，这里只按区域维护地市名称。
 * - project.region 仍存名称文本（不加外键）：重命名时同步更新同区域下使用该名称的项目；
 *   删除是归档式，不影响已有项目上的地市文本，只是下拉里不再提供。
 * - 新增时若同区域已有同名但被归档的地市，直接恢复它。
 */
export class RegionService {
  constructor(private readonly db: Db) {}

  async list(area?: ProjectArea): Promise<Region[]> {
    const rows = await this.db.all<Row>(
      `SELECT r.id, r.area, r.name,
              (SELECT COUNT(*) FROM project p WHERE p.archived = 0 AND p.area = r.area AND p.region = r.name) AS usage
       FROM region r WHERE r.archived = 0 ${area ? 'AND r.area = ?' : ''}
       ORDER BY r.area, r.name`,
      ...(area ? [area] : [])
    );
    const order = (a: ProjectArea) => PROJECT_AREAS.indexOf(a);
    return rows.map(toRegion).sort((a, b) => order(a.area) - order(b.area) || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }

  async get(id: string): Promise<Region> {
    const row = await this.db.get<Row>('SELECT id, area, name FROM region WHERE id = ? AND archived = 0', id);
    if (!row) throw new AppError('地市不存在', 404, 'NOT_FOUND');
    return toRegion(row);
  }

  async create(actor: Actor, input: { area: ProjectArea; name: string }): Promise<Region> {
    const name = input.name.trim();
    if (!name) throw new AppError('地市名称不能为空', 400, 'VALIDATION');
    const dup = await this.db.get<{ id: string; archived: number }>('SELECT id, archived FROM region WHERE area = ? AND name = ?', input.area, name);
    if (dup && !dup.archived) throw new AppError(`${input.area}下已有地市「${name}」`, 409, 'DUPLICATE');
    const id = dup?.id ?? newId();
    await this.db.transaction(async (tx) => {
      if (dup) {
        await tx.run('UPDATE region SET archived = 0 WHERE id = ?', id);
        await writeAudit(tx, actor, 'region', id, 'restore', { area: input.area, name });
      } else {
        await tx.run('INSERT INTO region (id,area,name,archived,created_at) VALUES (?,?,?,0,?)', id, input.area, name, nowIso());
        await writeAudit(tx, actor, 'region', id, 'create', { area: input.area, name });
      }
    });
    return this.get(id);
  }

  /** 重命名；同步更新同区域下使用旧名称的项目（含已归档项目，保持历史数据一致） */
  async update(actor: Actor, id: string, input: { name: string }): Promise<Region & { updatedProjects: number }> {
    const cur = await this.get(id);
    const name = input.name.trim();
    if (!name) throw new AppError('地市名称不能为空', 400, 'VALIDATION');
    let updatedProjects = 0;
    if (name !== cur.name) {
      const dup = await this.db.get<{ archived: number }>('SELECT archived FROM region WHERE area = ? AND name = ?', cur.area, name);
      if (dup) {
        throw new AppError(
          dup.archived ? `名称已被已删除的地市占用: ${name}，请直接新增该名称或换一个名称` : `${cur.area}下已有地市「${name}」`,
          409,
          'DUPLICATE'
        );
      }
      updatedProjects = await this.db.transaction(async (tx) => {
        await tx.run('UPDATE region SET name = ? WHERE id = ?', name, id);
        const { changes } = await tx.run('UPDATE project SET region = ?, updated_at = ?, version = version + 1, device_id = ? WHERE area = ? AND region = ?', name, nowIso(), actor.id, cur.area, cur.name);
        await writeAudit(tx, actor, 'region', id, 'update', { area: cur.area, from: cur.name, to: name, updatedProjects: changes });
        return changes;
      });
    }
    return { ...(await this.get(id)), updatedProjects };
  }

  /** 归档式删除：项目上已有的地市文本不变 */
  async remove(actor: Actor, id: string): Promise<{ usedByProjects: number }> {
    const cur = await this.get(id);
    const used = (await this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM project WHERE archived = 0 AND area = ? AND region = ?', cur.area, cur.name))!.n;
    await this.db.transaction(async (tx) => {
      await tx.run('UPDATE region SET archived = 1 WHERE id = ?', id);
      await writeAudit(tx, actor, 'region', id, 'delete', { area: cur.area, name: cur.name, usedByProjects: used });
    });
    return { usedByProjects: used };
  }
}
