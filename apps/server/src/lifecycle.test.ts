import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShutdown, installCrashHandlers, SHUTDOWN_TIMEOUT_MS } from './lifecycle';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const make = (close: () => Promise<void>, timeoutMs?: number) => {
  const exit = vi.fn();
  const log = vi.fn();
  const shutdown = createShutdown({ close, exit, log, ...(timeoutMs ? { timeoutMs } : {}) });
  return { shutdown, exit, log };
};

describe('createShutdown（优雅关闭）', () => {
  it('正常关闭：等 close 完成后以 0 退出', async () => {
    let finish!: () => void;
    const { shutdown, exit } = make(() => new Promise<void>((r) => (finish = r)));
    const p = shutdown('SIGTERM');
    expect(exit).not.toHaveBeenCalled(); // 还在等在途请求
    finish();
    await p;
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('close 抛错：以 1 退出（不是 0，也不是未处理的 rejection）', async () => {
    const { shutdown, exit, log } = make(() => Promise.reject(new Error('pool.end 失败')));
    await shutdown('SIGTERM');
    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('pool.end 失败'));
  });

  it('超过时限仍未关完：强制以 1 退出（兜底，避免被编排器强杀）', async () => {
    const { shutdown, exit } = make(() => new Promise<void>(() => undefined), 5_000);
    void shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('关闭成功后不会再触发超时强制退出', async () => {
    const { shutdown, exit } = make(async () => undefined, 5_000);
    await shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('重复信号只关闭一次（close 只被调用一次）', async () => {
    const close = vi.fn(async () => undefined);
    const { shutdown, exit } = make(close);
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT'), shutdown('SIGTERM')]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('关闭兜底时限必须小于 compose 的 stop_grace_period（40s），否则兜底来不及生效', () => {
    expect(SHUTDOWN_TIMEOUT_MS).toBeLessThan(40_000);
  });
});

describe('installCrashHandlers', () => {
  it('unhandledRejection / uncaughtException：记录日志并触发优雅关闭', () => {
    const handlers = new Map<string, (arg: unknown) => void>();
    const proc = { on: (ev: string, fn: (arg: unknown) => void) => void handlers.set(ev, fn) } as unknown as Pick<NodeJS.Process, 'on'>;
    const shutdown = vi.fn(async () => undefined);
    const log = vi.fn();
    installCrashHandlers(proc, shutdown, log);

    handlers.get('unhandledRejection')!(new Error('boom'));
    expect(shutdown).toHaveBeenCalledWith('unhandledRejection');
    handlers.get('uncaughtException')!(new Error('bad'));
    expect(shutdown).toHaveBeenCalledWith('uncaughtException');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('boom'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('bad'));
  });
});