/**
 * 进程内滑动窗口限流器（单实例够用；多实例时各实例各自计数，上限相当于乘以实例数，
 * 要严格全局限流需要改成数据库 / Redis 方案）。
 *
 * - 内存有上限：键数超过 maxKeys 时先清理过期键，仍超限则丢弃最旧的键，防止攻击者用海量不同 IP / 用户名撑爆内存；
 * - 时间用可注入的 now()，便于测试；
 * - 不起定时器（不会拖住进程退出），过期键在写入时顺带清理。
 */
export interface RateLimiterOptions {
  /** 窗口内最多允许的次数 */
  max: number;
  /** 窗口长度（毫秒） */
  windowMs: number;
  /** 最多同时跟踪的键数 */
  maxKeys?: number;
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  /** 被拒绝时：多久后可再试（毫秒，向上取整到整秒由调用方处理） */
  retryAfterMs: number;
}

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(opts: RateLimiterOptions) {
    this.max = opts.max;
    this.windowMs = opts.windowMs;
    this.maxKeys = opts.maxKeys ?? 10_000;
    this.now = opts.now ?? Date.now;
  }

  /** 记一次请求；超过上限返回 allowed=false（被拒绝的请求也计入，持续狂刷会一直被拒） */
  hit(key: string): RateLimitResult {
    const now = this.now();
    const cutoff = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    list.push(now);
    this.hits.delete(key); // 重新插入以保持 Map 的插入顺序 = 最近活跃顺序
    this.hits.set(key, list);
    if (this.hits.size > this.maxKeys) this.evict(cutoff);
    if (list.length <= this.max) return { allowed: true, retryAfterMs: 0 };
    // 最早的有效记录滑出窗口后，计数才会降到上限以内
    const releaseAt = list[list.length - 1 - this.max]! + this.windowMs;
    return { allowed: false, retryAfterMs: Math.max(0, releaseAt - now) };
  }

  /** 清理过期键；仍超限则从最旧的键开始丢弃 */
  private evict(cutoff: number): void {
    for (const [k, list] of this.hits) {
      if (list[list.length - 1]! <= cutoff) this.hits.delete(k);
    }
    for (const k of this.hits.keys()) {
      if (this.hits.size <= this.maxKeys) break;
      this.hits.delete(k);
    }
  }

  /**
   * 只读查询：该键在窗口内是否已经「满额」（记录数 ≥ max），不计入新的一次。
   * 用于「失败满 N 次后锁定」这类场景：先 peek 判断是否已锁，失败后再 hit 记一次。
   */
  peek(key: string): boolean {
    const list = this.hits.get(key);
    if (!list) return false;
    const cutoff = this.now() - this.windowMs;
    return list.filter((t) => t > cutoff).length >= this.max;
  }

  /** 清掉某个键（如登录成功后重置） */
  reset(key: string): void {
    this.hits.delete(key);
  }

  get size(): number {
    return this.hits.size;
  }
}