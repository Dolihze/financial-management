import type { FastifyInstance } from 'fastify';
import { access, actorOf } from '../auth/plugin';
import type { BackupService } from '../services/backupService';

/**
 * 数据库备份（仅管理员）。权限复用 `user:manage`：和用户管理、操作日志一样属于管理员专属功能，
 * 角色到权限点的映射只在 @fm/shared 一处，这里不写角色名。
 */
export function registerBackupRoutes(app: FastifyInstance, backups: BackupService): void {
  // 备份列表（最新在前）。未配置 FM_BACKUP_DIR 时 enabled=false，前端据此提示
  app.get('/api/backups', { config: access('user:manage') }, async () => backups.list());

  // 请求备份容器立刻备份一次（异步：返回只代表已通知，完成后刷新列表即可看到新文件）
  app.post('/api/backups/run', { config: access('user:manage') }, async (req, reply) => reply.status(202).send(await backups.requestRun(actorOf(req))));

  // 下载一个备份文件。文件名只接受白名单格式，不允许路径；备份含全部财务数据，所以禁止缓存、禁止被当作页面执行
  app.get('/api/backups/:name/file', { config: access('user:manage') }, async (req, reply) => {
    const { file, stream } = await backups.open(actorOf(req), (req.params as { name: string }).name);
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Length', file.size)
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'no-store')
      .send(stream);
  });
}
