import { parse } from 'pg-connection-string';
import { describe, expect, it } from 'vitest';
import { assertSafeSeedTarget } from './seedGuard';

describe('seed 安全守卫', () => {
  it('接受本机的演示 / 测试库，并返回不含查询参数的干净连接串', () => {
    const r = assertSafeSeedTarget('postgres://postgres:pw@127.0.0.1:54329/financial_management_demo');
    expect(r.database).toBe('financial_management_demo');
    expect(parse(r.url)).toMatchObject({ host: '127.0.0.1', port: '54329', database: 'financial_management_demo' });
    expect(assertSafeSeedTarget('postgresql://u:p@localhost/my_test_db').database).toBe('my_test_db');
  });

  it('拒绝远程主机（含「像本机」的域名）', () => {
    for (const host of ['db.example.com', '10.0.0.5', 'localhost.evil.com', '127.0.0.1.evil.com']) {
      expect(() => assertSafeSeedTarget(`postgres://u:p@${host}:5432/demo`)).toThrow(/远程/);
    }
  });

  it('拒绝带查询串 / 片段的连接串：?host= 会让 pg 连到另一台机器（这是此前能绕过守卫的写法）', () => {
    const evil = 'postgres://u:p@127.0.0.1:54329/demo_x?host=evil.example.com';
    // 证明攻击成立：URL 解析认为是本机，pg 实际会连远程
    expect(new URL(evil).hostname).toBe('127.0.0.1');
    expect(parse(evil).host).toBe('evil.example.com');
    expect(() => assertSafeSeedTarget(evil)).toThrow(/查询参数/);
    expect(() => assertSafeSeedTarget('postgres://u:p@127.0.0.1/demo?dbname=prod')).toThrow(/查询参数/);
    expect(() => assertSafeSeedTarget('postgres://u:p@127.0.0.1/demo?')).toThrow(/查询参数/);
    expect(() => assertSafeSeedTarget('postgres://u:p@127.0.0.1/demo#x')).toThrow(/查询参数/);
  });

  it('拒绝开发库 / 真实库名、非法库名、非 postgres 协议、无法解析的串', () => {
    expect(() => assertSafeSeedTarget('postgres://u:p@127.0.0.1/financial_management')).toThrow(/demo \/ test/);
    expect(() => assertSafeSeedTarget('postgres://u:p@127.0.0.1/demo%3B%20drop')).toThrow(/只允许字母/);
    expect(() => assertSafeSeedTarget('mysql://u:p@127.0.0.1/demo')).toThrow(/postgres/);
    expect(() => assertSafeSeedTarget('not a url')).toThrow(/合法/);
  });
});
