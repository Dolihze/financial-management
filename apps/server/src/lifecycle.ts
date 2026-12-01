/**
 * 进程生命周期：优雅关闭 + 未捕获异常处理。逻辑抽出来、不直接依赖 process，便于单元测试。
 *
 * 优雅关闭流程（收到 SIGTERM / SIGINT）：
 *   1. 停止接收新连接，等在途请求处理完（Fastify close，已配置 forceCloseConnections: 'idle'，空闲 keep-alive 连接立即断开）；
 *   2. 关闭数据库连接池（onClose 钩子）；
 *   3. 退出码 0。
 * 兜底：超过 SHUTDOWN_TIMEOUT_MS 仍没关完（有长请求 / 连接卡住）则强制退出（退出码 1），
 * 这个时间必须小于编排器的强杀时间（compose 的 stop_grace_period 是 40s），否则兜底来不及生效。
 * 重复收到信号不会重复关闭（第二次 Ctrl+C 之类直接忽略，仍等第一次关闭完成或超时）。
 */
export const SHUTDOWN_TIMEOUT_MS = 30_000;

export interface ShutdownDeps {
  /** 关闭应用（停止收新请求、等在途请求、关数据库池） */
  close: () => Promise<void>;
  exit: (code: number) => void;
  log: (msg: string) => void;
  timeoutMs?: number;
}

/** 创建关闭函数：多次调用只会执行一次 */
export function createShutdown(deps: ShutdownDeps): (reason: string) => Promise<void> {
  let started: Promise<void> | null = null;
  const timeoutMs = deps.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  return (reason: string) => {
    if (started) {
      deps.log(`已在关闭中，忽略重复的 ${reason}`);
      return started;
    }
    deps.log(`收到 ${reason}，正在优雅关闭（最多等待 ${Math.round(timeoutMs / 1000)} 秒）...`);
    started = (async () => {
      const timer = setTimeout(() => {
        deps.log(`优雅关闭超过 ${Math.round(timeoutMs / 1000)} 秒仍未完成，强制退出`);
        deps.exit(1);
      }, timeoutMs);
      try {
        await deps.close();
        clearTimeout(timer);
        deps.log('已关闭');
        deps.exit(0);
      } catch (e) {
        clearTimeout(timer);
        deps.log(`关闭过程出错: ${e instanceof Error ? e.message : String(e)}`);
        deps.exit(1);
      }
    })();
    return started;
  };
}

/**
 * 未捕获的 Promise 拒绝 / 异常：记录日志后走优雅关闭并以非 0 退出，让编排器（restart: unless-stopped）拉起新进程。
 * 不能继续带着未知状态运行，也不能静默吞掉。
 */
export function installCrashHandlers(
  proc: Pick<NodeJS.Process, 'on'>,
  shutdown: (reason: string) => Promise<void>,
  log: (msg: string) => void
): void {
  proc.on('unhandledRejection', (reason) => {
    log(`未处理的 Promise 拒绝: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
    void shutdown('unhandledRejection');
  });
  proc.on('uncaughtException', (err) => {
    log(`未捕获的异常: ${err.stack ?? err.message}`);
    void shutdown('uncaughtException');
  });
}