import pg from 'pg';
import { migrations } from './migrations';

/**
 * 数据层（PostgreSQL）。
 *
 * 所有 SQL 仍然用 `?` 作占位符书写，由本模块统一转成 PostgreSQL 的 `$1、$2…`，
 * 这样业务代码里的 SQL 可读性不变，也不需要手工数占位符序号。
 *
 * 金额一律是「整数分」：PostgreSQL 的 bigint / numeric（SUM、COUNT 的结果）经 pg 驱动默认返回字符串，
 * 会破坏金额约定。下面的类型解析器把 int8（bigint）转成 JS number（整数分远小于 2^53，安全），
 * numeric 同样转成 number（只会出现在 SUM(integer) 等聚合上，结果仍是整数）。
 */
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number(v));

/** 一个可以执行 SQL 的对象：连接池本身，或事务中的某一条连接 */
export interface Queryable {
  /** 取第一行；没有则返回 undefined */
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined>;
  /** 取全部行 */
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  /** 执行写语句，返回受影响的行数 */
  run(sql: string, ...params: unknown[]): Promise<{ changes: number }>;
  /** 执行不带参数的多条语句（迁移用） */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  /**
   * 在一个数据库事务里执行 fn：fn 收到的是这个事务专用连接，里面所有 SQL 都必须通过它执行。
   * fn 正常返回则提交，抛出任何错误则回滚并重新抛出。
   * 事务内再次调用 tx.transaction 会复用当前事务（用 SAVEPOINT 实现，内层失败只回滚内层）。
   */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** 关闭连接池 */
  close(): Promise<void>;
  /** 底层连接池（仅供测试建库/清理使用） */
  readonly pool: pg.Pool;
}

/** 事务连接：可执行 SQL，也允许嵌套事务（SAVEPOINT） */
export interface Tx extends Queryable {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

/** PostgreSQL 唯一约束冲突（SQLSTATE 23505）：并发写入时由唯一索引兜底，业务层据此转成 409 */
export function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';
}

/** 把 `?` 占位符按出现顺序换成 `$1、$2…`；跳过单引号字符串里的 `?` */
export function toPgSql(sql: string): string {
  let out = '';
  let n = 0;
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'") {
      // SQL 里字符串内的单引号用两个单引号转义：连续两个引号不改变「是否在字符串内」的状态
      if (inString && sql[i + 1] === "'") {
        out += "''";
        i++;
        continue;
      }
      inString = !inString;
      out += ch;
    } else if (ch === '?' && !inString) {
      out += `$${++n}`;
    } else {
      out += ch;
    }
  }
  return out;
}

type Runner = Pick<pg.Pool | pg.PoolClient, 'query'>;

function queryableOf(runner: Runner): Queryable {
  return {
    async get<T>(sql: string, ...params: unknown[]) {
      const r = await runner.query(toPgSql(sql), params);
      return r.rows[0] as T | undefined;
    },
    async all<T>(sql: string, ...params: unknown[]) {
      const r = await runner.query(toPgSql(sql), params);
      return r.rows as T[];
    },
    async run(sql: string, ...params: unknown[]) {
      const r = await runner.query(toPgSql(sql), params);
      return { changes: r.rowCount ?? 0 };
    },
    async exec(sql: string) {
      await runner.query(sql);
    }
  };
}

let savepointSeq = 0;

