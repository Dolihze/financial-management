/**
 * npm run dev:demo —— 用演示数据库启动完整开发环境（后端 + 前端 + Tauri 桌面窗口）。
 *
 * 做三件事：
 *   1. 演示库（本地开发 PG 里的 financial_management_demo）为空时，自动生成假数据（npm run seed -w @fm/server）；
 *   2. 让后端连演示库（仅对本次启动的子进程生效，不会动你的开发库 financial_management）；
 *   3. 转交给 `npm run dev`，其余行为与正常开发完全一致（开发用本地 PG 由 dev 自动拉起）。
 *
 * 用法：
 *   npm run dev:demo                  # 首次自动造数据，之后直接用
 *   npm run dev:demo -- --reset       # 先清空演示库、重新生成再启动
 *   npm run dev:demo -- --reset --count=3000 --months=24 --seed=7   # 附带参数会传给 seed
 *
 * 演示库的名字与端口需与 apps/server/src/config.ts 保持一致（DEV_PG_PORT / DEMO_DB_NAME / DEV_PG_USER / DEV_PG_PASSWORD）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const { Client } = createRequire(import.meta.url)('pg');

const PG_PORT = 54329;
const DEMO_DB = 'financial_management_demo';
// 与 apps/server/src/config.ts 的 DEV_PG_USER / DEV_PG_PASSWORD 保持一致；连默认库 postgres 只用于探测就绪
const PG_PROBE_URL = `postgres://postgres:fm_dev_password@127.0.0.1:${PG_PORT}/postgres`;

function run(args, env = process.env) {
  // Windows 下 .cmd 必须经 shell 运行（Node 的安全修复要求），参数都是固定字面量或已校验的 seed 参数
  return spawnSync(npm, args, { cwd: root, stdio: 'inherit', env, shell: process.platform === 'win32' });
}

const portInUse = (port) =>
  new Promise((resolve) => {
    const s = createConnection({ host: '127.0.0.1', port });
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });

const args = process.argv.slice(2);
// 白名单：--reset 无值；其余只允许纯数字值。值不放行任意字符，因为 Windows 下命令经 shell 执行
const seedArgs = args.filter((a) => /^--reset$/.test(a) || /^--(count|months|seed)=\d+$/.test(a));
const unknown = args.filter((a) => !seedArgs.includes(a));
if (unknown.length) {
  console.error(`[dev:demo] 不认识的参数：${unknown.join(' ')}\n可用：--reset --count=N --months=N --seed=N`);
  process.exit(1);
}

// 防呆：用户手动指定了 DATABASE_URL 时，不要悄悄改掉它，否则会分不清到底用的哪个库
if (process.env.DATABASE_URL) {
  console.error(
    `[dev:demo] 检测到环境变量 DATABASE_URL，dev:demo 只使用本地开发 PG 里的演示库（${DEMO_DB}）。\n` +
      `           为避免混淆请先清除：Remove-Item Env:DATABASE_URL`
  );
  process.exit(1);
}

/**
 * PG 真的能执行查询才算就绪。只看端口不够：崩溃恢复 / 初始化阶段端口已监听，
 * 但连接会被拒绝（"the database system is starting up"），这时开始造数据会直接失败。
 */
async function pgAcceptsQueries() {
  const client = new Client({ connectionString: PG_PROBE_URL, connectionTimeoutMillis: 2000 });
  // 连接断开 / 启动中的错误事件不能变成未捕获异常
  client.on('error', () => {});
  try {
    await client.connect();
    await client.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

async function waitForPg(maxTries) {
  for (let i = 0; i < maxTries; i++) {
    if (await pgAcceptsQueries()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

// 开发用本地 PG 需要在运行才能造数据：没有就临时拉起一个，造完数据再停掉（之后 dev 会重新拉起并长期持有）
let pgProc = null;
if (!(await portInUse(PG_PORT))) {
  console.log('[dev:demo] 启动开发用本地 PostgreSQL...');
  pgProc = spawn(npm, ['run', 'dev:pg', '-w', '@fm/server'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
}
// 无论是刚拉起的还是别处已在运行的（可能还在启动恢复中），都等到能执行查询
if (!(await waitForPg(120))) {
  console.error('[dev:demo] 本地 PostgreSQL 启动超时（端口已开但迟迟不接受查询）');
  pgProc?.kill();
  process.exit(1);
}

// --if-empty：演示库已有数据就直接使用；为空（或带 --reset）才生成。其他任何失败都中止启动
const seed = run(['run', 'seed', '-w', '@fm/server', '--', '--if-empty', ...seedArgs]);
if (seed.status !== 0) {
  console.error('[dev:demo] 生成演示数据失败，已中止启动');
  pgProc?.kill();
  process.exit(seed.status ?? 1);
}

// 释放临时拉起的 PG：dev 会自己重新拉起并在退出时一并停止
if (pgProc) {
  pgProc.kill();
  for (let i = 0; i < 60 && (await portInUse(PG_PORT)); i++) await new Promise((r) => setTimeout(r, 500));
}

console.log('[dev:demo] 启动开发环境（后端使用演示库，不会动开发库）\n');
const dev = run(['run', 'dev'], { ...process.env, FM_USE_DEMO: '1' });
process.exit(dev.status ?? 0);
