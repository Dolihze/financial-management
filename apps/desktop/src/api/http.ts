/**
 * HTTP 客户端。服务器地址集中在此处管理：启动时由 App.vue 调用 setBaseUrl(...)（解析规则见 ./serverUrl.ts）。
 * baseUrl 为空串表示「同源」（Web 版部署在同域反向代理后面，/api 由代理转给后端）。
 *
 * 认证：
 * - access token（15 分钟）只放内存，随每个请求带 `Authorization: Bearer`；
 * - refresh token：Web 端在 HttpOnly Cookie 里（`credentials: 'include'`，JS 读不到）；
 *   桌面端（Tauri）不方便用 Cookie，登录时声明 `returnRefreshToken`，由 auth store 存起来并在刷新时放进请求体；
 * - 收到 401 时自动刷新一次 access token 并重试原请求；刷新失败则触发「登录失效」回调（回到登录页）。
 */
import { buildUrl, DEV_BASE, normalizeServerUrl } from './serverUrl';

// 初始值仅用于模块加载到 setBaseUrl 之间；真实地址在启动时确定
let baseUrl: string = DEV_BASE;
let authToken: string | null = null;

export const setBaseUrl = (value: string): void => {
  baseUrl = normalizeServerUrl(value);
};
export const setAuthToken = (token: string | null): void => {
  authToken = token;
};
export const getBaseUrl = (): string => baseUrl;
/** 同源部署时 baseUrl 为空串，相对路径要基于当前页面的 origin 才能构造 URL */
const url = (path: string): URL => buildUrl(baseUrl, path, typeof location === 'undefined' ? 'http://localhost' : location.origin);

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string
  ) {
    super(message);
  }
}

/** 乐观锁冲突：别人已修改了这条数据（409 VERSION_CONFLICT） */
export const isVersionConflict = (e: unknown): boolean => e instanceof ApiError && e.code === 'VERSION_CONFLICT';

// ---------- 401 自动刷新 ----------

type Refresher = () => Promise<boolean>;
let refresher: Refresher | null = null;
let onSessionExpired: (() => void) | null = null;
let onVersionConflict: (() => void) | null = null;

/** auth store 注册：刷新 access token 的函数（成功返回 true，并已调用 setAuthToken） */
export const setRefresher = (fn: Refresher | null): void => {
  refresher = fn;
};
/** auth store 注册：会话彻底失效（刷新也失败）时的回调 */
export const setSessionExpiredHandler = (fn: (() => void) | null): void => {
  onSessionExpired = fn;
};
/** 注册：发生乐观锁冲突时的回调（全局刷新缓存的基础数据） */
export const setVersionConflictHandler = (fn: (() => void) | null): void => {
  onVersionConflict = fn;
};

/** 并发请求同时遇到 401 时只刷新一次，其余请求等同一个结果 */
let refreshing: Promise<boolean> | null = null;
function refreshOnce(): Promise<boolean> {
  if (!refresher) return Promise.resolve(false);
  refreshing ??= refresher().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function toError(res: Response): Promise<ApiError> {
  let body: { code?: string; message?: string } = {};
  try {
    body = await res.json();
  } catch {
    /* 非 JSON 响应 */
  }
  const err = new ApiError(body.message ?? `请求失败 (${res.status})`, res.status, body.code ?? 'UNKNOWN');
  if (isVersionConflict(err)) onVersionConflict?.();
  return err;
}

async function handle<T>(res: Response): Promise<T> {
  if (res.ok) {
    const type = res.headers.get('content-type') ?? '';
    return (type.includes('application/json') ? res.json() : res.blob()) as Promise<T>;
  }
  throw await toError(res);
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return authToken ? { Authorization: `Bearer ${authToken}`, ...extra } : extra;
}

/**
 * 发请求；遇到 401（且不是登录 / 刷新接口本身）就刷新 token 后重试一次。
 * make 每次调用都重新构造请求（因为重试时 Authorization 头已经变了）。
 */
async function send<T>(make: () => Promise<Response>, opts: { auth?: boolean } = {}): Promise<T> {
  let res = await make();
  if (res.status === 401 && opts.auth !== false) {
    if (await refreshOnce()) {
      res = await make();
    } else {
      onSessionExpired?.();
    }
  }
  return handle<T>(res);
}

const CRED: RequestInit = { credentials: 'include' };

/** 普通请求的超时：网络被防火墙 / 代理悬挂（既不通也不拒绝）时 fetch 永不返回，界面会一直转圈 */
const REQUEST_TIMEOUT_MS = 30_000;
/** 启动探测（/api/health）的超时：要快速判断「连不上」 */
const PROBE_TIMEOUT_MS = 8_000;

/**
 * 带超时的 fetch：超时 / 网络错误转成带中文原因的 Error。
 * 超时只覆盖「收到响应头」之前；上传 / 下载大文件（timeoutMs = 0）不设超时，由用户自己等待。
 */
async function fetchWithTimeout(input: URL, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  if (timeoutMs <= 0) return fetch(input, init);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: ctrl.signal });
  } catch (e) {
    if (ctrl.signal.aborted) throw new Error(`连接服务器超时（${Math.round(timeoutMs / 1000)} 秒无响应），请检查网络、代理或防火墙设置`);
    throw new Error(`无法访问服务器 ${baseUrl || location.origin}（${e instanceof Error ? e.message : String(e)}），请检查网络、代理、防火墙，或系统时间是否正确`);
  } finally {
    clearTimeout(timer);
  }
}

/** 文件下载类接口（附件 / 备份 / 模板）：体积可能很大，不设整体超时 */
const isFileTransfer = (path: string): boolean => /\/file$/.test(path) || path.includes('/template');

/** 启动探测：访问 /api/health，短超时，让启动页能尽快给出明确的失败原因而不是一直转圈 */
export async function probe<T>(path: string): Promise<T> {
  return handle<T>(await fetchWithTimeout(url(path), { ...CRED, headers: headers() }, PROBE_TIMEOUT_MS));
}

export async function get<T>(path: string, query?: Record<string, unknown>): Promise<T> {
  const build = () => {
    const u = url(path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
      }
    }
    return fetchWithTimeout(u, { ...CRED, headers: headers() }, isFileTransfer(path) ? 0 : REQUEST_TIMEOUT_MS);
  };
  return send<T>(build);
}

export async function post<T>(path: string, body?: unknown, opts: { auth?: boolean } = {}): Promise<T> {
  return send<T>(
    () =>
      fetchWithTimeout(url(path), {
        ...CRED,
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body ?? {})
      }),
    opts
  );
}

export async function patch<T>(path: string, body: unknown): Promise<T> {
  return send<T>(() =>
    fetchWithTimeout(url(path), { ...CRED, method: 'PATCH', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) })
  );
}

/** DELETE 没有请求体：乐观锁的 version 放在查询参数里（?version=N） */
export async function del<T>(path: string, query?: Record<string, unknown>): Promise<T> {
  const build = () => {
    const u = url(path);
    if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    return fetchWithTimeout(u, { ...CRED, method: 'DELETE', headers: headers() });
  };
  return send<T>(build);
}

export async function upload<T>(path: string, file: File, query?: Record<string, string>): Promise<T> {
  const build = () => {
    const form = new FormData();
    form.append('file', file);
    const u = url(path);
    if (query) for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    return fetchWithTimeout(u, { ...CRED, method: 'POST', headers: headers(), body: form }, 0);
  };
  return send<T>(build);
}