function makeTx(client: pg.PoolClient): Tx {
  return {
    ...queryableOf(client),
    async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      // 嵌套事务：用保存点，内层失败只回滚内层
      const name = `sp_${++savepointSeq}`;
      await client.query(`SAVEPOINT ${name}`);
      try {
        const result = await fn(makeTx(client));
        await client.query(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (e) {
        await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
        throw e;
      }
    }
  };
}

/**
 * 数据库结构与当前程序不匹配（库里记录了当前程序不认识的迁移版本）。
 * 这种库不能直接使用：缺表缺列会让接口随机报 500。出现时拒绝启动并给出明确提示，绝不自动修改库里的数据。
 */
export class IncompatibleDatabaseError extends Error {
  constructor(
    message: string,
    /** 库里已记录的迁移版本（升序） */
    public readonly appliedVersions: number[],
    /** 当前程序已知的迁移版本（升序） */
    public readonly knownVersions: number[]
  ) {
    super(message);
    this.name = 'IncompatibleDatabaseError';
  }
}

/**
 * 数据库与当前程序不匹配时后端进程的退出码（sysexits 的 EX_CONFIG）。
 */
export const EXIT_INCOMPATIBLE_DB = 78;

/**
 * 检查库里的迁移记录是否都是当前程序认识的版本：出现程序里没有的版本号，说明这个库的结构与当前代码对不上
 * （例如库被更新版本的程序升级过，而当前运行的是旧程序）。全新的空库不受影响。
 */
export async function assertCompatible(db: Queryable): Promise<void> {
  const hasTable = await db.get("SELECT 1 AS x FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'schema_migrations'");
  if (!hasTable) return;
  const applied = (await db.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version')).map((r) => r.version);
  const known = migrations.map((m) => m.version).sort((a, b) => a - b);
  const unknown = applied.filter((v) => !known.includes(v));
  if (unknown.length === 0) return;
  throw new IncompatibleDatabaseError(
    `数据库结构版本（已记录 v${applied.join('、v')}）与当前程序（v${known.join('、v')}）不一致，` +
      `其中 v${unknown.join('、v')} 是当前程序不认识的版本。这通常是数据库已被更新版本的程序升级过`,
    applied,
    known
  );
}

/** 把 IncompatibleDatabaseError 展开成给用户看的完整提示；其他错误原样返回 */
export function describeDatabaseError(err: unknown, databaseUrl: string): string {
  if (!(err instanceof IncompatibleDatabaseError)) return err instanceof Error ? err.message : String(err);
  return [
    `无法使用数据库：${redactUrl(databaseUrl)}`,
    err.message,
    '',
    '程序没有修改其中的数据。请升级程序到与数据库匹配的版本，或连接到正确的数据库。'
  ].join('\n');
}

/** 去掉连接串里的密码，避免写进日志 */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '(无法解析的连接串)';
  }
}

export interface OpenOptions {
  /** 连接池最大连接数，默认 10 */
  max?: number;
  /** 使用的 schema（测试用来隔离用例）；缺省为连接的默认 schema（public） */
  schema?: string;
}

/**
 * 超时设置：数据库故障或锁等待时让请求快速失败（500），而不是无限挂起。
 * - connectionTimeoutMillis：从连接池取连接 / 建立新连接的最长等待（数据库不可达时不必等 OS 的 TCP 超时）；
 * - idleTimeoutMillis：空闲连接多久后回收；
 * - statement_timeout：单条语句最长执行时间（业务查询都是毫秒级，导入等批量写也是分条执行）；
 * - lock_timeout：等行锁 / 咨询锁的最长时间，避免一个卡住的事务把后面所有请求排成长队；
 * - idle_in_transaction_session_timeout：事务开着却长时间不发语句（客户端崩溃 / 网络断开）时，由服务端终止它并释放锁。
 * 都可用环境变量覆盖（毫秒）；设为 0 表示不限制。
 */
