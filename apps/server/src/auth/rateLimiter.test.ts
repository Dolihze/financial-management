import { describe, expect, it } from 'vitest';
import { RateLimiter } from './rateLimiter';

describe('RateLimiter（滑动窗口）', () => {
  const make = (max: number, windowMs: number, extra: { maxKeys?: number } = {}) => {
    let t = 1_000_000;
    const lim = new RateLimiter({ max, windowMs, now: () => t, ...extra });
    return { lim, advance: (ms: number) => (t += ms) };
  };

  it('窗口内不超过 max 次放行，超过则拒绝并给出等待时间', () => {
    const { lim } = make(3, 60_000);
    for (let i = 0; i < 3; i++) expect(lim.hit('ip').allowed).toBe(true);
    const r = lim.hit('ip');
    expect(r.allowed).toBe(false);
    expect(r.retryAfterMs).toBeGreaterThan(0);
    expect(r.retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  it('不同的键互不影响', () => {
    const { lim } = make(1, 60_000);
    expect(lim.hit('a').allowed).toBe(true);
    expect(lim.hit('b').allowed).toBe(true);
    expect(lim.hit('a').allowed).toBe(false);
  });

  it('窗口滑过之后恢复放行', () => {
    const { lim, advance } = make(2, 10_000);
    lim.hit('ip');
    lim.hit('ip');
    expect(lim.hit('ip').allowed).toBe(false);
    advance(10_001);
    expect(lim.hit('ip').allowed).toBe(true);
  });

  it('被拒绝的请求也计入：持续狂刷不会因为被拒而「自动解封」', () => {
    const { lim, advance } = make(2, 10_000);
    lim.hit('ip');
    lim.hit('ip');
    for (let i = 0; i < 5; i++) {
      advance(1_000);
      expect(lim.hit('ip').allowed).toBe(false);
    }
  });

  it('retryAfterMs 精确：最早一次记录滑出窗口时才可再试', () => {
    const { lim, advance } = make(2, 10_000);
    lim.hit('ip'); // t0
    advance(4_000);
    lim.hit('ip'); // t0+4s
    advance(1_000);
    const r = lim.hit('ip'); // t0+5s，第 3 次 → 被拒；要等 t0 滑出（t0+10s），即还需 5s
    expect(r.allowed).toBe(false);
    expect(r.retryAfterMs).toBe(5_000);
  });

  it('reset 清掉某个键', () => {
    const { lim } = make(1, 60_000);
    lim.hit('ip');
    expect(lim.hit('ip').allowed).toBe(false);
    lim.reset('ip');
    expect(lim.hit('ip').allowed).toBe(true);
  });

  it('键数有上限：海量不同键不会撑爆内存（先清过期，再丢最旧）', () => {
    const { lim } = make(5, 60_000, { maxKeys: 100 });
    for (let i = 0; i < 1_000; i++) lim.hit(`ip-${i}`);
    expect(lim.size).toBeLessThanOrEqual(100);
  });
});