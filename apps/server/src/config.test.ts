import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PORT, devDatabaseUrl, getDemoDatabaseUrl, loadConfig, parseBlobStoreEnv, parseDatabaseUrl, parsePort } from './config';
import { LocalBlobStore, S3BlobStore } from './services/blobStore';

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

describe('parseBlobStoreEnv（附件存储配置）', () => {
  const full = {
    FM_OSS_BUCKET: 'fm-prod',
    FM_OSS_REGION: 'oss-cn-hangzhou',
    FM_OSS_ACCESS_KEY_ID: 'AKID',
    FM_OSS_ACCESS_KEY_SECRET: 'SECRET'
  };

  it('没有任何 FM_OSS_* 变量 → 本地目录', () => {
    expect(parseBlobStoreEnv({})).toEqual({ kind: 'local' });
    expect(parseBlobStoreEnv({ FM_OSS_BUCKET: '  ', FM_OSS_PREFIX: '' })).toEqual({ kind: 'local' });
  });

  it('必填项齐全 → 启用 OSS，默认虚拟主机风格，可选项按需带上', () => {
    const r = parseBlobStoreEnv(full);
    expect(r).toEqual({
      kind: 'oss',
      options: { bucket: 'fm-prod', region: 'oss-cn-hangzhou', accessKeyId: 'AKID', secretAccessKey: 'SECRET', forcePathStyle: false }
    });
    const r2 = parseBlobStoreEnv({ ...full, FM_OSS_ENDPOINT: 'https://oss-cn-hangzhou-internal.aliyuncs.com', FM_OSS_PREFIX: 'fm/', FM_OSS_FORCE_PATH_STYLE: '1' });
    expect(r2).toMatchObject({ kind: 'oss', options: { endpoint: 'https://oss-cn-hangzhou-internal.aliyuncs.com', prefix: 'fm/', forcePathStyle: true } });
  });

  it('配了一部分就报错并指出缺哪几项，不会悄悄退回本地磁盘', () => {
    expect(() => parseBlobStoreEnv({ FM_OSS_BUCKET: 'b' })).toThrow(/FM_OSS_REGION、FM_OSS_ACCESS_KEY_ID、FM_OSS_ACCESS_KEY_SECRET/);
    expect(() => parseBlobStoreEnv({ ...full, FM_OSS_ACCESS_KEY_SECRET: '' })).toThrow(/FM_OSS_ACCESS_KEY_SECRET/);
    expect(() => parseBlobStoreEnv({ FM_OSS_PREFIX: 'x/' })).toThrow(/对象存储配置不完整/);
  });

  it('endpoint / 寻址风格取值非法时报错', () => {
    expect(() => parseBlobStoreEnv({ ...full, FM_OSS_ENDPOINT: 'oss-cn-hangzhou.aliyuncs.com' })).toThrow(/FM_OSS_ENDPOINT/);
    expect(() => parseBlobStoreEnv({ ...full, FM_OSS_FORCE_PATH_STYLE: 'true' })).toThrow(/FM_OSS_FORCE_PATH_STYLE/);
  });
});

describe('loadConfig 的附件存储选择', () => {
  const KEYS = ['FM_OSS_BUCKET', 'FM_OSS_REGION', 'FM_OSS_ACCESS_KEY_ID', 'FM_OSS_ACCESS_KEY_SECRET', 'FM_OSS_ENDPOINT', 'FM_OSS_PREFIX', 'FM_OSS_FORCE_PATH_STYLE'];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const base = { databaseUrl: 'postgres://u:p@h/db', jwtSecret: 'x'.repeat(40) };

  it('未配置 OSS：不产生 blobStore（由 buildApp 回退到本地目录）', () => {
    expect(loadConfig(base).blobStore).toBeUndefined();
  });

  it('配置了 OSS：产生 S3BlobStore', () => {
    Object.assign(process.env, { FM_OSS_BUCKET: 'b', FM_OSS_REGION: 'oss-cn-hangzhou', FM_OSS_ACCESS_KEY_ID: 'k', FM_OSS_ACCESS_KEY_SECRET: 's' });
    expect(loadConfig(base).blobStore).toBeInstanceOf(S3BlobStore);
  });

  it('OSS 配置不完整时 loadConfig 直接抛错（后端拒绝启动）', () => {
    process.env.FM_OSS_BUCKET = 'b';
    expect(() => loadConfig(base)).toThrow(/对象存储配置不完整/);
  });

  it('显式传入 blobStore / attachmentsDir 时不读取 OSS 环境变量', () => {
    process.env.FM_OSS_BUCKET = 'b'; // 故意配一半
    const store = new LocalBlobStore('x');
    expect(loadConfig({ ...base, blobStore: store }).blobStore).toBe(store);
    expect(loadConfig({ ...base, attachmentsDir: 'x' }).blobStore).toBeUndefined();
  });
});