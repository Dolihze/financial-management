/**
 * 开发用后端启动器：先确保开发用本地 PG 在运行，再启动后端（带热重载）。
 *
 *   npm run dev -w @fm/server
 *
 * - 若环境变量 DATABASE_URL 已设置（例如指向你自己的 PG），就直接用它，不启动嵌入式 PG；
 * - 否则：端口 54329 上已有开发 PG 在运行就复用；没有就在本进程里启动一个（退出时一并停止），
 *   后端连开发库 financial_management；传 FM_USE_DEMO=1 则连演示库 financial_management_demo。
 */
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { DEMO_DB_NAME, DEV_DB_NAME, DEV_JWT_SECRET, DEV_PG_PORT, devDatabaseUrl, devPgDataDir } from '../src/config';
import { startEmbeddedPg, type EmbeddedPg } from '../src/db/embedded';

/** 端口上是否已有服务在监听 */
function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ host: '127.0.0.1', port });
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });
}

async function main() {
  let pg: EmbeddedPg | undefined;
  let databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    const wantDemo = process.env.FM_USE_DEMO === '1';
    const dbName = wantDemo ? DEMO_DB_NAME : DEV_DB_NAME;
    if (await portInUse(DEV_PG_PORT)) {
      console.log(`[dev-server] 复用已在运行的开发 PG（127.0.0.1:${DEV_PG_PORT}）`);
    } else {
      console.log('[dev-server] 启动开发用本地 PostgreSQL（首次启动需要初始化，稍候）...');
      pg = await startEmbeddedPg({ port: DEV_PG_PORT, dataDir: devPgDataDir(), database: DEV_DB_NAME });
      await pg.ensureDatabase(DEMO_DB_NAME);
    }
    databaseUrl = devDatabaseUrl(dbName);
    console.log(`[dev-server] 使用数据库：${dbName}`);
  }

  // 后端用 tsx watch 运行（保持原来的热重载体验）；通过环境变量把连接串交给它
  const isWin = process.platform === 'win32';
  const child = spawn(isWin ? 'npx.cmd' : 'npx', ['tsx', 'watch', 'src/main.ts'], {
    stdio: 'inherit',
    shell: isWin,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      // 开发环境：没有自备密钥时用固定的开发密钥；首个管理员账号（仅用户表为空时创建一次）。
      // 只在这个开发启动器里注入，生产环境必须自行配置 FM_JWT_SECRET / FM_BOOTSTRAP_ADMIN_*，后端缺密钥会拒绝启动。
      FM_JWT_SECRET: process.env.FM_JWT_SECRET ?? DEV_JWT_SECRET,
      FM_BOOTSTRAP_ADMIN_USER: process.env.FM_BOOTSTRAP_ADMIN_USER ?? 'admin',
      FM_BOOTSTRAP_ADMIN_PASSWORD: process.env.FM_BOOTSTRAP_ADMIN_PASSWORD ?? 'Admin12345'
    }
  });

  let stopping = false;
  const stop = async (code: number) => {
    if (stopping) return;
    stopping = true;
    child.kill();
    try {
      await pg?.stop();
    } finally {
      process.exit(code);
    }
  };
  child.on('exit', (code) => void stop(code ?? 0));
  process.on('SIGINT', () => void stop(0));
  process.on('SIGTERM', () => void stop(0));
}

main().catch((e) => {
  console.error('[dev-server] 启动失败:', e instanceof Error ? e.message : e);
  process.exit(1);
});
