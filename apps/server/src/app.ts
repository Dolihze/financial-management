import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { defaultAttachmentsDir, type AppConfig } from './config';
import { AuthService } from './auth/authService';
import { installAuth } from './auth/plugin';
import { parseJwtSecret } from './auth/tokens';
import { corsOriginCheck, effectiveCorsOrigins } from './cors';
import { startMaintenance } from './maintenance';
import { applyServerTimeouts, fastifyOptions, installIdleConnectionReaper, installSecurityHeaders, MULTIPART_LIMITS } from './hardening';
import { openDatabase, type Db } from './db/database';
import { registerAccountRoutes } from './routes/accounts';
import { registerAttachmentRoutes } from './routes/attachments';
import { registerAuditRoutes } from './routes/audit';
import { registerAuthRoutes } from './routes/auth';
import { registerBackupRoutes } from './routes/backups';
import { registerBatchRoutes } from './routes/batches';
import { registerCategoryRoutes } from './routes/categories';
import { registerContractRoutes } from './routes/contracts';
import { registerCounterpartyRoutes } from './routes/counterparties';
import { registerImportRoutes } from './routes/imports';
import { registerOverviewRoutes } from './routes/overview';
import { registerProjectRoutes } from './routes/projects';
import { registerRegionRoutes } from './routes/regions';
import { registerRestoreRoutes } from './routes/restore';
import { registerTransactionRoutes } from './routes/transactions';
import { AccountService } from './services/accountService';
import { AttachmentService } from './services/attachmentService';
import { BackupService } from './services/backupService';
import { BatchService } from './services/batchService';
import { LocalBlobStore } from './services/blobStore';
import { CategoryService } from './services/categoryService';
import { ContractService } from './services/contractService';
import { CounterpartyService } from './services/counterpartyService';
import { ImportService } from './services/importService';
import { OverviewService } from './services/overviewService';
import { ProjectService } from './services/projectService';
import { RegionService } from './services/regionService';
import { RestoreService } from './services/restoreService';
import { TransactionService } from './services/transactionService';
import { AppError } from './utils';

/** 就绪探针查库的超时：要明显短于编排器 / 负载均衡的探测超时（通常 3~5 秒） */
const READY_CHECK_TIMEOUT_MS = 2000;

export interface Services {
  auth: AuthService;
  accounts: AccountService;
  attachments: AttachmentService;
  backups: BackupService;
  batches: BatchService;
  categories: CategoryService;
  contracts: ContractService;
  counterparties: CounterpartyService;
  transactions: TransactionService;
  imports: ImportService;
  overview: OverviewService;
  projects: ProjectService;
  regions: RegionService;
  restore: RestoreService;
}

export interface BuiltApp {
  app: FastifyInstance;
  db: Db;
  services: Services;
}

