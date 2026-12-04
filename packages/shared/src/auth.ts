/**
 * 用户 / 角色 / 权限（前后端共用）。
 *
 * 固定两个角色：管理员（admin）、用户（user）。路由与菜单都按「权限点」判断，不直接写角色名；
 * 以后调整角色能力只改 ROLE_PERMISSIONS 这一处。
 */
export const USER_ROLES = ['admin', 'user'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const USER_ROLE_LABELS: Record<UserRole, string> = {
  admin: '管理员',
  user: '用户'
};

/**
 * 权限点：
 * - data:read   查看全部业务数据（账户 / 流水 / 总览 / 项目 / 合同 / 批次 / 附件）；所有登录用户都有
 * - data:write  业务数据的新增 / 修改 / 删除 / 导入 / 存档 / 附件上传（所有业务写操作）
 * - user:manage 用户管理（新增 / 停用 / 重置密码 / 改角色）与查看审计日志
 */
export const PERMISSIONS = ['data:read', 'data:write', 'user:manage'] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<UserRole, readonly Permission[]> = {
  admin: ['data:read', 'data:write', 'user:manage'],
  user: ['data:read', 'data:write']
};

export function hasPermission(role: UserRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** 同一账号同时在线（未过期未撤销的会话）上限：超出时最早的会话被挤下线 */
export const MAX_SESSIONS_PER_USER = 5;

/** 当前登录用户（不含密码等敏感信息） */
export interface CurrentUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
}

/** 用户管理列表里的用户 */
export interface UserAccount extends CurrentUser {
  active: boolean;
  /** 在线会话数（未过期未撤销，且最近约 20 分钟内有活动；直接关窗口的会话过一会儿就不再计入） */
  sessionCount: number;
  /** 当前是否因连续输错密码被临时锁定（管理员可手动解锁） */
  locked: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface LoginInput {
  username: string;
  password: string;
}

/** 登录 / 刷新的响应：accessToken 放内存，refresh token 在 HttpOnly Cookie 里（桌面端可由 body 带回） */
export interface AuthResult {
  accessToken: string;
  /** access token 的有效秒数 */
  expiresIn: number;
  user: CurrentUser;
  /** 仅当请求声明 `returnRefreshToken: true`（Tauri 桌面端，不用 Cookie）时返回 */
  refreshToken?: string;
}

/**
 * 账号（username）与用户名（displayName）共用的字符规则：字母、数字、中文和 _ . -，不含空格和其他符号。
 * 两者都能用来登录，所以不允许空格 / 特殊符号带来的歧义。
 */
export const USER_NAME_PATTERN = /^[A-Za-z0-9_.\-\u4e00-\u9fa5]+$/;
export const USER_NAME_MAX_LENGTH = 50;
export const USER_NAME_CHARS_MESSAGE = '只能包含字母、数字、中文和 _ . -';

/** 校验账号 / 用户名（已 trim）；返回问题描述，合法返回 null。label 用于拼提示文案 */
export function userNameProblem(value: string, label: '账号' | '用户名', minLength = 1): string | null {
  if (value.length < minLength) return minLength > 1 ? `${label}至少 ${minLength} 个字符` : `${label}不能为空`;
  if (value.length > USER_NAME_MAX_LENGTH) return `${label}不能超过 ${USER_NAME_MAX_LENGTH} 个字符`;
  if (!USER_NAME_PATTERN.test(value)) return `${label}${USER_NAME_CHARS_MESSAGE}`;
  return null;
}

/** 密码规则：至少 8 位，必须同时包含字母和数字 */
export const PASSWORD_MIN_LENGTH = 8;
export function passwordProblem(pw: string): string | null {
  if (pw.length < PASSWORD_MIN_LENGTH) return `密码至少 ${PASSWORD_MIN_LENGTH} 位`;
  if (pw.length > 128) return '密码不能超过 128 位';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return '密码必须同时包含字母和数字';
  return null;
}
