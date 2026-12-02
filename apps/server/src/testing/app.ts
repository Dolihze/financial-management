import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import type { UserRole } from '@fm/shared';
import { buildApp, type BuiltApp } from '../app';
import { DEV_JWT_SECRET, type AppConfig } from '../config';
import type { BlobStore } from '../services/blobStore';
import { createTestDb, type TestDb } from './pg';
import { autoVersion } from './autoVersion';

export const TEST_PASSWORD = 'Test12345';

export interface TestApp extends BuiltApp {
  /** 关闭应用并删除该用例独立的 schema */
  dispose(): Promise<void>;
  /** 创建一个测试用户并登录，返回其 access token（用于权限 / 多用户用例） */
  loginAs(role: UserRole, username?: string): Promise<{ token: string; userId: string; username: string }>;
  /**
   * 以指定 token 发请求（不带 token = 匿名）。
   * `ctx.app.inject` 默认会自动带上内置管理员的 token，方便既有业务用例不关心认证；
   * 认证 / 权限用例用这个方法显式控制身份。
   */
  injectAs(token: string | null, opts: InjectOptions): Promise<LightMyRequestResponse>;
  /** 内置管理员的 access token（`ctx.app.inject` 默认使用） */
  adminToken: string;
}

/**
 * 为一个测试用例建一个完整的应用：独立 schema（空库 + 已迁移）+ 已装配的 Fastify 应用。
 * 用例之间的数据完全隔离，不需要手工清理；结束时调用 dispose()。
 *
 * 认证：应用里创建了一个管理员 `admin`，并把 `app.inject` 包装成「请求没带 Authorization 就自动用管理员 token」，
 * 这样几百个业务用例不必逐个处理登录；要测匿名 / 其他角色，用 `ctx.injectAs(token, opts)`。
 */
export async function buildTestApp(
  opts: { attachmentsDir?: string; blobStore?: BlobStore; authRateLimit?: AppConfig['authRateLimit']; backupDir?: string } = {}
): Promise<TestApp> {
  const t: TestDb = await createTestDb();
  const built = await buildApp(
    {
      host: '127.0.0.1',
      port: 0,
      databaseUrl: t.url,
      jwtSecret: DEV_JWT_SECRET,
      secureCookie: false,
      trustProxy: false, corsOrigins: [],
      ...(opts.attachmentsDir ? { attachmentsDir: opts.attachmentsDir } : {}),
      ...(opts.blobStore ? { blobStore: opts.blobStore } : {}),
      ...(opts.authRateLimit ? { authRateLimit: opts.authRateLimit } : {}),
      ...(opts.backupDir ? { backupDir: opts.backupDir } : {})
    },
    { db: t.db }
  );
  const { app, services } = built;

  const rawInject = app.inject.bind(app) as (o: InjectOptions) => Promise<LightMyRequestResponse>;
  const withToken = (token: string | null, o: InjectOptions): InjectOptions => {
    const headers = { ...(o.headers ?? {}) } as Record<string, string>;
    const has = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
    if (token && !has) headers.authorization = `Bearer ${token}`;
    return { ...o, headers };
  };

  let seq = 0;
  const loginAs: TestApp['loginAs'] = async (role, username = `${role}${++seq}`) => {
    const admin = { id: 'system', name: '系统' };
    const user = await services.auth.createUser(admin, { username, displayName: username, role, password: TEST_PASSWORD });
    const { result } = await services.auth.login(username, TEST_PASSWORD);
    return { token: result.accessToken, userId: user.id, username };
  };

  const adminLogin = await loginAs('admin', 'admin');
  // 包装 inject：没带 Authorization 头时默认用管理员；显式传 `headers: { authorization: '' }` 可强制匿名
  (app as unknown as { inject: unknown }).inject = (async (o?: InjectOptions | string) => {
    if (o === undefined || typeof o === 'string') return rawInject(withToken(adminLogin.token, { url: o ?? '/' }));
    const anon = Object.entries(o.headers ?? {}).some(([k, v]) => k.toLowerCase() === 'authorization' && v === '');
    if (anon) return rawInject({ ...o, headers: { ...(o.headers ?? {}), authorization: '' } });
    // 既有业务用例不关心乐观锁：请求缺少 version 时按服务器当前值补上（显式带了 version 的请求原样发送，用于锁定用例）
    const filled = await autoVersion(rawInject, adminLogin.token, o);
    return rawInject(withToken(adminLogin.token, filled));
  }) as typeof app.inject;

  return {
    ...built,
    adminToken: adminLogin.token,
    loginAs,
    injectAs: (token, o) => {
      const headers = { ...(o.headers ?? {}) } as Record<string, string>;
      if (token) headers.authorization = `Bearer ${token}`;
      return rawInject({ ...o, headers });
    },
    async dispose() {
      await built.app.close();
      await t.dispose();
    }
  };
}
