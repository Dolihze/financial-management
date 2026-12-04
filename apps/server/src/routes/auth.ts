import { USER_ROLES, userNameProblem } from '@fm/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { access, actorOf } from '../auth/plugin';
import { DEVICE_ID_PATTERN, type AuthService, type Tokens } from '../auth/authService';
import { RateLimiter } from '../auth/rateLimiter';
import { AppError } from '../utils';

export const REFRESH_COOKIE = 'fm_refresh';
/** Cookie 只在刷新 / 登出路径上发送，其他接口请求不会带上它 */
const COOKIE_PATH = '/api/auth';

const loginSchema = z.object({
  username: z.string().trim().min(1).max(50),
  password: z.string().min(1).max(128),
  /** 桌面端（不方便用 Cookie）声明要在响应体里拿到 refresh token */
  returnRefreshToken: z.boolean().optional(),
  /** 客户端生成并保存的随机设备标识：同一设备再次登录时撤销旧会话（可选；不带 = 未知设备，不去重） */
  deviceId: z.string().regex(DEVICE_ID_PATTERN).optional()
});

const refreshSchema = z.object({
  refreshToken: z.string().min(10).max(200).optional(),
  returnRefreshToken: z.boolean().optional()
});

const changePasswordSchema = z.object({
  oldPassword: z.string().min(1).max(128),
  newPassword: z.string().min(1).max(128)
});

