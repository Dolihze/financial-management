import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { openDatabase, type Db } from '../db/database';
import { startEmbeddedPg, type EmbeddedPg } from '../db/embedded';

/**
 * 测试用 PostgreSQL。
 *
 * - 若设置了环境变量 TEST_DATABASE_URL，就连接那个已有的 PG（CI 或自备 PG）；
 * - 否则在本进程内用 embedded-postgres 起一个临时实例（每个测试文件各一个，互不干扰）。
 * 每个测试用例通过 createTestDb() 拿到一个独立的 schema（空库 + 已跑完迁移），用完 drop 掉，用例之间完全隔离。
 */
let shared: Promise<{ url: string; stop: () => Promise<void> }> | undefined;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

/** 启动（或复用）本进程的测试 PG，返回连接串 */
export function testPgUrl(): Promise<string> {
  shared ??= (async () => {
    const external = process.env.TEST_DATABASE_URL;
    if (external) return { url: external, stop: async () => {} };
    const pg: EmbeddedPg = await startEmbeddedPg({ port: await freePort() });
    return { url: pg.url, stop: () => pg.stop() };
  })();
  return shared.then((s) => s.url);
}

/** 停止本进程的测试 PG（在 afterAll 里调用） */
export async function stopTestPg(): Promise<void> {
  if (!shared) return;
  const s = await shared;
  shared = undefined;
  await s.stop();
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
  const url = await testPgUrl();
  const schema = `t_${randomUUID().replace(/-/g, '')}`;
  const { default: pg } = await import('pg');
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();

  let db: Db;
  if (opts.migrate === false) {
    // 不跑迁移：返回一个只连到空 schema 的 Db（迁移测试自己控制）
    const { openRawDatabase } = await import('../db/database');
    db = openRawDatabase(url, { schema });
  } else {
    db = await openDatabase(url, { schema });
  }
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
