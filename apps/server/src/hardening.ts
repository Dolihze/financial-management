/**
 * 请求层加固：Node / Fastify 的超时、请求体大小、请求 ID、日志脱敏、统一安全响应头。
 * 集中在一处，数值有依据、可被测试守住（见 hardening.test.ts）。
 */
import { randomUUID } from 'node:crypto';
import { LogController, type FastifyInstance, type FastifyServerOptions } from 'fastify';

/**
 * 超时设计（都要大于 Nginx 的对应值并留余量，否则会出现「Nginx 还在等、后端先断开」的 502）：
 * - Nginx 反代的 proxy_read_timeout / proxy_send_timeout 是 120s；
 * - requestTimeout：一个请求从收到头到收完的上限，必须 ≥ Nginx 的 120s，取 130s（含最大 20MB 附件在慢网络上传）；
 * - keepAliveTimeout：Node 默认只有 5s，而 Nginx upstream 默认长连接复用，Node 先关会造成偶发 502。
 *   取 65s（大于常见负载均衡的 60s 空闲超时）；
 * - headersTimeout：必须大于 keepAliveTimeout，Node 要求如此，取 70s；
 * - connectionTimeout：建立 TCP 后迟迟不发数据的连接，取 30s 回收（防慢速连接占坑）。
 */
export const SERVER_TIMEOUTS = {
  connectionTimeout: 30_000,
  keepAliveTimeout: 65_000,
  headersTimeout: 70_000,
  requestTimeout: 130_000
} as const;

/** JSON 请求体上限：业务 JSON 都很小（批量重算最多 500 项），1 MiB 足够；附件走 multipart，另有 20MB 单文件上限 */
export const BODY_LIMIT_BYTES = 1024 * 1024;

/** multipart 的数量限制：一次请求只允许 1 个文件、少量字段，防止用大量小分片拖垮解析 */
export const MULTIPART_LIMITS = {
  fileSize: 20 * 1024 * 1024,
  files: 1,
  fields: 10,
  parts: 12
} as const;

/** 请求 ID 头：负载均衡 / Nginx 传来的 ID 原样沿用（便于全链路排查），没有则生成；只接受安全字符与合理长度，防日志注入 */
export const REQUEST_ID_HEADER = 'x-request-id';
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

export function genRequestId(incoming: string | undefined): string {
  return incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
}

/**
 * pino 日志脱敏：凭据类字段一律打码，即使将来有人在日志里打印请求头 / 请求体也不会泄露。
 * （默认请求日志本身不含这些字段，这是纵深防御。）
 */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'req.body.password',
  'req.body.oldPassword',
  'req.body.newPassword',
  'req.body.refreshToken',
  'password',
  'oldPassword',
  'newPassword',
  'refreshToken'
];

/**
 * Fastify 5 的构造参数只支持 connectionTimeout / keepAliveTimeout / requestTimeout；
 * headersTimeout 必须直接设在底层 http.Server 上（见 applyServerTimeouts），否则保持 Node 默认的 60s，
 * 会小于 keepAliveTimeout 而触发 Node 的约束问题。
 */
export function applyServerTimeouts(server: { headersTimeout: number; keepAliveTimeout: number; requestTimeout: number }): void {
  server.keepAliveTimeout = SERVER_TIMEOUTS.keepAliveTimeout;
  server.headersTimeout = SERVER_TIMEOUTS.headersTimeout;
  server.requestTimeout = SERVER_TIMEOUTS.requestTimeout;
}

/**
 * 优雅关闭期间持续清理空闲的 keep-alive 连接。
 *
 * 只靠 Fastify 的 forceCloseConnections: 'idle' 不够：它只在 close() 被调用的那一刻关闭「当时」空闲的连接，
 * 而在途请求结束后才变空闲的连接不会被关，close() 会一直等到 keepAliveTimeout（65 秒），超过关闭兜底与编排器的宽限期。
 * 这里在关闭开始后每 100ms 清一次空闲连接：在途请求不受影响（仍会等它完成），完成后的连接立刻断开，close() 随即返回。
 * 定时器 unref，不会拖住进程退出；onClose 结束后自动停止。
 */
export function installIdleConnectionReaper(app: FastifyInstance): void {
  let timer: NodeJS.Timeout | undefined;
  // preClose 在「停止接收新连接之后、等待在途请求之前」触发，正好是需要开始清理的时机
  app.addHook('preClose', async () => {
    timer = setInterval(() => app.server.closeIdleConnections(), 100);
    timer.unref();
  });
  app.addHook('onClose', async () => {
    if (timer) clearInterval(timer);
  });
}

/** 生成 Fastify 构造参数（日志 / 超时 / 请求体 / 请求 ID / 代理信任） */
export function fastifyOptions(opts: { logger: boolean; trustProxy: boolean }): FastifyServerOptions {
  return {
    logger: opts.logger ? { redact: { paths: LOG_REDACT_PATHS, censor: '[已隐藏]' } } : false,
    trustProxy: opts.trustProxy,
    bodyLimit: BODY_LIMIT_BYTES,
    connectionTimeout: SERVER_TIMEOUTS.connectionTimeout,
    keepAliveTimeout: SERVER_TIMEOUTS.keepAliveTimeout,
    requestTimeout: SERVER_TIMEOUTS.requestTimeout,
    // 不设 requestIdHeader：设了之后 Fastify 会直接采用头里的原始值、绕过 genReqId，客户端就能用任意字符污染日志。
    // 由 genRequestId 统一决定：头里的 ID 只有通过字符 / 长度校验才沿用，否则重新生成
    genReqId: (req) => genRequestId(req.headers[REQUEST_ID_HEADER] as string | undefined),
    // 日志里请求 ID 的字段名（Fastify 默认就是 reqId；用 logController 的写法，顶层 requestIdLogLabel 已弃用）
    logController: new LogController({ requestIdLogLabel: 'reqId' })
  };
}

/**
 * 统一响应头（onSend 钩子，不覆盖路由已经显式设置的头）：
 * - X-Request-Id：把请求 ID 回给客户端，用户报障时可以直接提供；
 * - X-Content-Type-Options: nosniff、Referrer-Policy: no-referrer；
 * - API 响应默认 Cache-Control: no-store：财务数据与令牌不允许被浏览器 / 中间代理缓存
 *   （附件下载路由自己设置了 private 缓存，不会被覆盖）。
 * HSTS / CSP 属于 HTTPS 终止层与静态站（见 deploy/nginx.conf.template），不在后端 API 上设置。
 */
export function installSecurityHeaders(app: FastifyInstance): void {
  app.addHook('onSend', async (req, reply, payload) => {
    if (!reply.hasHeader('x-request-id')) reply.header('x-request-id', req.id);
    if (!reply.hasHeader('x-content-type-options')) reply.header('x-content-type-options', 'nosniff');
    if (!reply.hasHeader('referrer-policy')) reply.header('referrer-policy', 'no-referrer');
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    return payload;
  });
}