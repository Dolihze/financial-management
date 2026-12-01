import { createServer } from 'node:net';
import { startEmbeddedPg, type EmbeddedPg } from '../db/embedded';

/**
 * vitest 全局准备：整个测试运行只启动一次嵌入式 PostgreSQL，并把连接串放进环境变量 TEST_DATABASE_URL，
 * 所有测试文件（各自的 worker 进程）都连这一个实例；每个用例在其中用独立 schema 隔离（见 testing/pg.ts）。
 * 若外部已经设置了 TEST_DATABASE_URL（CI 或自备 PG），就直接用它，不启动嵌入式实例。
 */
let pg: EmbeddedPg | undefined;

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

export async function setup(): Promise<void> {
  if (process.env.TEST_DATABASE_URL) return;
  pg = await startEmbeddedPg({ port: await freePort() });
  process.env.TEST_DATABASE_URL = pg.url;
}

export async function teardown(): Promise<void> {
  await pg?.stop();
}
