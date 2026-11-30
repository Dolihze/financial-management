import { PROJECT_AREAS, type ProjectArea, type Region } from '@fm/shared';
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
  constructor(
    private readonly db: Db,
    private readonly deviceId = 'local'
  ) {}

  list(area?: ProjectArea): Region[] {
    const rows = this.db
      .prepare(
        `SELECT r.id, r.area, r.name,
                (SELECT COUNT(*) FROM project p WHERE p.archived = 0 AND p.area = r.area AND p.region = r.name) AS usage
         FROM region r WHERE r.archived = 0 ${area ? 'AND r.area = ?' : ''}
         ORDER BY r.area, r.name`
      )
      .all(...(area ? [area] : [])) as Row[];
    const order = (a: ProjectArea) => PROJECT_AREAS.indexOf(a);
    return rows.map(toRegion).sort((a, b) => order(a.area) - order(b.area) || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }

  get(id: string): Region {
    const row = this.db.prepare('SELECT id, area, name FROM region WHERE id = ? AND archived = 0').get(id) as Row | undefined;
    if (!row) throw new AppError('地市不存在', 404, 'NOT_FOUND');
    return toRegion(row);
  }

  create(input: { area: ProjectArea; name: string }): Region {
    const name = input.name.trim();
    if (!name) throw new AppError('地市名称不能为空', 400, 'VALIDATION');
    const dup = this.db.prepare('SELECT id, archived FROM region WHERE area = ? AND name = ?').get(input.area, name) as
      | { id: string; archived: number }
      | undefined;
    if (dup && !dup.archived) throw new AppError(`${input.area}下已有地市「${name}」`, 409, 'DUPLICATE');
    const id = dup?.id ?? newId();
    this.db.transaction(() => {
      if (dup) {
        this.db.prepare('UPDATE region SET archived = 0 WHERE id = ?').run(id);
        writeAudit(this.db, this.deviceId, 'region', id, 'restore', { area: input.area, name });
      } else {
        this.db.prepare('INSERT INTO region (id,area,name,archived,created_at) VALUES (?,?,?,0,?)').run(id, input.area, name, nowIso());
        writeAudit(this.db, this.deviceId, 'region', id, 'create', { area: input.area, name });
      }
    })();
    return this.get(id);
  }

  /** 重命名；同步更新同区域下使用旧名称的项目（含已归档项目，保持历史数据一致） */
  update(id: string, input: { name: string }): Region & { updatedProjects: number } {
    const cur = this.get(id);
    const name = input.name.trim();
    if (!name) throw new AppError('地市名称不能为空', 400, 'VALIDATION');
    let updatedProjects = 0;
    if (name !== cur.name) {
      const dup = this.db.prepare('SELECT archived FROM region WHERE area = ? AND name = ?').get(cur.area, name) as
        | { archived: number }
        | undefined;
      if (dup) {
        throw new AppError(
          dup.archived ? `名称已被已删除的地市占用: ${name}，请直接新增该名称或换一个名称` : `${cur.area}下已有地市「${name}」`,
          409,
          'DUPLICATE'
        );
      }
      this.db.transaction(() => {
        this.db.prepare('UPDATE region SET name = ? WHERE id = ?').run(name, id);
        updatedProjects = this.db
          .prepare('UPDATE project SET region = ?, updated_at = ? WHERE area = ? AND region = ?')
          .run(name, nowIso(), cur.area, cur.name).changes;
        writeAudit(this.db, this.deviceId, 'region', id, 'update', { area: cur.area, from: cur.name, to: name, updatedProjects });
      })();
    }
    return { ...this.get(id), updatedProjects };
  }

  /** 归档式删除：项目上已有的地市文本不变 */
  remove(id: string): { usedByProjects: number } {
    const cur = this.get(id);
    const used = (
      this.db
        .prepare('SELECT COUNT(*) AS n FROM project WHERE archived = 0 AND area = ? AND region = ?')
        .get(cur.area, cur.name) as { n: number }
    ).n;
    this.db.transaction(() => {
      this.db.prepare('UPDATE region SET archived = 1 WHERE id = ?').run(id);
      writeAudit(this.db, this.deviceId, 'region', id, 'delete', { area: cur.area, name: cur.name, usedByProjects: used });
    })();
    return { usedByProjects: used };
  }
}
