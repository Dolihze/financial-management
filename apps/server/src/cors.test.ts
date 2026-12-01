import { describe, expect, it } from 'vitest';
import { corsOriginCheck, DEV_ORIGINS, effectiveCorsOrigins, parseCorsOrigins, TAURI_ORIGINS } from './cors';

describe('parseCorsOrigins', () => {
  it('未设置 / 空白 → 空数组（Web 同域不需要 CORS）', () => {
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins('')).toEqual([]);
    expect(parseCorsOrigins('  ')).toEqual([]);
  });

  it('逗号分隔，规范化为 origin（小写、去末尾斜杠、保留端口），并去重', () => {
    expect(parseCorsOrigins(' https://FM.example.com/ , https://test.example.com:8443,https://fm.example.com')).toEqual([
      'https://fm.example.com',
      'https://test.example.com:8443'
    ]);
  });

  it('拒绝通配符：带凭据的 CORS 不能通配，放开等于回到「任意来源」', () => {
    expect(() => parseCorsOrigins('*')).toThrow(/通配符/);
    expect(() => parseCorsOrigins('https://*.example.com')).toThrow(/通配符/);
  });

  it('拒绝无法解析、非 http(s)、带路径 / 凭据的来源', () => {
    expect(() => parseCorsOrigins('fm.example.com')).toThrow(/无法解析/);
    expect(() => parseCorsOrigins('ftp://fm.example.com')).toThrow(/http/);
    expect(() => parseCorsOrigins('https://fm.example.com/app')).toThrow(/路径/);
    expect(() => parseCorsOrigins('https://u:p@fm.example.com')).toThrow(/路径/);
    expect(() => parseCorsOrigins('null')).toThrow();
  });
});

describe('effectiveCorsOrigins / corsOriginCheck', () => {
  const run = (allowed: string[], origin: string | undefined) => {
    let out: boolean | undefined;
    corsOriginCheck(allowed)(origin, (_e, allow) => (out = allow));
    return out;
  };

  it('Tauri 桌面端来源始终内置放行（Windows 与 macOS / Linux 两种）', () => {
    const list = effectiveCorsOrigins([], { dev: false });
    expect(list).toEqual([...TAURI_ORIGINS]);
    expect(list).toContain('http://tauri.localhost');
    expect(list).toContain('tauri://localhost');
  });

  it('额外来源叠加；开发环境才加 vite 来源，生产不加', () => {
    expect(effectiveCorsOrigins(['https://fm.example.com'], { dev: false })).toEqual([...TAURI_ORIGINS, 'https://fm.example.com']);
    const dev = effectiveCorsOrigins([], { dev: true });
    for (const o of DEV_ORIGINS) expect(dev).toContain(o);
    expect(effectiveCorsOrigins([], { dev: false })).not.toContain(DEV_ORIGINS[0]);
  });

  it('白名单内放行，白名单外拒绝，没有 Origin 头（同源 / curl）放行', () => {
    const allowed = effectiveCorsOrigins(['https://fm.example.com'], { dev: false });
    expect(run(allowed, 'https://fm.example.com')).toBe(true);
    expect(run(allowed, 'http://tauri.localhost')).toBe(true);
    expect(run(allowed, 'https://evil.example.com')).toBe(false);
    expect(run(allowed, 'https://fm.example.com.evil.com')).toBe(false);
    expect(run(allowed, 'null')).toBe(false);
    expect(run(allowed, undefined)).toBe(true);
  });
});