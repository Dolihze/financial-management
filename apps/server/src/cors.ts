/**
 * CORS 来源白名单。
 *
 * 白名单 = 内置的 Tauri 桌面端来源 + 环境变量 FM_CORS_ORIGINS（逗号分隔的额外来源，如测试域名）。
 * 不在白名单里的跨源请求，响应里不带任何 CORS 头，浏览器会拦截；没有 Origin 头的请求
 * （同源页面的 GET、curl、服务间调用）不受影响。**绝不再反射任意来源**。
 *
 * Web 站点与 API 同域（Nginx 同源反代）时本身不需要 CORS，所以 FM_CORS_ORIGINS 可以留空；
 * 但 Tauri 桌面端的 Origin 必须始终放行，漏掉它桌面端会整体无法使用。
 */

/** Tauri 桌面端的页面来源：Windows（WebView2）是 http://tauri.localhost，macOS / Linux 是 tauri://localhost */
export const TAURI_ORIGINS: readonly string[] = ['http://tauri.localhost', 'tauri://localhost'];

/** 开发环境额外放行的来源（vite 开发服务器），仅在非生产（未启用 Secure Cookie）时加入 */
export const DEV_ORIGINS: readonly string[] = ['http://127.0.0.1:1420', 'http://localhost:1420'];

/** 规范化一个来源：只保留 scheme://host[:port]，小写，不带路径与末尾斜杠 */
function normalizeOrigin(raw: string): string {
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`FM_CORS_ORIGINS 里有无法解析的来源: ${JSON.stringify(raw)}（应为 https://域名[:端口]）`);
  }
  if (url.origin === 'null' || !/^https?:$/.test(url.protocol)) {
    throw new Error(`FM_CORS_ORIGINS 只接受 http(s) 来源: ${JSON.stringify(raw)}`);
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error(`FM_CORS_ORIGINS 里的来源只能写到域名（和端口），不要带路径等: ${JSON.stringify(raw)}`);
  }
  return url.origin;
}

/**
 * 解析 FM_CORS_ORIGINS（逗号分隔，允许空）。
 * 通配符 * 一律拒绝：带凭据的 CORS 不允许通配，放开等于回到「任意来源」。
 */
export function parseCorsOrigins(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (items.some((s) => s.includes('*'))) throw new Error('FM_CORS_ORIGINS 不允许使用通配符 *，请逐个写出允许的来源');
  return [...new Set(items.map(normalizeOrigin))];
}

/** 最终生效的白名单（内置 Tauri 来源 + 额外来源 + 开发时的 vite 来源），去重 */
export function effectiveCorsOrigins(extra: readonly string[], opts: { dev: boolean }): string[] {
  return [...new Set([...TAURI_ORIGINS, ...extra, ...(opts.dev ? DEV_ORIGINS : [])])];
}

/** 构造给 @fastify/cors 用的 origin 判定函数：白名单内回显该来源，其余一律拒绝（不带 CORS 头） */
export function corsOriginCheck(allowed: readonly string[]): (origin: string | undefined, cb: (err: Error | null, allow: boolean) => void) => void {
  const set = new Set(allowed);
  return (origin, cb) => {
    // 没有 Origin 头（同源 GET、curl、非浏览器客户端）：不是跨源请求，CORS 不适用，放行
    if (!origin) return cb(null, true);
    cb(null, set.has(origin));
  };
}