function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} 必须是非负整数（毫秒），当前值: ${JSON.stringify(raw)}`);
  return n;
}

export function poolTimeouts() {
  return {
    connectionTimeoutMillis: envMs('FM_DB_CONNECT_TIMEOUT_MS', 10_000),
    idleTimeoutMillis: envMs('FM_DB_IDLE_TIMEOUT_MS', 30_000),
    statementTimeoutMs: envMs('FM_DB_STATEMENT_TIMEOUT_MS', 60_000),
    lockTimeoutMs: envMs('FM_DB_LOCK_TIMEOUT_MS', 15_000),
    idleInTxTimeoutMs: envMs('FM_DB_IDLE_IN_TX_TIMEOUT_MS', 60_000)
  };
}

/** 只建立连接池，不做兼容性检查也不跑迁移（迁移测试用） */
export function openRawDatabase(databaseUrl: string, opts: OpenOptions = {}): Db {
  const t = poolTimeouts();
  // 连接级参数通过 libpq 的 options 传给服务端：每条新连接都带上；指定 schema 时同时把 search_path 指过去
  const serverOptions = [
    ...(opts.schema ? [`-c search_path=${opts.schema}`] : []),
    `-c statement_timeout=${t.statementTimeoutMs}`,
    `-c lock_timeout=${t.lockTimeoutMs}`,
    `-c idle_in_transaction_session_timeout=${t.idleInTxTimeoutMs}`
  ].join(' ');
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: opts.max ?? 10,
    connectionTimeoutMillis: t.connectionTimeoutMillis,
    idleTimeoutMillis: t.idleTimeoutMillis,
    options: serverOptions
  });
  // 空闲连接上的异步错误（例如数据库重启）不能让进程崩溃
  pool.on('error', (err) => console.error('[pg pool] 空闲连接出错:', err.message));
  return buildDb(pool);
}

/** 连接数据库并执行迁移。库结构与当前程序不匹配时抛出 IncompatibleDatabaseError（不会改动库里的数据） */
export async function openDatabase(databaseUrl: string, opts: OpenOptions = {}): Promise<Db> {
  const db = openRawDatabase(databaseUrl, opts);
  try {
    await assertCompatible(db);
    await runMigrations(db);
  } catch (e) {
    await db.close();
    throw e;
  }
  return db;
}

function buildDb(pool: pg.Pool): Db {
  let closed = false;
  return {
    ...queryableOf(pool),
    pool,
    async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(makeTx(client));
        await client.query('COMMIT');
        return result;
      } catch (e) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* 连接已损坏时回滚也会失败，以原始错误为准 */
        }
        throw e;
      } finally {
        client.release();
      }
    },
    async close() {
      // 幂等：重复关闭（例如出错路径与 onClose 都调用）不报错
      if (closed) return;
      closed = true;
      await pool.end();
    }
  };
}

/** 迁移期间持有的会话级咨询锁，防止多个后端实例同时启动时并发执行迁移 */
const MIGRATION_LOCK_KEY = 74_201_001;

export async function runMigrations(db: Db): Promise<void> {
  // 咨询锁是会话级的，必须在同一条连接上加锁、迁移、解锁
  const client = await db.pool.connect();
  const q = queryableOf(client);
  let broken = false; // 连接已损坏（如网络断开）时不能再归还给连接池
  try {
    // 迁移是低频的一次性操作：放宽语句 / 锁等待超时（只影响这条连接）。
    // 多实例同时启动时，后到者要等先到者迁移完才能拿到咨询锁，这个等待不应被业务级的 lock_timeout 打断
    await client.query('SET statement_timeout = 0');
    await client.query('SET lock_timeout = 0');
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await assertCompatible(q);
    await q.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    INTEGER PRIMARY KEY,
        name       TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    const applied = new Set((await q.all<{ version: number }>('SELECT version FROM schema_migrations')).map((r) => r.version));
    for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
      if (applied.has(m.version)) continue;
      // PostgreSQL 的 DDL 是事务性的：迁移 SQL 与版本记录在同一个事务里，失败整体回滚
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (version, name, applied_at) VALUES ($1, $2, $3)', [
          m.version,
          m.name,
          new Date().toISOString()
        ]);
        await client.query('COMMIT');
      } catch (e) {
        try {
          await client.query('ROLLBACK');
        } catch {
          broken = true; // 回滚也失败说明连接已不可用：以迁移的原始错误为准
        }
        throw e;
      }
    }
  } catch (e) {
    // 任何一步出错都不能让连接带着未结束的事务 / 咨询锁回到池里
    if ((e as { code?: string }).code === undefined) broken = true;
    throw e;
  } finally {
    try {
      // 会话级咨询锁：连接若已损坏，服务端会在连接断开时自动释放，这里解锁失败可以忽略
      if (!broken) await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    } catch {
      /* 连接已损坏，销毁即可 */
    } finally {
      // 这条连接上做过 SET statement_timeout = 0 / lock_timeout = 0（会话级），不能放回池里污染后续业务查询：
      // 无论成功与否都销毁它（release(true)），连同会话级设置与咨询锁一起清掉
      client.release(true);
    }
  }
}
