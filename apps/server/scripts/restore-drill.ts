/**
 * 网页「恢复备份」执行器演练：在本机临时 PG 上真实跑 deploy/backup/restore_worker.sh，验证「换库」流程。
 *
 *   npm run restore:drill -w @fm/server
 *
 * 需要：Git Bash（Windows）或任意 POSIX sh，以及 PostgreSQL 客户端工具 pg_dump / pg_restore / psql
 * （版本不低于数据库服务器；可用环境变量 PG_BIN 指向其 bin 目录）。
 *
 * 覆盖：
 *   1. 正常恢复：数据回到备份时的状态；恢复前的数据完整保留在 fm_old_<时间> 里，且自动生成了还原点备份；
 *   2. 恢复时后端连接池占着库：连接被踢掉后，真实后端无需重启就能用新库（连接池自动重连）；
 *   3. 该拒绝的必须拒绝，并且当前数据一点没动：垃圾文件、缺核心表、校验和不匹配、
 *      比当前程序更新的备份（迁移版本不认识）；
 *   4. 换库中途失败必须回滚，库名与「允许连接」状态恢复原样；
 *   5. 恢复后恢复前的登录会话失效（备份里没有它），重新登录即可。
 * 任一步不符合预期则以非 0 退出。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildApp } from '../src/app';
import { DEV_JWT_SECRET } from '../src/config';
import { migrations } from '../src/db/migrations';
import { startEmbeddedPg } from '../src/db/embedded';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const backupSh = join(repo, 'deploy/backup/pg_backup.sh');
const restoreSh = join(repo, 'deploy/backup/restore_worker.sh');

function findSh(): string {
  const candidates = [process.env.SH, 'D:/Git/bin/sh.exe', 'C:/Program Files/Git/bin/sh.exe', '/bin/sh'].filter(Boolean) as string[];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('找不到 sh（Windows 请安装 Git for Windows，或设置环境变量 SH 指向 sh.exe）');
  return found;
}
const sh = findSh();
const binDir = process.env.PG_BIN ?? '';
// Git 自带的 usr/bin（sed、tr、sha256sum 等）放在 PATH 里，脚本要用
const gitUsr = existsSync('D:/Git/usr/bin') ? 'D:/Git/usr/bin' : existsSync('C:/Program Files/Git/usr/bin') ? 'C:/Program Files/Git/usr/bin' : '';
const sep = process.platform === 'win32' ? ';' : ':';
const basePath = [binDir, gitUsr, process.env.PATH ?? ''].filter(Boolean).join(sep);
const env = { ...process.env, PATH: basePath };

function run(script: string, extra: Record<string, string>): { code: number; out: string } {
  const r = spawnSync(sh, [script.replace(/\\/g, '/')], { env: { ...env, ...extra }, encoding: 'utf8' });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}
/** 用同一套 PATH 执行一行 sh 命令（造测试备份用） */
function shell(cmd: string): boolean {
  return spawnSync(sh, ['-c', cmd], { env, encoding: 'utf8' }).status === 0;
}
const posix = (p: string) => p.replace(/\\/g, '/');
const KNOWN = migrations.map((m) => m.version).join(' ');

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '  ✔' : '  ✘'} ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
}

async function q<T = Record<string, unknown>>(url: string, text: string): Promise<T[]> {
  const c = new pg.Client({ connectionString: url });
  c.on('error', () => {});
  await c.connect();
  try {
    return (await c.query(text)).rows as T[];
  } finally {
    await c.end();
  }
}
const count = async (url: string, table: string) => Number((await q<{ n: string }>(url, `SELECT COUNT(*) AS n FROM ${table}`))[0]!.n);
const dbNames = async (adminUrl: string, like: string) =>
  (await q<{ datname: string }>(adminUrl, `SELECT datname FROM pg_database WHERE datname LIKE '${like}' ORDER BY datname`)).map((r) => r.datname);