/** 账号 / 用户名共用的字符规则（见 @fm/shared 的 userNameProblem）；不合法返回 400 并带上具体原因 */
const nameField = (label: '账号' | '用户名', minLength: number) =>
  z.string().trim().superRefine((v, ctx) => {
    const problem = userNameProblem(v, label, minLength);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

const createUserSchema = z.object({
  username: nameField('账号', 2),
  // 留空（含纯空格）= 默认等于账号；填了则按同样的字符规则校验
  displayName: z
    .string()
    .trim()
    .superRefine((v, ctx) => {
      const problem = v === '' ? null : userNameProblem(v, '用户名');
      if (problem) ctx.addIssue({ code: 'custom', message: problem });
    })
    .default(''),
  role: z.enum(USER_ROLES),
  password: z.string().min(1).max(128)
});

const updateUserSchema = z.object({
  version: z.number().int(),
  displayName: nameField('用户名', 1).optional(),
  role: z.enum(USER_ROLES).optional(),
  active: z.boolean().optional()
});

const resetPasswordSchema = z.object({
  version: z.number().int(),
  newPassword: z.string().min(1).max(128)
});

export interface AuthRouteOptions {
  /** Cookie 是否加 Secure（HTTPS 部署时必须为 true；本机 http 开发为 false） */
  secureCookie: boolean;
  /** 登录 / 刷新接口的按 IP 限流（缺省用 DEFAULT_AUTH_RATE_LIMIT；测试可注入更小的窗口） */
  rateLimit?: { loginMax: number; refreshMax: number; windowMs: number };
}

/**
 * 默认按 IP 限流：登录每分钟 20 次、刷新每分钟 60 次（正常使用远低于此；5~30 人同一出口 IP 也够用）。
 * 在反向代理后面必须开启 FM_TRUST_PROXY，否则所有请求的 IP 都是代理的 IP，会互相连坐限流。
 */
export const DEFAULT_AUTH_RATE_LIMIT = { loginMax: 20, refreshMax: 60, windowMs: 60_000 };

export function registerAuthRoutes(app: FastifyInstance, auth: AuthService, opts: AuthRouteOptions): void {
  const limits = opts.rateLimit ?? DEFAULT_AUTH_RATE_LIMIT;
  const loginLimiter = new RateLimiter({ max: limits.loginMax, windowMs: limits.windowMs });
  const refreshLimiter = new RateLimiter({ max: limits.refreshMax, windowMs: limits.windowMs });
  /** 超限返回 429 + Retry-After；限流发生在任何数据库 / scrypt 计算之前，攻击流量不会消耗 CPU */
  const throttle = (limiter: RateLimiter, req: FastifyRequest, reply: FastifyReply) => {
    const r = limiter.hit(req.ip);
    if (r.allowed) return;
    reply.header('Retry-After', Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
    throw new AppError('请求过于频繁，请稍后再试', 429, 'RATE_LIMITED');
  };

  // 会话 Cookie：故意不设 maxAge / expires，关闭浏览器后 Cookie 即被丢弃，下次打开需重新登录。
  // （服务端会话行的 30 天有效期仍作为上限，由 REFRESH_TTL_MS 控制。）
  const setRefreshCookie = (reply: FastifyReply, token: string) =>
    reply.setCookie(REFRESH_COOKIE, token, {
      httpOnly: true,
      secure: opts.secureCookie,
      sameSite: 'strict',
      path: COOKIE_PATH
    });
  const clearRefreshCookie = (reply: FastifyReply) => reply.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });

  /**
   * refresh token 的交付方式二选一：
   * - Web（默认）：只放 HttpOnly Cookie，响应体里没有，JS 读不到；
   * - 桌面端声明 returnRefreshToken：只放响应体、由客户端自己保存，**不再下发 Cookie**
   *   （WebView 里的 Cookie 用不上，多下发一份只会扩大暴露面）；同时清掉可能残留的旧 Cookie。
   */
  const respond = (reply: FastifyReply, tokens: Tokens, returnRefreshToken: boolean | undefined) => {
    if (returnRefreshToken) {
      clearRefreshCookie(reply);
      return { ...tokens.result, refreshToken: tokens.refreshToken };
    }
    setRefreshCookie(reply, tokens.refreshToken);
    return tokens.result;
  };

  const clientOf = (req: FastifyRequest, deviceId?: string) => ({ userAgent: String(req.headers['user-agent'] ?? ''), deviceId });

  app.post('/api/auth/login', { config: access('public') }, async (req, reply) => {
    throttle(loginLimiter, req, reply);
    const body = loginSchema.parse(req.body);
    const tokens = await auth.login(body.username, body.password, clientOf(req, body.deviceId));
    return respond(reply, tokens, body.returnRefreshToken);
  });

  // refresh token 优先取请求体（桌面端），否则取 Cookie（Web）
  app.post('/api/auth/refresh', { config: access('public') }, async (req, reply) => {
    throttle(refreshLimiter, req, reply);
    const body = refreshSchema.parse(req.body ?? {});
    const token = body.refreshToken ?? req.cookies[REFRESH_COOKIE];
    if (!token) throw new AppError('登录已失效，请重新登录', 401, 'INVALID_REFRESH');
    try {
      return respond(reply, await auth.refresh(token), body.returnRefreshToken ?? body.refreshToken !== undefined);
    } catch (e) {
      clearRefreshCookie(reply);
      throw e;
    }
  });

  // 登出：凭 refresh token（access 过期了也能登出），顺带清 Cookie
  app.post('/api/auth/logout', { config: access('public') }, async (req, reply) => {
    const body = refreshSchema.parse(req.body ?? {});
    const token = body.refreshToken ?? req.cookies[REFRESH_COOKIE];
    if (token) await auth.logoutByRefreshToken(token);
    clearRefreshCookie(reply);
    return { ok: true };
  });

  app.get('/api/auth/me', { config: access('authenticated') }, async (req) => req.user);

  // 修改自己的用户名（displayName）：只能改自己，账号 / 角色 / 状态不在此接口
  app.patch('/api/auth/me', { config: access('authenticated') }, async (req) => {
    const body = z.object({ displayName: nameField('用户名', 1) }).parse(req.body);
    return auth.updateOwnDisplayName(req.user!, body.displayName);
  });

  app.post('/api/auth/change-password', { config: access('authenticated') }, async (req) => {
    const body = changePasswordSchema.parse(req.body);
    await auth.changeOwnPassword(req.user!, req.sessionId!, body.oldPassword, body.newPassword);
    return { ok: true };
  });

  // ---------- 用户管理（仅管理员） ----------
  app.get('/api/users', { config: access('user:manage') }, async () => auth.listUsers());

  app.post('/api/users', { config: access('user:manage') }, async (req, reply) => {
    const body = createUserSchema.parse(req.body);
    return reply.status(201).send(await auth.createUser(actorOf(req), body));
  });

  app.patch('/api/users/:id', { config: access('user:manage') }, async (req) => {
    const { version, ...patch } = updateUserSchema.parse(req.body);
    return auth.updateUser(actorOf(req), (req.params as { id: string }).id, patch, version);
  });

  app.post('/api/users/:id/reset-password', { config: access('user:manage') }, async (req) => {
    const body = resetPasswordSchema.parse(req.body);
    await auth.resetPassword(actorOf(req), (req.params as { id: string }).id, body.newPassword, body.version);
    return { ok: true };
  });

  // 手动解锁：被连续输错密码锁住的账号，管理员可立即解锁（不改密码、不踢会话）
  app.post('/api/users/:id/unlock', { config: access('user:manage') }, async (req) =>
    auth.unlockUser(actorOf(req), (req.params as { id: string }).id)
  );
}
