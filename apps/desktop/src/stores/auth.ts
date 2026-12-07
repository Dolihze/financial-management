import { hasPermission, type CurrentUser, type Permission } from '@fm/shared';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api } from '@/api';
import { isTauri } from '@/api/backend';
import { setAuthToken, setRefresher, setSessionExpiredHandler } from '@/api/http';

/**
 * 桌面端（Tauri）不方便用 HttpOnly Cookie（页面源与后端不同源），refresh token 存在本机 localStorage；
 * Web 端 refresh token 只在 HttpOnly Cookie 里，JS 读不到，这里什么都不存。
 * access token 永远只放内存。
 */
const REFRESH_KEY = 'fm_refresh_token';
const useStoredRefresh = isTauri();
const readRefresh = (): string | undefined => (useStoredRefresh ? (localStorage.getItem(REFRESH_KEY) ?? undefined) : undefined);
const writeRefresh = (t: string | undefined) => {
  if (!useStoredRefresh) return;
  if (t) localStorage.setItem(REFRESH_KEY, t);
  else localStorage.removeItem(REFRESH_KEY);
};

export const useAuthStore = defineStore('auth', () => {
  const user = ref<CurrentUser | null>(null);
  /** 会话在使用过程中失效（刷新失败）：路由守卫据此跳回登录页 */
  const expired = ref(false);

  const isLoggedIn = computed(() => user.value !== null);
  const can = (p: Permission): boolean => (user.value ? hasPermission(user.value.role, p) : false);

  function apply(result: { accessToken: string; user: CurrentUser; refreshToken?: string }) {
    setAuthToken(result.accessToken);
    user.value = result.user;
    expired.value = false;
    if (result.refreshToken) writeRefresh(result.refreshToken);
  }

  function clear() {
    setAuthToken(null);
    user.value = null;
    writeRefresh(undefined);
  }

  async function login(username: string, password: string) {
    // 桌面端要在响应体里拿 refresh token；Web 端靠 Cookie，不要求返回
    apply(await api.auth.login(username, password, useStoredRefresh));
  }

  /** 修改自己的用户名：成功后更新当前用户（右上角显示随之变化） */
  async function updateDisplayName(displayName: string) {
    user.value = await api.auth.updateMe(displayName);
  }

  /** 刷新 access token（http.ts 遇到 401 时调用）；成功返回 true */
  async function refresh(): Promise<boolean> {
    try {
      apply(await api.auth.refresh(readRefresh()));
      return true;
    } catch {
      return false;
    }
  }

  /** 启动恢复是否已完成（路由守卫据此等待，避免未恢复就把已登录用户踢到登录页） */
  let settle: () => void = () => undefined;
  const restored = new Promise<void>((resolve) => {
    settle = resolve;
  });

  /** 应用启动时尝试用 refresh token（Cookie 或本机存储）恢复登录；无论成败都放行路由守卫 */
  async function restore() {
    try {
      await refresh();
    } finally {
      settle();
    }
  }

  /** 启动流程失败（连不上服务器等）时也要放行守卫，由页面自己展示错误 */
  function skipRestore() {
    settle();
  }

  async function logout() {
    try {
      await api.auth.logout(readRefresh());
    } catch {
      /* 网络失败也要清掉本地状态 */
    }
    clear();
  }

  // 注册给 http.ts：401 -> 刷新；刷新也失败 -> 标记失效
  setRefresher(refresh);
  setSessionExpiredHandler(() => {
    clear();
    expired.value = true;
  });

  return { user, expired, isLoggedIn, can, login, logout, restore, restored, skipRestore, refresh, updateDisplayName };
});
