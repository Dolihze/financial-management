import type { Queryable } from '../db/database';
import { newId, nowIso } from '../utils';

/**
 * 追加审计日志（只增不改不删）。
 * db 传事务连接（tx）时审计与业务写入在同一个事务里，一起提交或一起回滚。
 */
export async function writeAudit(
  db: Queryable,
  deviceId: string,
  entity: string,
  entityId: string,
  action: string,
  payload: unknown = {}
): Promise<void> {
  await db.run(
    'INSERT INTO audit_log (id, entity, entity_id, action, payload, device_id, created_at) VALUES (?,?,?,?,?,?,?)',
    newId(),
    entity,
    entityId,
    action,
    JSON.stringify(payload),
    deviceId,
    nowIso()
  );
}
