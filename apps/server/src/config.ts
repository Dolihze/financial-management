import { homedir } from 'node:os';
import { join } from 'node:path';
import { validateJwtSecret } from './auth/tokens';
import { parseCorsOrigins } from './cors';
import { S3BlobStore, type BlobStore, type S3BlobStoreOptions } from './services/blobStore';

export interface AppConfig {
  host: string;
  port: number;
  /**
   * PostgreSQL 连接串（postgres://用户:密码@主机:端口/库名）。
   * 生产环境必须通过环境变量 DATABASE_URL 提供；开发环境由 `npm run dev` 自动拉起本地嵌入式 PG 并注入。
   */
  databaseUrl: string;
  /**
   * JWT 签名密钥（环境变量 FM_JWT_SECRET，至少 32 字节的随机串）。缺失或太短后端拒绝启动。
   * 开发环境由 npm run dev 自动注入固定的开发密钥（DEV_JWT_SECRET），生产必须自行配置。
   */
  jwtSecret: string;
  /** 首个管理员（仅在用户表为空时创建，之后不再读取）：环境变量 FM_BOOTSTRAP_ADMIN_USER / FM_BOOTSTRAP_ADMIN_PASSWORD */
  bootstrapAdmin?: { username: string; password: string };
  /** 刷新令牌 Cookie 是否带 Secure：HTTPS 部署必须为 true（FM_COOKIE_SECURE=1）；本机 http 开发为 false */
  secureCookie: boolean;
  /**
   * 是否信任反向代理传来的 X-Forwarded-* 头（FM_TRUST_PROXY=1）。部署在 Nginx / 负载均衡后面时开启，
   * 这样 req.ip / 协议才是真实客户端的；**没有反向代理时必须保持关闭**，否则任何客户端都能伪造来源 IP。
   */
  trustProxy: boolean;
  /**
   * CORS 额外允许的来源（环境变量 FM_CORS_ORIGINS，逗号分隔，如测试域名）。Tauri 桌面端的来源由代码内置、始终放行，
   * Web 与 API 同域时本身不需要 CORS，所以这里可以为空数组；绝不再反射任意来源（见 cors.ts）。
   */
  corsOrigins: string[];
  /** 登录 / 刷新接口的按 IP 限流；缺省用 DEFAULT_AUTH_RATE_LIMIT（routes/auth.ts）。测试可注入更小的值 */
  authRateLimit?: { loginMax: number; refreshMax: number; windowMs: number };
  /**
   * 附件文件的存储实现（本地目录或 OSS 等对象存储）。显式传入时优先（测试注入用）；
   * 否则由 buildApp 按 attachmentsDir / defaultAttachmentsDir() 创建本地目录存储。
   */
  blobStore?: BlobStore;
  /** 本地目录存储的目录。仅在没有 blobStore 时使用；多实例部署必须改用对象存储 */
  attachmentsDir?: string;
  /**
   * 备份文件所在目录（环境变量 FM_BACKUP_DIR）。单机部署里由 backup 容器写入、server 容器共享挂载。
   * 不设置 = 管理员「数据库备份」页面显示未启用（开发 / 托管 RDS 部署不需要）。
   */
  backupDir?: string;
}

/** 附件目录的默认位置：数据目录下的 attachments（开发库）或 attachments-demo（演示库）；可用 FM_ATTACHMENTS_DIR 覆盖 */
export function defaultAttachmentsDir(): string {
  return process.env.FM_ATTACHMENTS_DIR ?? join(defaultDataDir(), 'attachments');
}

/**
 * 开发版固定端口。发布版由 Tauri 选好空闲端口并通过 FM_PORT 传入。
 * 修改时需同步 src-tauri/src/lib.rs 的 DEV_BACKEND_PORT 和 apps/desktop/src/api/http.ts 的 DEV_BASE。
 */
export const DEFAULT_PORT = 17890;

/** 开发用嵌入式 PostgreSQL 的固定端口（只监听 127.0.0.1）。根目录 scripts/dev-*.mjs 里有同样的值，修改时需同步 */
export const DEV_PG_PORT = 54329;

/** 开发用嵌入式 PostgreSQL 里的两个数据库：真实开发库与演示库，互不影响 */
export const DEV_DB_NAME = 'financial_management';
export const DEMO_DB_NAME = 'financial_management_demo';
export const DEV_PG_USER = 'postgres';
export const DEV_PG_PASSWORD = 'fm_dev_password';

/** 开发 / 测试用的固定 JWT 密钥（只允许在非生产环境使用；生产必须设置 FM_JWT_SECRET） */
export const DEV_JWT_SECRET = 'dev-only-jwt-secret-do-not-use-in-production-0123456789';

export function defaultDataDir(): string {
  const base = process.env.APPDATA ?? join(homedir(), '.config');
  return join(process.env.FM_DATA_DIR ?? join(base, 'financial-management'));
}

/** 开发用嵌入式 PostgreSQL 的数据目录 */
export function devPgDataDir(): string {
  return join(defaultDataDir(), 'pgdata');
}

/** 开发用嵌入式 PostgreSQL 里某个数据库的连接串 */
export function devDatabaseUrl(database: string = DEV_DB_NAME): string {
  return `postgres://${DEV_PG_USER}:${DEV_PG_PASSWORD}@127.0.0.1:${DEV_PG_PORT}/${database}`;
}

/** 演示库的连接串（开发用嵌入式 PG 里的 financial_management_demo） */
export function getDemoDatabaseUrl(): string {
  return devDatabaseUrl(DEMO_DB_NAME);
}

