/**
 * 开发用本地 PostgreSQL（嵌入式，不需要在本机安装 PG）。
 *
 *   npm run dev:pg -w @fm/server        # 前台运行，Ctrl+C 停止
 *
 * - 数据目录在 <数据目录>/pgdata（默认 %APPDATA%\financial-management\pgdata），重启后数据保留；
 * - 固定监听 127.0.0.1:54329，实例里有两个库：financial_management（开发）与 financial_management_demo（演示）；
 * - 只用于开发。生产环境通过 DATABASE_URL 连接托管的 PostgreSQL。
 *
 * 根目录的 `npm run dev` / `npm run dev:demo` 会自动调用本脚本，一般不需要手工运行。
 */
import { DEMO_DB_NAME, DEV_DB_NAME, DEV_PG_PORT, devPgDataDir } from '../src/config';
import { startEmbeddedPg } from '../src/db/embedded';

async function main() {
  const pg = await startEmbeddedPg({ port: DEV_PG_PORT, dataDir: devPgDataDir(), database: DEV_DB_NAME });
  await pg.ensureDatabase(DEMO_DB_NAME);
  console.log(`[dev-pg] 就绪：127.0.0.1:${DEV_PG_PORT}（数据目录 ${devPgDataDir()}）`);
  console.log(`[dev-pg] 开发库 ${DEV_DB_NAME} / 演示库 ${DEMO_DB_NAME}`);

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[dev-pg] 收到 ${signal}，正在停止...`);
    try {
      await pg.stop();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
  // 让进程保持运行，直到收到停止信号
  setInterval(() => {}, 1 << 30);
}

main().catch((e) => {
  console.error('[dev-pg] 启动失败:', e instanceof Error ? e.message : e);
  process.exit(1);
});
