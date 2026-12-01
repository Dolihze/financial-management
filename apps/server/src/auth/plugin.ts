import { hasPermission, type CurrentUser, type Permission } from '@fm/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Actor } from './actor';
import type { AuthService } from './authService';
import { AppError } from '../utils';

/**
 * 路由的访问级别（每个路由必须在 config.access 里显式声明，没声明的路由在启动时直接报错）：
 * - 'public'：不需要登录（健康检查、登录、刷新）；
 * - 'authenticated'：登录即可（当前用户信息、改自己密码、登出）；
 * - 一个权限点：登录并且角色拥有该权限。
 */
export type Access = 'public' | 'authenticated' | Permission;

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: Access;
  }
  interface FastifyRequest {
    /** 已登录用户（public 路由为 undefined） */
    user?: CurrentUser;
    /** 当前会话 id（登出 / 改密时用） */
    sessionId?: string;
  }
}

/** 请求里的操作人：写审计与业务表 device_id 用 */
export function actorOf(req: FastifyRequest): Actor {
  if (!req.user) throw new AppError('未登录', 401, 'UNAUTHENTICATED');
  return { id: req.user.id, name: req.user.username };
}

/** 路由声明访问级别的简写：`{ config: access('data:write') }` */
export const access = (a: Access) => ({ access: a });

function bearerOf(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1]!.trim() : null;
}

/**
 * 安装鉴权：
 * 1. onRoute 钩子：路由没有声明 access 就抛错（应用无法启动，漏声明不可能悄悄放行）；
 * 2. onRequest 钩子：按声明校验 token 与权限。
 * 注意：必须在注册任何业务路由之前调用。
 */
export function installAuth(app: FastifyInstance, auth: AuthService): void {
  app.addHook('onRoute', (route) => {
    // 跨域预检（OPTIONS）由 @fastify/cors 自动处理，不需要业务声明
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (methods.every((m) => m === 'OPTIONS' || m === 'HEAD')) return;
    if (!route.config?.access) {
      throw new Error(`路由 ${methods.join(',')} ${route.url} 没有声明访问级别：请在路由选项里加 { config: access('...') }`);
    }
  });

  app.addHook('onRequest', async (req) => {
    // 没有匹配到任何路由（未知 URL）：交给 Fastify 默认的 404，不做鉴权（也不泄露任何数据）。
    // 已注册的路由一定有声明（onRoute 已强制），所以走到下面时 level 必然存在。
    if (req.is404) return;
    const level = req.routeOptions.config?.access;
    if (req.method === 'OPTIONS' || level === 'public') return;
    if (!level) throw new AppError('未声明访问级别', 500, 'INTERNAL'); // 理论上 onRoute 已拦住

    const token = bearerOf(req);
    if (!token) throw new AppError('请先登录', 401, 'UNAUTHENTICATED');
    const authed = await auth.authenticate(token);
    if (!authed) throw new AppError('登录已过期，请重新登录', 401, 'UNAUTHENTICATED');
    req.user = authed.user;
    req.sessionId = authed.claims.sessionId;

    if (level !== 'authenticated' && !hasPermission(authed.user.role, level)) {
      throw new AppError('没有权限执行该操作', 403, 'FORBIDDEN');
    }
  });
}
