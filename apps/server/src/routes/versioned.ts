import { z } from 'zod';

const versionSchema = z.object({ version: z.number().int().min(1) });

/**
 * 乐观锁版本号的读取（必填）：
 * - POST（归档 / 取消存档等无业务字段的动作）：请求体 `{ "version": N }`；
 * - DELETE：没有请求体，用查询参数 `?version=N`。
 * 缺失或不是整数返回 400，不允许「不带版本号」绕过乐观锁。
 */
export function versionOnly(body: unknown): number {
  return versionSchema.parse(body ?? {}).version;
}

export function versionFrom(query: unknown): number {
  return z.object({ version: z.coerce.number().int().min(1) }).parse(query ?? {}).version;
}
