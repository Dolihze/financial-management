import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/database';
import { access } from '../auth/plugin';

const querySchema = z.object({
  entity: z.string().max(50).optional(),
  entityId: z.string().max(100).optional(),
  actorId: z.string().max(100).optional(),
  action: z.string().max(50).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional()
});

interface AuditRow {
  id: string;
  entity: string;
  entity_id: string;
  action: string;
  payload: string;
  actor_id: string;
  actor_name: string;
  device_id: string;
  created_at: string;
}

/** 审计日志查询（仅管理员，只读）。旧数据（第二期之前）没有操作人，actorName 为空串 */
export function registerAuditRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/audit', { config: access('user:manage') }, async (req) => {
    const q = querySchema.parse(req.query);
    const where: string[] = [];
    const params: unknown[] = [];
    const eq = (col: string, v: string | undefined) => {
      if (v) {
        where.push(`${col} = ?`);
        params.push(v);
      }
    };
    eq('entity', q.entity);
    eq('entity_id', q.entityId);
    eq('actor_id', q.actorId);
    eq('action', q.action);
    if (q.from) {
      where.push('created_at >= ?');
      params.push(q.from);
    }
    if (q.to) {
      where.push('created_at <= ?');
      params.push(q.to);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM audit_log ${whereSql}`, ...params))!.c;
    const rows = await db.all<AuditRow>(
      `SELECT * FROM audit_log ${whereSql} ORDER BY created_at DESC, seq DESC LIMIT ? OFFSET ?`,
      ...params, q.limit ?? 50, q.offset ?? 0
    );
    return {
      total,
      items: rows.map((r) => ({
        id: r.id,
        entity: r.entity,
        entityId: r.entity_id,
        action: r.action,
        payload: JSON.parse(r.payload) as unknown,
        actorId: r.actor_id,
        actorName: r.actor_name,
        createdAt: r.created_at
      }))
    };
  });
}
