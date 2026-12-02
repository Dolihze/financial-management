/**
 * 与运行环境（Tauri 桌面窗口 / 浏览器）相关的能力：
 * - 服务器地址的读取与保存（解析规则见 ./serverUrl.ts）；
 * - 附件「用系统程序打开 / 另存为」（Tauri 走系统能力，浏览器走标准下载）。
 *
 * 桌面端不再随包启动后端：它和 Web 一样，作为客户端连接远程服务器。
 */
import { invoke } from '@tauri-apps/api/core';
import { parseServerUrl, resolveServerUrl } from './serverUrl';

export { DEV_BASE } from './serverUrl';

/** 桌面端用户保存的服务器地址（登录页「服务器地址」设置）；Web 不使用 */
const SERVER_URL_KEY = 'fm_server_url';

/** 是否运行在 Tauri 窗口里 */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** 读取桌面端保存的服务器地址 */
export function getSavedServerUrl(): string | null {
  try {
    return localStorage.getItem(SERVER_URL_KEY);
  } catch {
    return null;
  }
}

/**
 * 校验并保存桌面端的服务器地址（空串 = 清除，恢复为构建时默认地址）。
 * @returns 保存后的规范化地址；清除时返回 null
 */
export function saveServerUrl(raw: string): string | null {
  if (!raw.trim()) {
    localStorage.removeItem(SERVER_URL_KEY);
    return null;
  }
  const url = parseServerUrl(raw);
  localStorage.setItem(SERVER_URL_KEY, url);
  return url;
}

/** 构建时注入的默认服务器地址（桌面安装包默认连它；Web 跨域部署时也可用） */
export const buildTimeServerUrl = (): string | null => (import.meta.env.VITE_API_BASE as string | undefined) || null;

/**
 * 解析当前应使用的服务器地址。
 * @returns 地址（空串 = 同源）；null = 桌面端尚未配置，界面需要让用户填写
 */
export function resolveBackendBase(): string | null {
  return resolveServerUrl({
    saved: getSavedServerUrl(),
    buildTime: buildTimeServerUrl(),
    isDev: import.meta.env.DEV,
    isTauri: isTauri()
  });
}

/** 本机设备标识的存储键 */
const DEVICE_ID_KEY = 'fm_device_id';

/** 随机设备标识：优先 crypto.randomUUID，不可用（非安全上下文，如 http 访问）时退回 getRandomValues */
function randomDeviceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 本机的设备标识（第一次调用时生成并存进 localStorage，之后一直沿用）。
 * 只用于服务器去重：同一账号在同一设备重复登录时，旧会话被撤销、不重复计入「在线设备数」。
 * 它不是安全凭证；清除浏览器数据或换浏览器会得到新标识（算作新设备）。
 * localStorage 不可用（隐私模式等）时返回 undefined：登录不带它，行为与以前一致。
 */
export function getDeviceId(): string | undefined {
  try {
    const saved = localStorage.getItem(DEVICE_ID_KEY);
    if (saved && /^[A-Za-z0-9_-]{8,64}$/.test(saved)) return saved;
    const id = randomDeviceId();
    localStorage.setItem(DEVICE_ID_KEY, id);
    return id;
  } catch {
    return undefined;
  }
}

/** 文件名放进 HTTP 头需要 ASCII：用 encodeURIComponent 编码，Rust 侧解码 */
const nameHeader = (fileName: string) => ({ 'x-file-name': encodeURIComponent(fileName) });

/**
 * 用系统默认程序打开附件（图片->看图软件，PDF/Excel/Word->对应软件），不触发浏览器下载。
 * Tauri 窗口里把文件内容（原始二进制）交给 Rust，由它写入临时目录后交给系统打开；
 * 浏览器没有「系统打开」能力：用带登录态已取回的 Blob 生成临时地址，在新标签页打开（不再直接导航到后端地址，那样不带 token 会 401）。
 */
export async function openFileWithSystem(blob: Blob, fileName: string): Promise<void> {
  if (isTauri()) {
    await invoke('open_attachment', new Uint8Array(await blob.arrayBuffer()), { headers: nameHeader(fileName) });
    return;
  }
  const url = URL.createObjectURL(blob);
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * 下载附件：Tauri 窗口里弹出系统「另存为」对话框；浏览器走标准下载。
 * @returns false 表示用户在对话框里取消了
 */
export async function saveFileWithSystem(blob: Blob, fileName: string): Promise<boolean> {
  if (isTauri()) {
    return invoke<boolean>('save_attachment', new Uint8Array(await blob.arrayBuffer()), { headers: nameHeader(fileName) });
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return true;
}