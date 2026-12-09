import { describe, expect, it } from 'vitest';
import { buildUrl, DEV_BASE, normalizeServerUrl, parseServerUrl, PROD_SERVER_URL, resolveServerUrl } from './serverUrl';

describe('resolveServerUrl', () => {
  it('正式服务器地址写死为 https://www.hfqx.tech（且是合法的 https 地址）', () => {
    expect(PROD_SERVER_URL).toBe('https://www.hfqx.tech');
    expect(parseServerUrl(PROD_SERVER_URL)).toBe(PROD_SERVER_URL);
  });

  it('Tauri 生产版：没有构建时覆盖 → 固定连正式服务器，绝不回退到 127.0.0.1，也不要求用户填写', () => {
    const url = resolveServerUrl({ isDev: false, isTauri: true });
    expect(url).toBe(PROD_SERVER_URL);
    expect(url).not.toMatch(/127\.0\.0\.1|localhost/);
    expect(resolveServerUrl({ buildTime: '', isDev: false, isTauri: true })).toBe(PROD_SERVER_URL);
  });

  it('Tauri：构建时 VITE_API_BASE 可临时覆盖（联调测试服务器），末尾斜杠会被去掉', () => {
    expect(resolveServerUrl({ buildTime: 'https://b.example.com/', isDev: false, isTauri: true })).toBe('https://b.example.com');
  });

  it('Web 生产版：没配 VITE_API_BASE → 同源（空串，不使用写死的桌面端地址）；配了就用它', () => {
    expect(resolveServerUrl({ isDev: false, isTauri: false })).toBe('');
    expect(resolveServerUrl({ buildTime: 'https://api.example.com', isDev: false, isTauri: false })).toBe('https://api.example.com');
  });

  it('开发环境：没有别的来源时用固定开发地址（桌面开发窗口也连本机后端）；构建时地址仍可覆盖', () => {
    expect(resolveServerUrl({ isDev: true, isTauri: false })).toBe(DEV_BASE);
    expect(resolveServerUrl({ isDev: true, isTauri: true })).toBe(DEV_BASE);
    expect(resolveServerUrl({ buildTime: 'http://127.0.0.1:9', isDev: true, isTauri: false })).toBe('http://127.0.0.1:9');
  });
});

describe('parseServerUrl（用户输入校验）', () => {
  it('接受 https 地址，规范化为 origin（去掉末尾斜杠，保留端口）', () => {
    expect(parseServerUrl('https://fm.example.com')).toBe('https://fm.example.com');
    expect(parseServerUrl('  https://fm.example.com/  ')).toBe('https://fm.example.com');
    expect(parseServerUrl('https://fm.example.com:8443')).toBe('https://fm.example.com:8443');
  });

  it('本机地址允许 http（便于联调），远程地址必须 https', () => {
    expect(parseServerUrl('http://127.0.0.1:17890')).toBe('http://127.0.0.1:17890');
    expect(parseServerUrl('http://localhost:3000')).toBe('http://localhost:3000');
    expect(() => parseServerUrl('http://fm.example.com')).toThrow(/https/);
    expect(() => parseServerUrl('http://192.168.1.5:17890')).toThrow(/https/);
  });

  it('拒绝空值、格式错误、非 http(s)、带路径 / 查询 / 凭据', () => {
    expect(() => parseServerUrl('')).toThrow('请输入服务器地址');
    expect(() => parseServerUrl('   ')).toThrow('请输入服务器地址');
    expect(() => parseServerUrl('fm.example.com')).toThrow(/格式不正确/);
    expect(() => parseServerUrl('ftp://fm.example.com')).toThrow(/http/);
    expect(() => parseServerUrl('javascript:alert(1)')).toThrow();
    expect(() => parseServerUrl('https://fm.example.com/api')).toThrow(/路径/);
    expect(() => parseServerUrl('https://fm.example.com/?a=1')).toThrow(/路径/);
    expect(() => parseServerUrl('https://u:p@fm.example.com')).toThrow(/用户名/);
  });
});

describe('normalizeServerUrl / buildUrl', () => {
  it('去掉首尾空白与多余斜杠', () => {
    expect(normalizeServerUrl(' https://a.com// ')).toBe('https://a.com');
    expect(normalizeServerUrl('')).toBe('');
  });

  it('绝对地址：拼接路径', () => {
    expect(buildUrl('https://a.com', '/api/x', 'https://page.com').href).toBe('https://a.com/api/x');
  });

  it('同源（空串）：相对路径基于页面 origin，不会像 new URL(path) 那样抛错', () => {
    const u = buildUrl('', '/api/x', 'https://page.example.com');
    expect(u.href).toBe('https://page.example.com/api/x');
    u.searchParams.set('a', '1');
    expect(u.search).toBe('?a=1');
  });
});