import { describe, expect, it } from 'vitest';
import { DEFAULT_PORT, devDatabaseUrl, getDemoDatabaseUrl, parseDatabaseUrl, parsePort } from './config';

describe('parsePort', () => {
  it('未设置或空白时使用默认端口', () => {
    expect(parsePort(undefined)).toBe(DEFAULT_PORT);
    expect(parsePort('')).toBe(DEFAULT_PORT);
    expect(parsePort('  ')).toBe(DEFAULT_PORT);
  });

  it('接受合法端口（含 Tauri 随机分配的高位端口）', () => {
    expect(parsePort('1')).toBe(1);
    expect(parsePort('51234')).toBe(51234);
    expect(parsePort('65535')).toBe(65535);
  });

  it('非法值直接报错，而不是得到 NaN', () => {
    expect(() => parsePort('abc')).toThrow(/FM_PORT/);
    expect(() => parsePort('0')).toThrow();
    expect(() => parsePort('65536')).toThrow();
    expect(() => parsePort('-1')).toThrow();
    expect(() => parsePort('80.5')).toThrow();
  });
});

describe('parseDatabaseUrl', () => {
  it('未设置或空白时报错，并提示设置 DATABASE_URL', () => {
    expect(() => parseDatabaseUrl(undefined)).toThrow(/DATABASE_URL/);
    expect(() => parseDatabaseUrl('  ')).toThrow(/DATABASE_URL/);
  });

  it('只接受 postgres:// 或 postgresql://（含首尾空白）', () => {
    expect(parseDatabaseUrl('postgres://u:p@h:5432/db')).toBe('postgres://u:p@h:5432/db');
    expect(parseDatabaseUrl('  postgresql://u:p@h/db ')).toBe('postgresql://u:p@h/db');
    expect(() => parseDatabaseUrl('mysql://u:p@h/db')).toThrow(/postgres/);
    expect(() => parseDatabaseUrl('finance.db')).toThrow(/postgres/);
  });
});

describe('开发 / 演示库连接串', () => {
  it('真实开发库与演示库在同一个本地 PG 实例里，但是是两个不同的数据库', () => {
    const dev = new URL(devDatabaseUrl());
    const demo = new URL(getDemoDatabaseUrl());
    expect(dev.host).toBe(demo.host);
    expect(dev.hostname).toBe('127.0.0.1');
    expect(dev.pathname).not.toBe(demo.pathname);
    expect(demo.pathname).toContain('demo');
  });
});
