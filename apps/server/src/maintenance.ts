/**
 * 定期维护任务。目前只有一项：清理过期 / 已撤销的登录会话（auth_session 只增不减，长期会无限增长）。
 *
 * 为什么安全：
 * - refresh 重放检测只查「未撤销」会话的 prev_hash（见 authService.refresh）；已撤销或已过期很久的行不参与任何校验；
 * - 只删「过期或撤销」已超过 RETENTION_DAYS（30 天）的行，近期的保留便于排查登录问题；
 * - 审计日志（audit_log）是财务审计记录，**永不删除**，这里不碰它。
 *
 * 多实例安全：用 pg_try_advisory_xact_lock 抢咨询锁，没抢到说明别的实例正在清理，直接跳过。
 * 定时器 unref，不会拖住进程退出；onClose 时停止。
 */
import type { FastifyInstance } from 'fastify';
import type { Db } from './db/database';

/** 已过期 / 已撤销的会话保留多少天后才删除 */
export const SESSION_RETENTION_DAYS = 30;
/** 清理间隔：每 6 小时一次（数据量很小，不需要频繁） */
export const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 启动后延迟多久跑第一次（避开启动高峰） */
export const MAINTENANCE_FIRST_RUN_DELAY_MS = 60 * 1000;

/** 咨询锁的固定 key（hashtext 转成整数）；与其他咨询锁的 key 不会冲突 */
const LOCK_KEY = 'maintenance:purge-sessions';

export interface PurgeResult {
  /** 是否抢到了锁并执行；false = 别的实例正在清理，本次跳过 */
  ran: boolean;
  deleted: number;
}

/** 清理一次。now 可注入（测试用）。 */
export async function purgeStaleSessions(db: Db, now: Date = new Date()): Promise<PurgeResult> {
  const cutoff = new Date(now.getTime() - SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  return db.transaction(async (tx) => {
    const lock = await tx.get<{ ok: boolean }>('SELECT pg_try_advisory_xact_lock(hashtext(?)) AS ok', LOCK_KEY);
    if (!lock?.ok) return { ran: false, deleted: 0 };
    // 条件：撤销时间或过期时间早于 cutoff（二者任一满足，即「已经失效超过 30 天」）；
    // 仍然有效的会话（未撤销且未过期）无论多旧都不会被删
    const { changes } = await tx.run(
      `DELETE FROM auth_session
        WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
           OR (revoked_at IS NULL AND expires_at < ?)`,
      cutoff, cutoff
    );
    return { ran: true, deleted: changes };
  });
}

/** 启动定时清理；返回停止函数。失败只记日志，不影响服务。 */
export function startMaintenance(app: FastifyInstance, db: Db, opts: { intervalMs?: number; firstDelayMs?: number } = {}): () => void {
  const run = async () => {
    try {
      const r = await purgeStaleSessions(db);
      if (r.ran && r.deleted > 0) app.log.info(`已清理 ${r.deleted} 条过期会话记录`);
    } catch (e) {
      app.log.warn({ err: e }, '清理过期会话失败（下次再试）');
    }
  };
  const first = setTimeout(() => void run(), opts.firstDelayMs ?? MAINTENANCE_FIRST_RUN_DELAY_MS);
  const timer = setInterval(() => void run(), opts.intervalMs ?? MAINTENANCE_INTERVAL_MS);
  first.unref();
  timer.unref();
  const stop = () => {
    clearTimeout(first);
    clearInterval(timer);
  };
  app.addHook('onClose', async () => stop());
  return stop;
}