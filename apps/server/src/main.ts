import { buildApp } from './app';
import { loadConfig } from './config';
import { describeDatabaseError, EXIT_INCOMPATIBLE_DB, IncompatibleDatabaseError, redactUrl } from './db/database';
import { createShutdown, installCrashHandlers } from './lifecycle';

async function main(): Promise<void> {
  const config = loadConfig();
  let built;
  try {
    built = await buildApp(config, { logger: true, maintenance: true });
  } catch (err) {
    if (err instanceof IncompatibleDatabaseError) {
      // 明确提示写到 stderr（连接串里的密码已去掉）
      console.error(`\n[数据库不兼容]\n${describeDatabaseError(err, config.databaseUrl)}\n`);
      process.exit(EXIT_INCOMPATIBLE_DB);
    }
    throw err;
  }
  const { app } = built;

  // 优雅关闭：收到 SIGTERM / SIGINT 后停止收新请求、等在途请求完成、关闭数据库池；超时兜底强制退出（见 lifecycle.ts）
  const shutdown = createShutdown({
    close: () => app.close(),
    exit: (code) => process.exit(code),
    log: (msg) => app.log.info(msg)
  });
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // 未处理的异常 / Promise 拒绝：记录后优雅关闭并以非 0 退出，由编排器（restart: unless-stopped）拉起新进程
  installCrashHandlers(process, shutdown, (msg) => app.log.error(msg));
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`数据库: ${redactUrl(config.databaseUrl)}`);
  app.log.info(config.blobStore ? '附件存储: 对象存储（OSS / S3 兼容）' : '附件存储: 本地目录（多实例部署前必须改用对象存储）');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