async function main() {
  const work = mkdtempSync(join(tmpdir(), 'fm-restore-drill-'));
  const backupDir = join(work, 'backups');
  const port = 54000 + Math.floor(Math.random() * 900);
  const pgi = await startEmbeddedPg({ port, database: 'fm' });
  const admin = pgi.url.replace(/\/fm$/, '/postgres');
  const dbUrl = pgi.url; // .../fm
  const mk = (extra: Record<string, string> = {}) => ({ DATABASE_URL: dbUrl, BACKUP_DIR: backupDir, KNOWN_MIGRATIONS: KNOWN, ...extra });
  const statusFile = join(work, 'status.json');

  try {
    console.log('1) 造「旧数据」并备份');
    const built = await buildApp(
      { host: '127.0.0.1', port: 0, databaseUrl: dbUrl, jwtSecret: DEV_JWT_SECRET, secureCookie: false, trustProxy: false, corsOrigins: [], bootstrapAdmin: { username: 'boss', password: 'Boss123456' } },
      { logger: false }
    );
    const login = await built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'boss', password: 'Boss123456' } });
    const H = { authorization: `Bearer ${(login.json() as { accessToken: string }).accessToken}` };
    for (let i = 1; i <= 2; i++) {
      await built.app.inject({ method: 'POST', url: '/api/accounts', headers: H, payload: { name: `旧账户${i}`, type: 'alipay', openingBalance: 100000, openedOn: '2000-01-01' } });
    }
    await built.app.close();
    const b = run(backupSh, { DATABASE_URL: dbUrl, BACKUP_DIR: backupDir });
    check('pg_backup.sh 备份成功', b.code === 0, b.code === 0 ? '' : b.out);
    const goodDump = join(backupDir, readdirSync(backupDir).find((f) => f.endsWith('.dump'))!);
    check('备份时有 2 个账户', (await count(dbUrl, 'account')) === 2);

    console.log('2) 之后又产生了「新数据」（恢复后应该消失，但要保存在还原点里）');
    const built2 = await buildApp(
      { host: '127.0.0.1', port: 0, databaseUrl: dbUrl, jwtSecret: DEV_JWT_SECRET, secureCookie: false, trustProxy: false, corsOrigins: [] },
      { logger: false }
    );
    const login2 = await built2.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'boss', password: 'Boss123456' } });
    const H2 = { authorization: `Bearer ${(login2.json() as { accessToken: string }).accessToken}` };
    for (let i = 1; i <= 3; i++) {
      await built2.app.inject({ method: 'POST', url: '/api/accounts', headers: H2, payload: { name: `新账户${i}`, type: 'alipay', openingBalance: 5000, openedOn: '2000-01-01' } });
    }
    check('现在有 5 个账户', (await count(dbUrl, 'account')) === 5);
    // 后端「正在运行」：连接池里有连接占着 fm（模拟真实线上情况）
    check('恢复前后端正常（占着连接）', (await built2.app.inject({ url: '/api/accounts', headers: H2 })).statusCode === 200);

    console.log('3) 该拒绝的必须拒绝，且当前数据一点没动');
    const before = { accounts: await count(dbUrl, 'account'), dbs: await dbNames(admin, 'fm%') };

    const garbage = join(work, 'garbage.dump');
    writeFileSync(garbage, 'this is not a postgres dump');
    check('垃圾文件被拒绝（退出码 2）', run(restoreSh, mk({ RESTORE_FILE: garbage })).code === 2);

    const corrupt = join(work, 'corrupt.dump');
    const buf = readFileSync(goodDump);
    writeFileSync(corrupt, Buffer.concat([buf.subarray(0, buf.length - 20), Buffer.from('CORRUPTEDCORRUPTED!')]));
    writeFileSync(`${corrupt}.sha256`, readFileSync(`${goodDump}.sha256`, 'utf8').replace(/ [^ ]+$/, ' corrupt.dump'));
    check('校验和不匹配被拒绝（退出码 3）', run(restoreSh, mk({ RESTORE_FILE: corrupt })).code === 3);

    // 一个合法的 pg 备份，但不是本系统的（没有核心表）
    const other = await pgi.ensureDatabase('other_app');
    await q(other, 'CREATE TABLE foo(id int)');
    const otherDump = join(work, 'other.dump');
    const otherMade = shell(`pg_dump --format=custom --dbname="${other}" --file="${posix(otherDump)}"`);
    check('不是本系统的备份被拒绝（退出码 2）', otherMade && run(restoreSh, mk({ RESTORE_FILE: otherDump })).code === 2);

    // 比当前程序新的备份：把备份恢复到另一个库，往 schema_migrations 加一个未知版本，再导出
    const newer = await pgi.ensureDatabase('newer_src');
    const madeNewer =
      shell(`pg_restore --no-owner --dbname="${newer}" "${posix(goodDump)}"`) &&
      (await q(newer, "INSERT INTO schema_migrations (version, name, applied_at) VALUES (999, 'future', now()::text)").then(() => true)) &&
      shell(`pg_dump --format=custom --dbname="${newer}" --file="${posix(join(work, 'future.dump'))}"`);
    check('造出「来自更新版本」的备份', madeNewer);
    const n = run(restoreSh, mk({ RESTORE_FILE: join(work, 'future.dump'), RESTORE_STATUS: statusFile }));
    check('比当前程序新的备份被拒绝（退出码 6）', n.code === 6, `退出码 ${n.code}`);
    check('状态文件记录失败原因', existsSync(statusFile) && /更新版本/.test(readFileSync(statusFile, 'utf8')));

    const after = { accounts: await count(dbUrl, 'account'), dbs: await dbNames(admin, 'fm%') };
    check('被拒绝后当前数据一点没动', after.accounts === before.accounts, `${before.accounts} → ${after.accounts}`);
    check('被拒绝后没有残留临时库 / 旧库', JSON.stringify(after.dbs) === JSON.stringify(before.dbs), after.dbs.join('、'));
    const snapsBefore = readdirSync(backupDir).filter((f) => f.endsWith('.dump'));

    console.log('4) 正常恢复（后端还连着库）');
    const ok = run(restoreSh, mk({ RESTORE_FILE: goodDump, RESTORE_STATUS: statusFile }));
    check('restore_worker.sh 退出码 0', ok.code === 0, ok.code === 0 ? '' : ok.out);
    check('状态文件为 done', existsSync(statusFile) && /"phase":"done"/.test(readFileSync(statusFile, 'utf8')));
    check('当前库回到备份时的 2 个账户', (await count(dbUrl, 'account')) === 2, `现在 ${await count(dbUrl, 'account')} 个`);
    const oldDbs = await dbNames(admin, 'fm_old_%');
    check('旧库被保留为 fm_old_<时间>', oldDbs.length === 1, oldDbs.join('、'));
    check('旧库里完整保留着恢复前的 5 个账户（还原点）', oldDbs.length === 1 && (await count(dbUrl.replace(/\/fm$/, `/${oldDbs[0]}`), 'account')) === 5);
    check('没有残留 fm_restore_* 临时库', (await dbNames(admin, 'fm_restore_%')).length === 0);
    const snaps = readdirSync(backupDir).filter((f) => f.endsWith('.dump'));
    check('自动生成了一份还原点备份文件', snaps.length === snapsBefore.length + 1, snaps.join('、'));

    console.log('5) 后端连接池被踢掉后，无需重启就能用新库');
    // 备份之后才产生的登录会话不在备份里：恢复后旧 token 失效（401）是预期行为，管理员需要重新登录
    const stale = await built2.app.inject({ url: '/api/accounts', headers: H2 });
    check('恢复后恢复前的登录会话失效（备份里没有它，需重新登录）', stale.statusCode === 401, `状态 ${stale.statusCode}`);
    // 同一个后端进程（连接池曾被踢掉）重新登录后，必须能直接读到新库数据，不需要重启
    let relogin = await built2.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'boss', password: 'Boss123456' } });
    let tries = 0;
    while (relogin.statusCode !== 200 && tries < 5) {
      await new Promise((r) => setTimeout(r, 300));
      relogin = await built2.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'boss', password: 'Boss123456' } });
      tries++;
    }
    check('同一个后端进程无需重启即可重新登录', relogin.statusCode === 200, `重试 ${tries} 次，状态 ${relogin.statusCode}`);
    const H3 = { authorization: `Bearer ${(relogin.json() as { accessToken?: string }).accessToken ?? ''}` };
    const fresh = await built2.app.inject({ url: '/api/accounts', headers: H3 });
    check('同一个后端进程读到的是恢复后的 2 个账户', fresh.statusCode === 200 && (fresh.json() as unknown[]).length === 2, `状态 ${fresh.statusCode}`);
    await built2.app.close();

    console.log('6) 新启动的后端连恢复后的库：管理员可用原密码登录');
    const again = await buildApp(
      { host: '127.0.0.1', port: 0, databaseUrl: dbUrl, jwtSecret: DEV_JWT_SECRET, secureCookie: false, trustProxy: false, corsOrigins: [] },
      { logger: false }
    );
    const l3 = await again.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'boss', password: 'Boss123456' } });
    check('管理员用原密码登录成功', l3.statusCode === 200);
    await again.app.close();

    console.log('7) 换库中途失败必须回滚（真实触发）');
    // 让「当前库 → 旧库名」的改名必然失败：用 RESTORE_STAMP 固定脚本使用的时间戳，
    // 并提前建好与之对应的旧库名，于是改名撞名，走回滚分支。
    await pgi.ensureDatabase('fm_old_20300101t000000z'); // 与固定时间戳对应的旧库名，制造冲突
    const accountsBefore = await count(dbUrl, 'account');
    const dbsBefore = await dbNames(admin, 'fm%');
    const rb = run(restoreSh, mk({ RESTORE_FILE: goodDump, RESTORE_STATUS: statusFile, RESTORE_STAMP: '20300101t000000z' }));
    check('旧库改名撞名 → 退出码 7（换库失败）', rb.code === 7, `退出码 ${rb.code}：${rb.out.split('\n').filter((l) => /失败|回滚/.test(l)).join(' / ')}`);
    check('回滚后库 fm 仍存在且数据没变', (await dbNames(admin, 'fm')).includes('fm') && (await count(dbUrl, 'account')) === accountsBefore);
    const dbsAfter = await dbNames(admin, 'fm%');
    check('回滚后没有残留 fm_restore_* 临时库', dbsAfter.filter((d) => d.startsWith('fm_restore_')).length === 0, dbsAfter.join('、'));
    check('回滚后库的集合与失败前一致', JSON.stringify(dbsAfter) === JSON.stringify(dbsBefore));
    // 回滚后 fm 必须重新允许连接（否则后端永远连不上）
    check('回滚后 fm 重新允许连接', (await q<{ datallowconn: boolean }>(admin, "SELECT datallowconn FROM pg_database WHERE datname = 'fm'"))[0]?.datallowconn === true);
    check('回滚后状态文件为 failed', /"phase":"failed"/.test(readFileSync(statusFile, 'utf8')));

    console.log('8) 更危险的空窗：旧库已改名、新库改名失败时，必须把旧库改回 fm');
    // 此刻 fm 不存在，后端整个连不上。用 RESTORE_TEST_HOOK_SQL 在这个空窗里抢先创建一个名为 fm 的库，
    // 让「新库 → fm」改名撞名而失败；脚本必须先把这个抢占者挪开再把旧库改回 fm，数据仍是恢复前的。
    // （抢占者名字叫 fm，改回时会撞名，所以脚本回滚逻辑必须能处理；这里验证的是最终 fm 里的数据没变。）
    const acc8 = await count(dbUrl, 'account');
    const rb2 = run(
      restoreSh,
      mk({ RESTORE_FILE: goodDump, RESTORE_STATUS: statusFile, RESTORE_STAMP: '20310101t000000z', RESTORE_TEST_HOOK_SQL: 'CREATE DATABASE fm' })
    );
    check('新库改名撞名 → 退出码 7', rb2.code === 7, `退出码 ${rb2.code}：${rb2.out.split('\n').filter((l) => /失败|回滚/.test(l)).join(' / ')}`);
    const fmExists = (await dbNames(admin, 'fm')).includes('fm');
    check('空窗失败后库 fm 存在（旧库已改回）', fmExists);
    // fm 里可能是被抢占的空库（没有表）：用 try 包住，让它表现为清晰的 ✘ 而不是演练崩溃
    const accNow = await count(dbUrl, 'account').catch(() => -1);
    check('空窗失败后 fm 里仍是恢复前的数据', fmExists && accNow === acc8, `${acc8} → ${accNow === -1 ? '库里没有数据（被抢占的空库）' : accNow}`);
    check('空窗失败后没有残留 fm_restore_* 临时库', (await dbNames(admin, 'fm_restore_%')).length === 0);
    check('空窗失败后 fm 允许连接', (await q<{ datallowconn: boolean }>(admin, "SELECT datallowconn FROM pg_database WHERE datname = 'fm'"))[0]?.datallowconn === true);
  } finally {
    await pgi.stop();
    rmSync(work, { recursive: true, force: true });
  }
  console.log(failures === 0 ? '\n演练通过：换库恢复可靠，旧数据有还原点，失败不伤当前数据。' : `\n演练失败：${failures} 项不符合预期`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('演练异常:', e);
  process.exit(1);
});
