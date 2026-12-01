/**
 * 备份 → 恢复演练（在本机临时 PG 上完整走一遍 deploy/backup 里的脚本，并校验恢复结果）。
 *
 *   npm run backup:drill -w @fm/server
 *
 * 需要：Git Bash（Windows）或任意 POSIX sh，以及 PostgreSQL 客户端工具 pg_dump / pg_restore / psql
 * （版本不低于数据库服务器；可用环境变量 PG_BIN 指向其 bin 目录）。
 *
 * 做了什么：
 *   1. 起一个临时嵌入式 PG（随机端口，跑完删除），用服务层造一批真实业务数据（用户 / 账户 / 流水 / 审计）；
 *   2. 调 pg_backup.sh 备份，核对产物与校验和；
 *   3. 新建一个空库，调 pg_restore.sh 恢复；
 *   4. 逐表对比恢复前后的行数，核对每个账户的余额、审计条数完全一致；
 *   5. 让真实后端连恢复出来的库启动，管理员能用原密码登录、能读到账户与流水；
 *   6. 反向演练：往非空库恢复必须被拒绝；损坏的备份必须被校验和拦住。
 * 任一步不符合预期则以非 0 退出，所以也可以放进上线前检查清单。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/app';
import { DEV_JWT_SECRET } from '../src/config';
import { openDatabase } from '../src/db/database';
import { startEmbeddedPg } from '../src/db/embedded';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const backupSh = join(repo, 'deploy/backup/pg_backup.sh');
const restoreSh = join(repo, 'deploy/backup/pg_restore.sh');

function findSh(): string {
  const candidates = [process.env.SH, 'D:/Git/bin/sh.exe', 'C:/Program Files/Git/bin/sh.exe', '/bin/sh'].filter(Boolean) as string[];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('找不到 sh（Windows 请安装 Git for Windows，或设置环境变量 SH 指向 sh.exe）');
  return found;
}

const sh = findSh();
const binDir = process.env.PG_BIN ?? '';
const env = { ...process.env, PATH: `${binDir}${binDir ? ';' : ''}${process.env.PATH ?? ''}` };

function run(script: string, args: string[], extra: Record<string, string>): { code: number; out: string } {
  const r = spawnSync(sh, [script.replace(/\\/g, '/'), ...args], { env: { ...env, ...extra }, encoding: 'utf8' });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '  ✔' : '  ✘'} ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
}

async function snapshot(url: string) {
  const db = await openDatabase(url);
  try {
    const count = async (t: string) => (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))!.n;
    const tables = ['app_user', 'account', 'tx', 'tx_line', 'audit_log', 'category', 'schema_migrations'];
    const rows: Record<string, number> = {};
    for (const t of tables) rows[t] = await count(t);
    const balances = await db.all<{ name: string; bal: number }>(
      `SELECT a.name, a.opening_balance + COALESCE(SUM(l.amount),0) AS bal FROM account a LEFT JOIN tx_line l ON l.account_id = a.id GROUP BY a.id, a.name, a.opening_balance ORDER BY a.name COLLATE "C"`
    );
    return { rows, balances };
  } finally {
    await db.close();
  }
}

async function main() {
  const work = mkdtempSync(join(tmpdir(), 'fm-drill-'));
  const backupDir = join(work, 'backups');
  const pg = await startEmbeddedPg({ port: 54000 + Math.floor(Math.random() * 900), database: 'drill_src' });
  try {
    console.log('1) 造数据（经服务层，与真实使用一致）');
    const built = await buildApp(
      { host: '127.0.0.1', port: 0, databaseUrl: pg.url, jwtSecret: DEV_JWT_SECRET, secureCookie: false, trustProxy: false, corsOrigins: [], bootstrapAdmin: { username: 'boss', password: 'Boss123456' } },
      { logger: false }
    );
    const login = await built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'boss', password: 'Boss123456' } });
    const token = (login.json() as { accessToken: string }).accessToken;
    const H = { authorization: `Bearer ${token}` };
    for (let i = 1; i <= 3; i++) {
      const acc = (await built.app.inject({ method: 'POST', url: '/api/accounts', headers: H, payload: { name: `演练账户${i}`, type: 'alipay', openingBalance: i * 100000, openedOn: '2000-01-01' } })).json() as { id: string };
      for (let j = 1; j <= 5; j++) {
        await built.app.inject({ method: 'POST', url: '/api/transactions', headers: H, payload: { occurredOn: '2026-05-01', type: j % 2 ? 'income' : 'expense', amount: j * 1234, accountId: acc.id, note: `中文备注 ${i}-${j}` } });
      }
    }
    await built.app.close();
    const before = await snapshot(pg.url);
    console.log('   源库行数:', JSON.stringify(before.rows));

    console.log('2) 备份');
    const b = run(backupSh, [], { DATABASE_URL: pg.url, BACKUP_DIR: backupDir });
    check('pg_backup.sh 退出码 0', b.code === 0, b.code === 0 ? '' : b.out);
    const dumps = existsSync(backupDir) ? readdirSync(backupDir).filter((f) => f.endsWith('.dump')) : [];
    check('生成了 .dump 与 .sha256 校验和', dumps.length === 1 && existsSync(join(backupDir, `${dumps[0]}.sha256`)));
    check('没有残留 .partial 临时文件', !readdirSync(backupDir).some((f) => f.endsWith('.partial')));
    const dump = join(backupDir, dumps[0] ?? 'missing.dump');

    console.log('3) 恢复到新的空库');
    const target = await pg.ensureDatabase('drill_restored');
    const r = run(restoreSh, [dump], { TARGET_DATABASE_URL: target });
    check('pg_restore.sh 退出码 0', r.code === 0, r.code === 0 ? '' : r.out);

    console.log('4) 数据核对（恢复前后必须完全一致）');
    const after = await snapshot(target);
    for (const t of Object.keys(before.rows)) check(`${t} 行数一致`, before.rows[t] === after.rows[t], `${before.rows[t]} → ${after.rows[t]}`);
    check('每个账户的余额完全一致', JSON.stringify(before.balances) === JSON.stringify(after.balances), JSON.stringify(after.balances));

    console.log('5) 真实后端连恢复出来的库启动');
    const again = await buildApp(
      { host: '127.0.0.1', port: 0, databaseUrl: target, jwtSecret: DEV_JWT_SECRET, secureCookie: false, trustProxy: false, corsOrigins: [] },
      { logger: false }
    );
    const login2 = await again.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'boss', password: 'Boss123456' } });
    check('管理员用原密码登录成功', login2.statusCode === 200);
    const t2 = (login2.json() as { accessToken: string }).accessToken;
    const accounts = (await again.app.inject({ url: '/api/accounts', headers: { authorization: `Bearer ${t2}` } })).json() as Array<{ name: string }>;
    check('能读到恢复的账户', accounts.length === 3, accounts.map((a) => a.name).join('、'));
    const txs = (await again.app.inject({ url: '/api/transactions?limit=100', headers: { authorization: `Bearer ${t2}` } })).json() as { total: number };
    check('能读到恢复的流水', txs.total === 15, `共 ${txs.total} 笔`);
    await again.app.close();

    console.log('6) 反向演练（该拒绝的必须拒绝）');
    const second = run(restoreSh, [dump], { TARGET_DATABASE_URL: target });
    check('往非空库恢复被拒绝（防覆盖）', second.code === 4, `退出码 ${second.code}`);
    const bad = join(work, 'corrupt.dump');
    const buf = readFileSync(dump);
    writeFileSync(bad, Buffer.concat([buf.subarray(0, buf.length - 20), Buffer.from('CORRUPTEDCORRUPTED!')]));
    writeFileSync(`${bad}.sha256`, readFileSync(`${dump}.sha256`, 'utf8').replace(/ [^ ]+$/, ' corrupt.dump'));
    const empty2 = await pg.ensureDatabase('drill_restored_bad');
    const corrupt = run(restoreSh, [bad], { TARGET_DATABASE_URL: empty2 });
    check('损坏的备份被校验和拦住（退出码 3）', corrupt.code === 3, `退出码 ${corrupt.code}`);
  } finally {
    await pg.stop();
    rmSync(work, { recursive: true, force: true });
  }
  console.log(failures === 0 ? '\n演练通过：备份可恢复、数据一致、后端可直接使用。' : `\n演练失败：${failures} 项不符合预期`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('演练异常:', e);
  process.exit(1);
});