export async function buildApp(
  config: AppConfig,
  opts: {
    logger?: boolean;
    /** 测试用：直接传入已经建好（并迁移完）的 Db，buildApp 不再自己连库，关闭时也不负责关它 */
    db?: Db;
    /** 是否启动后台维护任务（清理过期会话）。生产入口 main.ts 开启；测试默认关闭，避免定时器干扰 */
    maintenance?: boolean;
  } = {}
): Promise<BuiltApp> {
  const ownsDb = !opts.db;
  const db = opts.db ?? (await openDatabase(config.databaseUrl));
  const store = config.blobStore ?? new LocalBlobStore(config.attachmentsDir ?? defaultAttachmentsDir());
  const services: Services = {
    auth: new AuthService(db, parseJwtSecret(config.jwtSecret)),
    accounts: new AccountService(db),
    attachments: new AttachmentService(db, store),
    backups: new BackupService(db, config.backupDir),
    batches: new BatchService(db),
    categories: new CategoryService(db),
    contracts: new ContractService(db),
    counterparties: new CounterpartyService(db),
    transactions: new TransactionService(db, store),
    imports: new ImportService(db, store),
    overview: new OverviewService(db),
    projects: new ProjectService(db, store),
    regions: new RegionService(db),
    restore: new RestoreService(db, config.backupDir)
  };
  await services.categories.seedDefaults();
  // 用户表为空时，用环境变量里的账号创建第一个管理员（之后不再读取）
  await services.auth.bootstrapAdmin(config.bootstrapAdmin?.username, config.bootstrapAdmin?.password);

  const app = Fastify(fastifyOptions({ logger: opts.logger ?? false, trustProxy: config.trustProxy }));
  applyServerTimeouts(app.server);
  installIdleConnectionReaper(app);
  installSecurityHeaders(app);

  // CORS 白名单：Tauri 桌面端来源（内置）+ FM_CORS_ORIGINS；开发环境（未启用 Secure Cookie）额外放行 vite 开发服务器。
  // 不在白名单的来源收不到任何 CORS 头，绝不反射任意来源。
  const allowedOrigins = effectiveCorsOrigins(config.corsOrigins, { dev: !config.secureCookie });
  await app.register(cors, {
    origin: corsOriginCheck(allowedOrigins),
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    maxAge: 600
  });
  await app.register(cookie);
  await app.register(multipart, { limits: MULTIPART_LIMITS });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ code: err.code, message: err.message });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ code: 'VALIDATION', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    }
    // Fastify 自身的客户端错误（如请求体不是合法 JSON）保持 4xx，不要吞成 500
    const status = (err as { statusCode?: number }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.status(status).send({ code: 'BAD_REQUEST', message: '请求格式不正确' });
    }
    app.log.error(err);
    return reply.status(500).send({ code: 'INTERNAL', message: '服务器内部错误' });
  });

  // 鉴权必须先于所有业务路由安装：每个路由必须声明访问级别，漏声明则启动失败
  installAuth(app, services.auth);

  // 存活探针：只说明进程活着、能处理 HTTP，不查库。数据库抖动时不应该让编排器把容器反复重启（重启也解决不了数据库问题）
  app.get('/api/health', { config: { access: 'public' } }, async () => ({ ok: true, time: new Date().toISOString() }));

  // 就绪探针：数据库能连通才算就绪（查一次 SELECT 1，带短超时快速失败）。
  // 给负载均衡 / 监控告警用：不就绪时只摘流量与告警，不重启。响应不含任何内部细节。
  app.get('/api/ready', { config: { access: 'public' } }, async (_req, reply) => {
    try {
      await Promise.race([
        db.get('SELECT 1 AS ok'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), READY_CHECK_TIMEOUT_MS).unref())
      ]);
      return { ok: true, time: new Date().toISOString() };
    } catch (e) {
      app.log.warn({ err: e }, '就绪检查失败：数据库不可用');
      return reply.status(503).send({ ok: false, code: 'NOT_READY', message: '服务暂不可用' });
    }
  });

  registerAuthRoutes(app, services.auth, { secureCookie: config.secureCookie, ...(config.authRateLimit ? { rateLimit: config.authRateLimit } : {}) });
  registerAuditRoutes(app, db);
  registerBackupRoutes(app, services.backups);
  registerRestoreRoutes(app, services.restore);
  registerAccountRoutes(app, services);
  registerBatchRoutes(app, services);
  registerCategoryRoutes(app, services);
  registerCounterpartyRoutes(app, services);
  registerTransactionRoutes(app, services);
  registerAttachmentRoutes(app, services);
  registerImportRoutes(app, services);
  registerOverviewRoutes(app, services);
  registerProjectRoutes(app, services);
  registerContractRoutes(app, services);
  registerRegionRoutes(app, services);

  app.addHook('onClose', async () => {
    if (ownsDb) await db.close();
  });

  // onClose 钩子按注册的相反顺序执行：维护任务在数据库关闭钩子之后注册，所以关闭时先停定时器、再关数据库池
  if (opts.maintenance) startMaintenance(app, db);

  return { app, db, services };
}
