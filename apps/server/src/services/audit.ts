import type { Actor } from '../auth/actor';
import type { Queryable } from '../db/database';
import { newId, nowIso } from '../utils';

/**
 * 追加审计日志（只增不改不删）。
 * db 传事务连接（tx）时审计与业务写入在同一个事务里，一起提交或一起回滚。
 * actor 是操作人：id 同时写入 device_id 列（保持旧列兼容），actor_id / actor_name 是新增的操作人字段。
 */
export async function writeAudit(
  db: Queryable,
  actor: Actor,
  entity: string,
  entityId: string,
  action: string,
  payload: unknown = {}
): Promise<void> {
  await db.run(
    'INSERT INTO audit_log (id, entity, entity_id, action, payload, device_id, actor_id, actor_name, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    newId(),
    entity,
    entityId,
    action,
    JSON.stringify(payload),
    actor.id,
    actor.id,
    actor.name,
    nowIso()
  );
}
