import { buildApp } from './app';
import { loadConfig } from './config';
import { describeDatabaseError, EXIT_INCOMPATIBLE_DB, IncompatibleDatabaseError, redactUrl } from './db/database';

async function main(): Promise<void> {
  const config = loadConfig();
  let built;
  try {
    built = await buildApp(config, { logger: true });
  } catch (err) {
    if (err instanceof IncompatibleDatabaseError) {
      // 明确提示写到 stderr（连接串里的密码已去掉）
      console.error(`\n[数据库不兼容]\n${describeDatabaseError(err, config.databaseUrl)}\n`);
      process.exit(EXIT_INCOMPATIBLE_DB);
    }
    throw err;
  }
  const { app } = built;

  const shutdown = async (signal: string) => {
    app.log.info(`收到 ${signal}，正在关闭...`);
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // Tauri 在关闭窗口时会关闭 sidecar 的 stdin；监听到即退出，避免残留后台进程
  if (process.env.FM_EXIT_ON_STDIN_CLOSE === '1') {
    process.stdin.resume();
    process.stdin.on('end', () => void shutdown('stdin-closed'));
  }

  await app.listen({ host: config.host, port: config.port });
  app.log.info(`数据库: ${redactUrl(config.databaseUrl)}`);
  app.log.info(config.blobStore ? '附件存储: 对象存储（OSS / S3 兼容）' : '附件存储: 本地目录（多实例部署前必须改用对象存储）');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
