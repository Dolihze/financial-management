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

export async function get<T>(path: string, query?: Record<string, unknown>): Promise<T> {
  const build = () => {
    const u = url(path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
      }
    }
    return fetch(u, { ...CRED, headers: headers() });
  };
  return send<T>(build);
}

export async function post<T>(path: string, body?: unknown, opts: { auth?: boolean } = {}): Promise<T> {
  return send<T>(
    () =>
      fetch(url(path), {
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
    fetch(url(path), { ...CRED, method: 'PATCH', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) })
  );
}

/** DELETE 没有请求体：乐观锁的 version 放在查询参数里（?version=N） */
export async function del<T>(path: string, query?: Record<string, unknown>): Promise<T> {
  const build = () => {
    const u = url(path);
    if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    return fetch(u, { ...CRED, method: 'DELETE', headers: headers() });
  };
  return send<T>(build);
}

export async function upload<T>(path: string, file: File, query?: Record<string, string>): Promise<T> {
  const build = () => {
    const form = new FormData();
    form.append('file', file);
    const u = url(path);
    if (query) for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    return fetch(u, { ...CRED, method: 'POST', headers: headers(), body: form });
  };
  return send<T>(build);
}
