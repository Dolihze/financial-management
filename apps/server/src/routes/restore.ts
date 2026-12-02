import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { access, actorOf } from '../auth/plugin';
import { MAX_RESTORE_UPLOAD_BYTES, RESTORE_CONFIRM_TEXT, type RestoreService } from '../services/restoreService';
import { AppError } from '../utils';

const restoreBody = z.object({
  source: z.enum(['existing', 'upload']),
  file: z.string().min(1).max(200),
  confirm: z.string().max(50)
});

/**
 * 网页恢复备份（仅管理员，权限复用 `user:manage`）。
 * 恢复是「换库」：先自动做还原点备份，旧库保留，失败回滚；见 deploy/backup/restore_worker.sh 与部署手册。
 */
export function registerRestoreRoutes(app: FastifyInstance, restore: RestoreService): void {
  // 恢复进度。页面每隔几秒轮询；到达终态时顺手把结果补记进审计（恢复成功后当前库已换成备份，请求时写的审计不在里面）
  app.get('/api/backups/restore', { config: access('user:manage') }, async (req) => {
    const st = await restore.status();
    if (st.last && (st.last.phase === 'done' || st.last.phase === 'failed')) {
      // 登录状态来自备份：恢复成功后发起恢复的管理员的会话可能已失效，此时请求会在鉴权处 401，不会走到这里
      await restore.recordOutcome(actorOf(req)).catch(() => undefined);
    }
    return { ...st, confirmText: RESTORE_CONFIRM_TEXT, maxUploadBytes: MAX_RESTORE_UPLOAD_BYTES };
  });

  // 上传一份本机下载的备份（multipart，字段名 file）。流式写盘，先校验文件头；返回 uploadId，再用它发起恢复
  app.post('/api/backups/restore/upload', { config: access('user:manage') }, async (req, reply) => {
    const file = await req.file({ limits: { fileSize: MAX_RESTORE_UPLOAD_BYTES } });
    if (!file) throw new AppError('请选择要上传的备份文件');
    const res = await restore.receiveUpload(actorOf(req), file.filename ?? '', file.file, () => file.file.truncated);
    return reply.status(201).send(res);
  });

  // 发起恢复：必须带确认词；来源是服务器上已有的备份文件名，或刚上传得到的 uploadId
  app.post('/api/backups/restore', { config: access('user:manage') }, async (req, reply) => {
    const body = restoreBody.parse(req.body);
    return reply.status(202).send(await restore.requestRestore(actorOf(req), body));
  });
}
