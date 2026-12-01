/**
 * seed 脚本的安全守卫：只允许写「本机的、库名含 demo / test」的数据库。
 *
 * 关键点：守卫检查的值必须与 `pg` 实际连接的值完全一致。`pg` 解析连接串时，查询参数（?host= / ?dbname= / ?port= 等）
 * 会覆盖 URL 里的主机和库名——只看 `new URL(...).hostname` 会被
 * `postgres://u:p@127.0.0.1/demo?host=remote.example.com` 绕过（守卫看到本机，pg 连到远程）。
 * 所以这里：1) 拒绝任何带查询串 / 片段的连接串；2) 返回由已校验的各部分重新拼出的「干净连接串」，调用方只能用它连库。
 */
export interface SafeSeedTarget {
  /** 重新拼出的连接串（不含查询参数），seed 只能用它连接 */
  url: string;
  /** 库名 */
  database: string;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function assertSafeSeedTarget(raw: string): SafeSeedTarget {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('--db 不是合法的连接串（应为 postgres://用户:密码@127.0.0.1:端口/库名）');
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
    throw new Error('--db 必须以 postgres:// 或 postgresql:// 开头');
  }
  // 查询串 / 片段会让 pg 连到与 URL 主机、库名不同的地方，一律拒绝
  if (u.search !== '' || u.hash !== '' || raw.includes('?') || raw.includes('#')) {
    throw new Error('拒绝使用带查询参数的连接串：?host= 等参数会改变 pg 实际连接的主机，无法保证只写本机。请直接在 URL 里写主机和库名。');
  }
  if (!LOCAL_HOSTS.has(u.hostname)) {
    throw new Error(`拒绝写入远程数据库（${u.hostname}）。演示数据只能写入本机的演示库。`);
  }
  // 库名：解码后再校验，且只允许安全字符（同时也是 CREATE DATABASE 拼接所需）
  const database = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_]+$/.test(database)) {
    throw new Error(`拒绝使用数据库名「${database}」：只允许字母、数字和下划线。`);
  }
  if (!/demo|test/i.test(database)) {
    throw new Error(`拒绝写入数据库「${database}」：名称里没有 demo / test，可能是真实数据库。请使用默认的演示库，或用 --db 指定名称含 demo 的库。`);
  }
  // 重新拼出干净的连接串：只含已校验过的 用户 / 密码 / 主机 / 端口 / 库名
  const clean = new URL(raw);
  clean.search = '';
  clean.hash = '';
  clean.pathname = `/${database}`;
  return { url: clean.toString(), database };
}
