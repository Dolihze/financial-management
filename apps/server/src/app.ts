import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { defaultAttachmentsDir, type AppConfig } from './config';
import { openDatabase, type Db } from './db/database';
import { registerAccountRoutes } from './routes/accounts';
import { registerAttachmentRoutes } from './routes/attachments';
import { registerBatchRoutes } from './routes/batches';
import { registerCategoryRoutes } from './routes/categories';
import { registerContractRoutes } from './routes/contracts';
import { registerCounterpartyRoutes } from './routes/counterparties';
import { registerImportRoutes } from './routes/imports';
import { registerOverviewRoutes } from './routes/overview';
import { registerProjectRoutes } from './routes/projects';
import { registerRegionRoutes } from './routes/regions';
import { registerTransactionRoutes } from './routes/transactions';
import { AccountService } from './services/accountService';
import { AttachmentService } from './services/attachmentService';
import { BatchService } from './services/batchService';
import { CategoryService } from './services/categoryService';
import { ContractService } from './services/contractService';
import { CounterpartyService } from './services/counterpartyService';
import { ImportService } from './services/importService';
import { OverviewService } from './services/overviewService';
import { ProjectService } from './services/projectService';
import { RegionService } from './services/regionService';
import { TransactionService } from './services/transactionService';
import { AppError } from './utils';

export interface Services {
  accounts: AccountService;
  attachments: AttachmentService;
  batches: BatchService;
  categories: CategoryService;
  contracts: ContractService;
  counterparties: CounterpartyService;
  transactions: TransactionService;
  imports: ImportService;
  overview: OverviewService;
  projects: ProjectService;
  regions: RegionService;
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
  } = {}
): Promise<BuiltApp> {
  const ownsDb = !opts.db;
  const db = opts.db ?? (await openDatabase(config.databaseUrl));
  const attachmentsDir = config.attachmentsDir ?? defaultAttachmentsDir();
  const services: Services = {
    accounts: new AccountService(db, config.deviceId),
    attachments: new AttachmentService(db, config.deviceId, attachmentsDir),
    batches: new BatchService(db, config.deviceId),
    categories: new CategoryService(db, config.deviceId),
    contracts: new ContractService(db, config.deviceId),
    counterparties: new CounterpartyService(db, config.deviceId),
    transactions: new TransactionService(db, config.deviceId, attachmentsDir),
    imports: new ImportService(db, config.deviceId, attachmentsDir),
    overview: new OverviewService(db, config.deviceId),
    projects: new ProjectService(db, config.deviceId, attachmentsDir),
    regions: new RegionService(db, config.deviceId)
  };
  await services.categories.seedDefaults();

  const app = Fastify({ logger: opts.logger ?? false });

  // Tauri WebView 的 Origin 为 tauri://localhost 或 http://tauri.localhost，开发时为 vite 端口
  await app.register(cors, { origin: true });
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024 } });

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

  app.get('/api/health', async () => ({ ok: true, time: new Date().toISOString() }));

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

  return { app, db, services };
}
