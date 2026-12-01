import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 嵌入式 PostgreSQL：只用于开发与测试（生产环境一律通过 DATABASE_URL 连接托管的 PostgreSQL）。
 * 由 devDependency `embedded-postgres` 提供真实的 PG 二进制，npm 安装即可使用，不需要在本机另装数据库。
 */
export interface EmbeddedPg {
  /** 指向实例里默认库的连接串 */
  url: string;
  /** 在实例里确保存在某个数据库（已存在则什么都不做），返回它的连接串 */
  ensureDatabase(name: string): Promise<string>;
  /** 停止实例；临时实例（没有指定数据目录）同时删除其数据目录 */
  stop(): Promise<void>;
}

export interface StartEmbeddedOptions {
  /** 监听端口 */
  port: number;
  /** 数据目录；缺省时使用一个临时目录，停止后删除 */
  dataDir?: string;
  /** 默认库的名字 */
  database?: string;
  user?: string;
  password?: string;
  /** 是否输出 PG 自身日志（默认关闭） */
  verbose?: boolean;
}

export async function startEmbeddedPg(opts: StartEmbeddedOptions): Promise<EmbeddedPg> {
  const user = opts.user ?? 'postgres';
  const password = opts.password ?? 'fm_dev_password';
  const database = opts.database ?? 'financial_management';
  // 动态导入：这是 devDependency，打包进生产产物时不应被引入
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const temporary = !opts.dataDir;
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'fm-pg-'));
  const initialized = existsSync(join(dataDir, 'PG_VERSION'));
  if (!initialized) mkdirSync(dataDir, { recursive: true });

  const server = new EmbeddedPostgres({
    databaseDir: dataDir,
    user,
    password,
    port: opts.port,
    persistent: !temporary,
    onLog: opts.verbose ? (m) => console.log(String(m).trim()) : () => {},
    onError: opts.verbose ? (m) => console.error(String(m).trim()) : () => {}
  });
  if (!initialized) await server.initialise();
  await server.start();

  const urlOf = (db: string) => `postgres://${user}:${password}@127.0.0.1:${opts.port}/${db}`;
  const ensureDatabase = async (name: string): Promise<string> => {
    // createDatabase 在库已存在时会报错：忽略「已存在」，其他错误照常抛出
    try {
      await server.createDatabase(name);
    } catch (e) {
      if (!/already exists/i.test(e instanceof Error ? e.message : String(e))) throw e;
    }
    return urlOf(name);
  };
  await ensureDatabase(database);

  return {
    url: urlOf(database),
    ensureDatabase,
    async stop() {
      await server.stop();
      if (temporary) rmSync(dataDir, { recursive: true, force: true });
    }
  };
}
