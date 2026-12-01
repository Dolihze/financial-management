import { randomUUID } from 'node:crypto';

export const newId = (): string => randomUUID();
export const nowIso = (): string => new Date().toISOString();

/** 业务错误：路由层统一转换为 4xx 响应 */
export class AppError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400,
    public readonly code = 'BAD_REQUEST'
  ) {
    super(message);
  }
}

/**
 * 乐观锁冲突（409 VERSION_CONFLICT）：调用方带来的版本号与库里当前版本不一致，
 * 说明这条数据在用户打开编辑页之后已被别人修改。前端据此提示「数据已被他人修改，请刷新后重试」。
 */
export class VersionConflictError extends AppError {
  constructor(what = '数据') {
    super(`${what}已被他人修改，请刷新后重新编辑`, 409, 'VERSION_CONFLICT');
  }
}

/**
 * 乐观锁校验：expected 为 undefined（调用方没带版本号）时不检查，保持向后兼容；
 * 带了就必须与当前版本一致，否则抛 VersionConflictError。
 * 注意：这只是「尽早失败」的快速检查；真正防并发覆盖的是更新语句里的 `WHERE version = ?` 条件（见 assertUpdated）。
 */
export function assertVersion(current: number, expected: number | undefined, what?: string): void {
  if (expected !== undefined && expected !== current) throw new VersionConflictError(what);
}

/** 带 `WHERE ... AND version = ?` 的更新语句执行后调用：0 行被更新说明被并发修改了，抛 VersionConflictError */
export function assertUpdated(changes: number, what?: string): void {
  if (changes === 0) throw new VersionConflictError(what);
}
