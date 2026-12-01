import type { Db } from '../db/database';

/**
 * 测试里直接查库的小工具：把 SQLite 时代的 `db.prepare(sql).get(...args)` 写法
 * 换成 `await sql(db, sql).get(...args)`，形状不变、只是异步。
 *
 * 注意与 PostgreSQL 的差异：
 * - 占位符仍用 `?`（由数据层统一转换）；
 * - COUNT / SUM 已被类型解析器转成 number，可直接与数字比较；
 * - 布尔表达式（如 `deleted_at IS NOT NULL`）返回 true/false，而不是 1/0。
 */
export function sql(db: Db, text: string) {
  return {
    get: <T = Record<string, unknown>>(...params: unknown[]) => db.get<T>(text, ...params),
    all: <T = Record<string, unknown>>(...params: unknown[]) => db.all<T>(text, ...params),
    run: (...params: unknown[]) => db.run(text, ...params)
  };
}