/** 解析端口：未设置时用默认值；非法值直接报错，避免带着 NaN 去监听 */
export function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`FM_PORT 必须是 1-65535 的整数，当前值: ${JSON.stringify(raw)}`);
  }
  return port;
}

/** 解析数据库连接串：必须是 postgres:// 或 postgresql://，否则直接报错（不要带着错误配置去连库） */
export function parseDatabaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') {
    throw new Error('未配置数据库：请设置环境变量 DATABASE_URL（例如 postgres://用户:密码@主机:5432/库名）。开发环境请用 npm run dev 启动。');
  }
  const url = raw.trim();
  if (!/^postgres(ql)?:\/\//i.test(url)) {
    throw new Error('DATABASE_URL 必须以 postgres:// 或 postgresql:// 开头');
  }
  return url;
}

/** OSS 相关环境变量名（任意一个被设置就视为启用对象存储，此时必填项必须齐全） */
const OSS_ENV_KEYS = [
  'FM_OSS_BUCKET',
  'FM_OSS_REGION',
  'FM_OSS_ENDPOINT',
  'FM_OSS_ACCESS_KEY_ID',
  'FM_OSS_ACCESS_KEY_SECRET',
  'FM_OSS_PREFIX',
  'FM_OSS_FORCE_PATH_STYLE'
] as const;

/**
 * 解析附件存储配置：
 * - 所有 FM_OSS_* 都没设置 → 本地目录（开发 / 单机）；
 * - 设置了任意一个 → 启用 OSS（S3 兼容），FM_OSS_BUCKET / FM_OSS_REGION / FM_OSS_ACCESS_KEY_ID /
 *   FM_OSS_ACCESS_KEY_SECRET 缺一个就报错拒绝启动（不要因为漏配一半而悄悄退回本地磁盘）。
 */
export function parseBlobStoreEnv(env: NodeJS.ProcessEnv): { kind: 'local' } | { kind: 'oss'; options: S3BlobStoreOptions } {
  const val = (k: string): string | undefined => {
    const v = env[k]?.trim();
    return v ? v : undefined;
  };
  if (!OSS_ENV_KEYS.some((k) => val(k) !== undefined)) return { kind: 'local' };

  const required = ['FM_OSS_BUCKET', 'FM_OSS_REGION', 'FM_OSS_ACCESS_KEY_ID', 'FM_OSS_ACCESS_KEY_SECRET'] as const;
  const missing = required.filter((k) => val(k) === undefined);
  if (missing.length > 0) {
    throw new Error(`对象存储配置不完整：缺少 ${missing.join('、')}。要使用 OSS 必须同时配置 bucket、region 和访问密钥；不使用请清除全部 FM_OSS_* 变量。`);
  }
  const endpoint = val('FM_OSS_ENDPOINT');
  if (endpoint !== undefined && !/^https?:\/\//i.test(endpoint)) {
    throw new Error('FM_OSS_ENDPOINT 必须以 http:// 或 https:// 开头（例如 https://oss-cn-hangzhou.aliyuncs.com）');
  }
  const pathStyle = val('FM_OSS_FORCE_PATH_STYLE');
  if (pathStyle !== undefined && pathStyle !== '0' && pathStyle !== '1') {
    throw new Error('FM_OSS_FORCE_PATH_STYLE 只能是 0 或 1');
  }
  const prefix = val('FM_OSS_PREFIX');
  return {
    kind: 'oss',
    options: {
      bucket: val('FM_OSS_BUCKET')!,
      region: val('FM_OSS_REGION')!,
      accessKeyId: val('FM_OSS_ACCESS_KEY_ID')!,
      secretAccessKey: val('FM_OSS_ACCESS_KEY_SECRET')!,
      // 阿里云 OSS 要求虚拟主机风格（默认）；MinIO 等本地联调才需要路径风格
      forcePathStyle: pathStyle === '1',
      ...(endpoint ? { endpoint } : {}),
      ...(prefix ? { prefix } : {})
    }
  };
}

function bootstrapFromEnv(): { bootstrapAdmin?: { username: string; password: string } } {
  const username = process.env.FM_BOOTSTRAP_ADMIN_USER;
  const password = process.env.FM_BOOTSTRAP_ADMIN_PASSWORD;
  return username && password ? { bootstrapAdmin: { username, password } } : {};
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  // 显式传入 blobStore / attachmentsDir 的调用方（测试等）不读取 OSS 环境变量
  const storage = overrides.blobStore || overrides.attachmentsDir ? ({ kind: 'local' } as const) : parseBlobStoreEnv(process.env);
  return {
    // 开发默认只监听本机回环地址；上线部署（容器 / 云服务器）通过 FM_HOST=0.0.0.0 对外监听，并置于 HTTPS 反向代理之后
    host: process.env.FM_HOST ?? '127.0.0.1',
    port: parsePort(process.env.FM_PORT),
    databaseUrl: overrides.databaseUrl ?? parseDatabaseUrl(process.env.DATABASE_URL),
    jwtSecret: overrides.jwtSecret ?? validateJwtSecret(process.env.FM_JWT_SECRET), // 校验规则只在 auth/tokens.ts 一处
    ...bootstrapFromEnv(),
    secureCookie: process.env.FM_COOKIE_SECURE === '1',
    trustProxy: process.env.FM_TRUST_PROXY === '1',
    corsOrigins: parseCorsOrigins(process.env.FM_CORS_ORIGINS),
    ...(process.env.FM_BACKUP_DIR?.trim() ? { backupDir: process.env.FM_BACKUP_DIR.trim() } : {}),
    ...(storage.kind === 'oss' ? { blobStore: new S3BlobStore(storage.options) } : {}),
    ...overrides
  };
}
