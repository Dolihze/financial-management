/**
 * 后端（API 服务器）地址解析。纯函数，不依赖 Tauri / DOM，便于单元测试。
 *
 * 来源优先级（从高到低）：
 *   1. 用户保存的地址（仅桌面端 Tauri：登录页「服务器地址」设置，存本机 localStorage）
 *   2. 构建时的 VITE_API_BASE（Tauri 安装包的默认服务器；Web 跨域部署时也可用）
 *   3. 开发环境固定地址 DEV_BASE（npm run dev 起的本机后端）
 *   4. Web 生产构建：同源（空串，由同域反向代理把 /api 转给后端）
 *   5. Tauri 生产构建且没有任何地址：未配置（返回 null，由界面要求用户填写）
 *
 * 注意：生产版绝不静默回退到 127.0.0.1，否则会悄悄连到别的程序占用的端口。
 */

/** 开发版固定后端地址（与 apps/server/src/config.ts 的 DEFAULT_PORT 一致，`npm run dev` 的 wait-on 也依赖它） */
export const DEV_BASE = 'http://127.0.0.1:17890';

export interface ServerUrlInput {
  /** 用户保存的地址（仅 Tauri 使用） */
  saved?: string | null;
  /** 构建时注入的 VITE_API_BASE */
  buildTime?: string | null;
  isDev: boolean;
  isTauri: boolean;
}

/** 规范化：去首尾空白与末尾斜杠。空串（同源）也是合法结果，所以返回 string */
export function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/**
 * 校验用户输入的服务器地址：必须是 http(s) 绝对地址，不带路径 / 查询 / 片段。
 * 生产环境必须 https（回环地址 localhost / 127.0.0.1 例外，便于本机联调）。
 * @returns 规范化后的地址；不合法时抛出带中文原因的 Error
 */
export function parseServerUrl(raw: string): string {
  const text = normalizeServerUrl(raw);
  if (!text) throw new Error('请输入服务器地址');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('服务器地址格式不正确，例如 https://fm.example.com');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('服务器地址必须以 http:// 或 https:// 开头');
  if (url.username || url.password) throw new Error('服务器地址不能包含用户名或密码');
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('服务器地址只填到域名（和端口），不要带路径，例如 https://fm.example.com');
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol === 'http:' && !loopback) throw new Error('出于安全考虑，远程服务器必须使用 https://（本机地址除外）');
  return url.origin;
}

/**
 * 解析最终使用的服务器地址。
 * @returns 地址字符串（空串 = 同源）；null = Tauri 生产版尚未配置，界面应提示用户填写
 */
export function resolveServerUrl(input: ServerUrlInput): string | null {
  const saved = input.isTauri && input.saved ? normalizeServerUrl(input.saved) : '';
  if (saved) return saved;
  const built = input.buildTime ? normalizeServerUrl(input.buildTime) : '';
  if (built) return built;
  if (input.isDev) return DEV_BASE;
  return input.isTauri ? null : '';
}

/** 把相对路径拼到服务器地址上并返回 URL；base 为空串时按当前页面同源处理 */
export function buildUrl(base: string, path: string, origin: string): URL {
  return new URL(base ? base + path : path, origin);
}
