/**
 * 「记住账号」：桌面端（Tauri）本机凭据存储的前端封装。
 *
 * 密码由 Rust 侧用 Windows DPAPI 加密后存在本机文件，只有当前 Windows 用户能解开；
 * 不经过后端、不入数据库、不上传服务器。Web 端没有安全的本机加密存储，所以这个功能只在桌面端提供
 * （`credentialsSupported()` 为 false 时登录页不显示相关界面）。
 * 所有函数都「尽力而为」：失败只返回空 / false，绝不抛错，不能影响登录本身。
 */
import { invoke } from '@tauri-apps/api/core';
import { isTauri } from './backend';

export interface SavedAccount {
  username: string;
  /** 解密后的密码；无法解密（换了电脑 / Windows 用户）或没保存时为空串 */
  password: string;
}

/** 当前环境是否支持「记住账号」（只有桌面端支持） */
export const credentialsSupported = (): boolean => isTauri();

/** 读取全部已保存账号，最近登录的在前 */
export async function listSavedAccounts(): Promise<SavedAccount[]> {
  if (!credentialsSupported()) return [];
  try {
    return await invoke<SavedAccount[]>('credentials_list');
  } catch (e) {
    console.warn('读取已保存的账号失败', e);
    return [];
  }
}

/**
 * 保存（或更新）账号并移到最前。
 * @returns 'saved' 连密码一起保存；'username-only' 只保存了账号（系统不支持加密密码）；'failed' 保存失败
 */
export async function saveAccount(username: string, password: string): Promise<'saved' | 'username-only' | 'failed'> {
  if (!credentialsSupported()) return 'failed';
  try {
    return (await invoke<boolean>('credentials_save', { username, password })) ? 'saved' : 'username-only';
  } catch (e) {
    console.warn('保存账号失败', e);
    return 'failed';
  }
}

/** 删除某个已保存账号；返回是否成功 */
export async function removeSavedAccount(username: string): Promise<boolean> {
  if (!credentialsSupported()) return false;
  try {
    await invoke('credentials_remove', { username });
    return true;
  } catch (e) {
    console.warn('删除已保存的账号失败', e);
    return false;
  }
}
