import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { openDatabase, openRawDatabase, type Db } from '../db/database';

/**
 * 测试用 PostgreSQL。
 *
 * 连接串来自环境变量 TEST_DATABASE_URL：由 vitest 的 globalSetup（testing/globalSetup.ts）在整个测试运行开始时
 * 启动一个嵌入式 PG 并设置；也可以由外部（CI / 自备 PG）预先设置。
 * 每个测试用例通过 createTestDb() 拿到一个独立的 schema（空库 + 已跑完迁移），用完 drop 掉，用例之间完全隔离。
 */
export function testPgUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('缺少 TEST_DATABASE_URL：请通过 `npm test`（vitest globalSetup 会自动启动嵌入式 PG）运行测试');
  return url;
}

export interface TestDb {
  db: Db;
  url: string;
  schema: string;
  /** 清理：关闭连接池并删除 schema */
  dispose(): Promise<void>;
}

/** 新建一个独立 schema 并在其中完成迁移，返回连接到该 schema 的 Db */
export async function createTestDb(opts: { migrate?: boolean } = {}): Promise<TestDb> {
  const url = testPgUrl();
  const schema = `t_${randomUUID().replace(/-/g, '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();

  // migrate: false 时不跑迁移（迁移测试自己控制）
  const db = opts.migrate === false ? openRawDatabase(url, { schema }) : await openDatabase(url, { schema });
  return {
    db,
    url,
    schema,
    async dispose() {
      await db.close();
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await c.end();
    }
  };
}
