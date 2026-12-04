import {
  MAX_SESSIONS_PER_USER,
  passwordProblem,
  type AuthResult,
  type CurrentUser,
  type UserAccount,
  type UserRole
} from '@fm/shared';
import type { Actor } from './actor';
import type { Db, Queryable } from '../db/database';
import { isUniqueViolation } from '../db/database';
import { writeAudit } from '../services/audit';
import { RateLimiter } from './rateLimiter';
import { AppError, assertUpdated, assertVersion, newId, nowIso } from '../utils';
import { dummyHash, hashPassword, verifyPassword } from './password';
import {
  ACCESS_TTL_SECONDS,
  hashRefreshToken,
  newRefreshToken,
  REFRESH_TTL_MS,
  signAccessToken,
  verifyAccessToken,
  type AccessClaims
} from './tokens';

/** 连续输错密码的锁定策略：5 次后锁 15 分钟 */
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;
/** 会话最近活动在此窗口内才算「在线」；必须大于 access token 有效期（15 分钟），见 USER_SELECT 的说明 */
export const ONLINE_WINDOW_MS = 20 * 60 * 1000;

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  role: UserRole;
  password_hash: string;
  active: number;
  failed_attempts: number;
  locked_until: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

const toCurrent = (r: UserRow): CurrentUser => ({
  id: r.id,
  username: r.username,
  displayName: r.display_name,
  role: r.role
});

const BAD_LOGIN = () => new AppError('账号或密码错误', 401, 'INVALID_CREDENTIALS');
/** 锁定提示：真实用户与不存在的用户名共用同一个文案与状态码，攻击者无法借此判断用户名是否存在 */
const LOCKED = () => new AppError(`连续输错密码次数过多，账号已被临时锁定，请 ${LOCK_MINUTES} 分钟后再试`, 429, 'ACCOUNT_LOCKED');
const BAD_REFRESH = () => new AppError('登录已失效，请重新登录', 401, 'INVALID_REFRESH');

/** 登录请求带来的环境信息（只用于会话记录，不参与校验） */
export interface ClientInfo {
  userAgent?: string;
  /**
   * 客户端生成并保存的随机设备标识（只用于去重，不是安全凭证）。
   * 同一账号同一设备再次登录时，撤销该设备的旧会话；缺省 / 空串 = 未知设备，不参与去重。
   */
  deviceId?: string;
}

/** 设备标识的合法形态：客户端生成的 UUID 之类，限长、限字符（也用于路由层校验） */
export const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export interface Tokens {
  result: AuthResult;
  /** refresh token 明文：由路由层放进 HttpOnly Cookie（或按请求要求放进响应体） */
  refreshToken: string;
}

/**
 * 认证与用户管理。
 *
 * 会话模型：access token（JWT，15 分钟）+ refresh token（随机串，只存哈希，30 天，每次刷新轮换）。
 * - 每个请求除了验 JWT 签名，还会查 auth_session 与用户是否仍有效，所以「停用用户 / 登出 / 改密」立即生效；
 * - refresh 重放检测：旧 refresh token 再次出现 = 可能被盗用，整条会话作废；
 * - 同一账号最多 MAX_SESSIONS_PER_USER 个在线会话，超出时最早的被挤下线。
 */
export class AuthService {
  /**
   * 「不存在的用户名」的失败计数（内存，按小写用户名）：与真实用户用同一阈值与锁定时长，
   * 这样连错 5 次后无论用户名是否存在都得到同样的 429，攻击者无法靠「是否被锁」枚举用户名。
   * 键数有上限，进程重启即清空（只影响对不存在用户名的防枚举，不影响真实账号的数据库锁定）。
   */
  private readonly ghostFailures = new RateLimiter({ max: MAX_FAILED_ATTEMPTS, windowMs: LOCK_MINUTES * 60_000 });

  constructor(
    private readonly db: Db,
    private readonly secret: Uint8Array
  ) {}

  // ---------- 登录 / 刷新 / 登出 ----------

  async login(username: string, password: string, client: ClientInfo = {}): Promise<Tokens> {
    const name = username.trim();
    // 账号（username）或用户名（display_name）都能登录；账号优先。
    // 账号与用户名共用一个命名空间（见 assertNameFree），所以最多命中一行，不会有歧义。
    const row = await this.db.get<UserRow>(
      `SELECT * FROM app_user WHERE lower(username) = lower(?) OR lower(display_name) = lower(?)
       ORDER BY (lower(username) = lower(?)) DESC LIMIT 1`,
      name, name, name
    );

    if (!row) {
      const ghostKey = name.toLowerCase();
      // 已被「锁定」的幽灵用户名：与真实用户同样返回 429，同样不再校验密码
      if (this.ghostFailures.peek(ghostKey)) throw LOCKED();
      await verifyPassword(password, await dummyHash()); // 不存在也耗时一致，防止探测用户名
      // 与真实用户一致：前 MAX_FAILED_ATTEMPTS 次失败都是 401（第 N 次触发锁定），之后才是 429
      this.ghostFailures.hit(ghostKey);
      throw BAD_LOGIN();
    }
    if (row.locked_until && row.locked_until > nowIso()) throw LOCKED();
    const ok = await verifyPassword(password, row.password_hash);
    if (!ok) {
      await this.recordFailure(row);
      throw BAD_LOGIN();
    }
    if (row.active !== 1) throw new AppError('账号已停用，请联系管理员', 403, 'USER_DISABLED');

    return this.db.transaction(async (tx) => {
      await tx.run('UPDATE app_user SET failed_attempts = 0, locked_until = NULL WHERE id = ?', row.id);
      // 先锁住用户行：同一账号并发登录时，「超出上限就挤掉最早的」按顺序执行，不会都看到旧的会话数
      await tx.get('SELECT id FROM app_user WHERE id = ? FOR UPDATE', row.id);
      // 同一设备重复登录（含直接关窗口后再登录）：撤销它的旧会话，在线设备数不会因此增加
      await this.revokeDeviceSessions(tx, row.id, client.deviceId);
      await this.enforceSessionCap(tx, row.id);
      const tokens = await this.createSession(tx, row, client);
      await writeAudit(tx, { id: row.id, name: row.username }, 'user', row.id, 'login', {});
      return tokens;
    });
  }

  /** 失败计数 +1，达到上限则锁定。用单条 UPDATE 原子完成，并发输错也不会漏计 */
  private async recordFailure(row: UserRow): Promise<void> {
    const lockUntil = new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString();
    await this.db.run(
      `UPDATE app_user
         SET failed_attempts = CASE WHEN failed_attempts + 1 >= ? THEN 0 ELSE failed_attempts + 1 END,
             locked_until    = CASE WHEN failed_attempts + 1 >= ? THEN ? ELSE locked_until END
       WHERE id = ?`,
      MAX_FAILED_ATTEMPTS, MAX_FAILED_ATTEMPTS, lockUntil, row.id
    );
  }

  /** 撤销该用户在同一设备上仍有效的会话（deviceId 为空 = 未知设备，什么都不做） */
  private async revokeDeviceSessions(tx: Queryable, userId: string, deviceId: string | undefined): Promise<void> {
    if (!deviceId) return;
    await tx.run(
      "UPDATE auth_session SET revoked_at = ? WHERE user_id = ? AND device_id = ? AND device_id <> '' AND revoked_at IS NULL",
      nowIso(), userId, deviceId
    );
  }

  /** 在线会话已满时，撤销最早的会话，给新会话腾出位置 */
  private async enforceSessionCap(tx: Queryable, userId: string): Promise<void> {
    const alive = await tx.all<{ id: string }>(
      `SELECT id FROM auth_session WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY last_used_at ASC, seq ASC`,
      userId, nowIso()
    );
    const excess = alive.length - (MAX_SESSIONS_PER_USER - 1);
    if (excess > 0) {
      const ids = alive.slice(0, excess).map((s) => s.id);
      await tx.run('UPDATE auth_session SET revoked_at = ? WHERE id = ANY(?)', nowIso(), ids);
    }
  }

  private async createSession(tx: Queryable, user: UserRow, client: ClientInfo): Promise<Tokens> {
    const sessionId = newId();
    const refreshToken = newRefreshToken();
    const now = nowIso();
    await tx.run(
      `INSERT INTO auth_session (id, user_id, refresh_hash, created_at, last_used_at, expires_at, user_agent, device_id)
       VALUES (?,?,?,?,?,?,?,?)`,
      sessionId, user.id, hashRefreshToken(refreshToken), now, now,
      new Date(Date.now() + REFRESH_TTL_MS).toISOString(), (client.userAgent ?? '').slice(0, 300), client.deviceId ?? ''
    );
    return { result: await this.buildResult(user, sessionId), refreshToken };
  }

  private async buildResult(user: UserRow, sessionId: string): Promise<AuthResult> {
    return {
      accessToken: await signAccessToken(this.secret, { userId: user.id, sessionId, role: user.role }),
      expiresIn: ACCESS_TTL_SECONDS,
      user: toCurrent(user)
    };
  }

  /**
   * 用 refresh token 换新的 access + refresh（旧 refresh 立即作废，即「轮换」）。
   * - 命中当前哈希：轮换；
   * - 命中上一个哈希（prev_hash）：说明旧 token 被重放，整条会话撤销；
   * - 都不命中 / 会话已撤销或过期 / 用户停用：401。
   */
  async refresh(refreshToken: string): Promise<Tokens> {
    const hash = hashRefreshToken(refreshToken);
    // 失败路径不能被外层事务的回滚抹掉（重放时的「撤销会话」必须落库），所以先用事务外的查询判断
    const replayed = await this.db.get<{ id: string }>('SELECT id FROM auth_session WHERE prev_hash = ? AND revoked_at IS NULL', hash);
    if (replayed) {
      await this.db.run('UPDATE auth_session SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', nowIso(), replayed.id);
      throw BAD_REFRESH();
    }

    return this.db.transaction(async (tx) => {
      // 锁住会话行：同一个 refresh token 的并发刷新只有一个能轮换成功，另一个看到的是已轮换后的状态
      const s = await tx.get<{ id: string; user_id: string; expires_at: string; revoked_at: string | null }>(
        'SELECT id, user_id, expires_at, revoked_at FROM auth_session WHERE refresh_hash = ? FOR UPDATE',
        hash
      );
      if (!s || s.revoked_at || s.expires_at <= nowIso()) throw BAD_REFRESH();
      const user = await tx.get<UserRow>('SELECT * FROM app_user WHERE id = ?', s.user_id);
      if (!user || user.active !== 1) throw BAD_REFRESH();

      const next = newRefreshToken();
      const { changes } = await tx.run(
        `UPDATE auth_session SET prev_hash = refresh_hash, refresh_hash = ?, last_used_at = ?, expires_at = ?
         WHERE id = ? AND refresh_hash = ? AND revoked_at IS NULL`,
        hashRefreshToken(next), nowIso(), new Date(Date.now() + REFRESH_TTL_MS).toISOString(), s.id, hash
      );
      if (changes === 0) throw BAD_REFRESH();
      return { result: await this.buildResult(user, s.id), refreshToken: next };
    });
  }

  async logout(sessionId: string): Promise<void> {
    await this.db.run('UPDATE auth_session SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', nowIso(), sessionId);
  }

  /** 凭 refresh token 登出（access 已过期时也能登出）；token 无效时静默忽略 */
  async logoutByRefreshToken(refreshToken: string): Promise<void> {
    const hash = hashRefreshToken(refreshToken);
    await this.db.run(
      'UPDATE auth_session SET revoked_at = ? WHERE (refresh_hash = ? OR prev_hash = ?) AND revoked_at IS NULL',
      nowIso(), hash, hash
    );
  }

  // ---------- 请求鉴权 ----------

  /**
   * 校验 access token 并确认会话、用户仍然有效，返回当前用户。
   * 每个请求一次主键查询：这是「停用用户、登出、改密」能立即生效的代价（5~30 人规模完全可接受）。
   */
  async authenticate(accessToken: string): Promise<{ user: CurrentUser; claims: AccessClaims } | null> {
    const claims = await verifyAccessToken(this.secret, accessToken);
    if (!claims) return null;
    const row = await this.db.get<UserRow & { revoked_at: string | null; expires_at: string }>(
      `SELECT u.*, s.revoked_at, s.expires_at
       FROM auth_session s JOIN app_user u ON u.id = s.user_id
       WHERE s.id = ? AND s.user_id = ?`,
      claims.sessionId, claims.userId
    );
    if (!row || row.revoked_at || row.expires_at <= nowIso() || row.active !== 1) return null;
    // 角色以库里为准（改角色后立即生效），不信任 token 里的 role
    return { user: toCurrent(row), claims: { ...claims, role: row.role } };
  }

  // ---------- 当前用户自助：改密码 ----------

  async changeOwnPassword(me: CurrentUser, sessionId: string, oldPassword: string, newPassword: string): Promise<void> {
    const problem = passwordProblem(newPassword);
    if (problem) throw new AppError(problem, 400, 'WEAK_PASSWORD');
    const row = await this.db.get<UserRow>('SELECT * FROM app_user WHERE id = ?', me.id);
    if (!row || !(await verifyPassword(oldPassword, row.password_hash))) {
      throw new AppError('原密码不正确', 400, 'WRONG_PASSWORD');
    }
    const hash = await hashPassword(newPassword);
    await this.db.transaction(async (tx) => {
      await tx.run('UPDATE app_user SET password_hash = ?, updated_at = ?, version = version + 1 WHERE id = ?', hash, nowIso(), me.id);
      // 改密后踢掉该用户的其他会话，只保留当前这个
      await tx.run('UPDATE auth_session SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL', nowIso(), me.id, sessionId);
      await writeAudit(tx, { id: me.id, name: me.username }, 'user', me.id, 'change_password', {});
    });
  }

  /**
   * 当前用户自助修改自己的用户名（displayName）：不涉及角色 / 启停 / 会话，任何登录用户都可以。
   * 与管理员编辑共用唯一性规则（含与他人账号的跨列冲突）。行锁串行化并发修改，所以不需要客户端带 version。
   * 返回最新的当前用户信息，前端据此刷新右上角显示。
   */
  async updateOwnDisplayName(me: CurrentUser, displayName: string): Promise<CurrentUser> {
    const next = displayName.trim();
    return this.db.transaction(async (tx) => {
      const cur = await tx.get<UserRow>('SELECT * FROM app_user WHERE id = ? FOR UPDATE', me.id);
      if (!cur) throw new AppError('用户不存在', 404, 'NOT_FOUND');
      if (next === cur.display_name) return toCurrent(cur);
      if (next.toLowerCase() !== cur.display_name.toLowerCase()) {
        await this.assertNamesFree(tx, { displayName: next }, me.id);
      }
      try {
        await tx.transaction((sp) =>
          sp.run('UPDATE app_user SET display_name = ?, updated_at = ?, version = version + 1 WHERE id = ?', next, nowIso(), me.id)
        );
      } catch (e) {
        if (isUniqueViolation(e)) throw new AppError(`用户名「${next}」已被占用`, 409, 'DUPLICATE');
        throw e;
      }
      await writeAudit(tx, { id: me.id, name: cur.username }, 'user', me.id, 'update', {
        before: { displayName: cur.display_name },
        after: { displayName: next },
        self: true
      });
      return toCurrent({ ...cur, display_name: next });
    });
  }

  // ---------- 用户管理（管理员） ----------

  /**
   * 「在线设备数」：未撤销、未过期，且最近 ONLINE_WINDOW_MS 内有过活动的会话。
   * 直接关窗口不会通知服务器，会话在库里仍有效（refresh token 30 天），所以不能只数「没被撤销」，
   * 否则数字只增不减。活跃客户端至少每 15 分钟（access token 有效期）刷新一次并更新 last_used_at，
   * 窗口取得比它大，活跃用户不会被误判为离线。
   */
  private static readonly USER_SELECT = `
    SELECT u.*, (
      SELECT COUNT(*) FROM auth_session s
      WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > ? AND s.last_used_at > ?
    ) AS session_count
    FROM app_user u`;

  private static onlineSince(): string {
    return new Date(Date.now() - ONLINE_WINDOW_MS).toISOString();
  }

  private static toAccount(r: UserRow & { session_count: number }): UserAccount {
    return {
      ...toCurrent(r),
      active: r.active === 1,
      sessionCount: r.session_count,
      locked: !!r.locked_until && r.locked_until > nowIso(),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      version: r.version
    };
  }

  async listUsers(): Promise<UserAccount[]> {
    const rows = await this.db.all<UserRow & { session_count: number }>(
      `${AuthService.USER_SELECT} ORDER BY u.created_at, u.seq`,
      nowIso(), AuthService.onlineSince()
    );
    return rows.map(AuthService.toAccount);
  }

  private async getUser(id: string): Promise<UserAccount> {
    const row = await this.db.get<UserRow & { session_count: number }>(`${AuthService.USER_SELECT} WHERE u.id = ?`, nowIso(), AuthService.onlineSince(), id);
    if (!row) throw new AppError('用户不存在', 404, 'NOT_FOUND');
    return AuthService.toAccount(row);
  }

  /**
   * 账号（username）与用户名（display_name）共用一个命名空间：任何一个都能用来登录，
   * 所以不允许 A 的账号等于 B 的用户名（否则登录有歧义）。同一列内的重复由唯一索引兜底，
   * 这里再检查「跨列」的冲突；先拿咨询锁（事务级），串行化并发的创建 / 改名，避免两个事务同时通过检查。
   */
  private async assertNamesFree(tx: Queryable, names: { username?: string; displayName?: string }, selfId: string): Promise<void> {
    await tx.run('SELECT pg_advisory_xact_lock(hashtext(?))', 'app-user-names');
    const clash = async (value: string, label: string) => {
      const hit = await tx.get<{ id: string }>(
        'SELECT id FROM app_user WHERE id <> ? AND (lower(username) = lower(?) OR lower(display_name) = lower(?)) LIMIT 1',
        selfId, value, value
      );
      if (hit) throw new AppError(`${label}「${value}」已被占用（账号与用户名不能与其他用户的账号或用户名相同）`, 409, 'DUPLICATE');
    };
    if (names.username !== undefined) await clash(names.username, '账号');
    if (names.displayName !== undefined) await clash(names.displayName, '用户名');
  }

  async createUser(
    actor: Actor,
    input: { username: string; displayName: string; role: UserRole; password: string }
  ): Promise<UserAccount> {
    const username = input.username.trim();
    // 用户名留空时默认等于账号
    const displayName = input.displayName.trim() || username;
    const problem = passwordProblem(input.password);
    if (problem) throw new AppError(problem, 400, 'WEAK_PASSWORD');
    const hash = await hashPassword(input.password);
    const id = newId();
    const now = nowIso();
    await this.db.transaction(async (tx) => {
      await this.assertNamesFree(tx, { username, displayName }, id);
      try {
        await tx.transaction((sp) =>
          sp.run(
            `INSERT INTO app_user (id, username, display_name, role, password_hash, active, created_at, updated_at)
             VALUES (?,?,?,?,?,1,?,?)`,
            id, username, displayName, input.role, hash, now, now
          )
        );
      } catch (e) {
        if (isUniqueViolation(e)) throw new AppError(`账号「${username}」或用户名「${displayName}」已存在`, 409, 'DUPLICATE');
        throw e;
      }
      await writeAudit(tx, actor, 'user', id, 'create', { username, role: input.role });
    });
    return this.getUser(id);
  }

  /** 修改显示名 / 角色 / 启停；不能把最后一个有效管理员降级或停用 */
  async updateUser(
    actor: Actor,
    id: string,
    patch: { displayName?: string; role?: UserRole; active?: boolean },
    expectedVersion: number
  ): Promise<UserAccount> {
    await this.db.transaction(async (tx) => {
      // 锁住所有管理员行再判断「是否还剩有效管理员」，避免两个管理员同时互相降级 / 停用
      await tx.all("SELECT id FROM app_user WHERE role = 'admin' ORDER BY id FOR UPDATE");
      const cur = await tx.get<UserRow>('SELECT * FROM app_user WHERE id = ? FOR UPDATE', id);
      if (!cur) throw new AppError('用户不存在', 404, 'NOT_FOUND');
      assertVersion(cur.version, expectedVersion, '用户');

      const displayName = patch.displayName?.trim() || cur.display_name;
      if (displayName.toLowerCase() !== cur.display_name.toLowerCase()) {
        await this.assertNamesFree(tx, { displayName }, id);
      }
      const role = patch.role ?? cur.role;
      const active = patch.active ?? cur.active === 1;
      const losesAdmin = cur.role === 'admin' && cur.active === 1 && (role !== 'admin' || !active);
      if (losesAdmin) {
        const others = (await tx.get<{ n: number }>("SELECT COUNT(*) AS n FROM app_user WHERE role = 'admin' AND active = 1 AND id <> ?", id))!.n;
        if (others === 0) throw new AppError('至少要保留一个有效的管理员', 409, 'LAST_ADMIN');
      }
      let changes: number;
      try {
        ({ changes } = await tx.transaction((sp) =>
          sp.run(
            'UPDATE app_user SET display_name = ?, role = ?, active = ?, updated_at = ?, version = version + 1 WHERE id = ? AND version = ?',
            displayName, role, active ? 1 : 0, nowIso(), id, expectedVersion
          )
        ));
      } catch (e) {
        if (isUniqueViolation(e)) throw new AppError(`用户名「${displayName}」已被占用`, 409, 'DUPLICATE');
        throw e;
      }
      assertUpdated(changes, '用户');
      // 停用 / 改角色后，立刻踢掉该用户所有会话（停用 = 马上下线）
      if (!active || role !== cur.role) {
        await tx.run('UPDATE auth_session SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', nowIso(), id);
      }
      await writeAudit(tx, actor, 'user', id, 'update', {
        before: { displayName: cur.display_name, role: cur.role, active: cur.active === 1 },
        after: { displayName, role, active }
      });
    });
    return this.getUser(id);
  }

  /** 管理员重置他人密码：同时撤销该用户全部会话 */
  async resetPassword(actor: Actor, id: string, newPassword: string, expectedVersion: number): Promise<void> {
    const problem = passwordProblem(newPassword);
    if (problem) throw new AppError(problem, 400, 'WEAK_PASSWORD');
    const hash = await hashPassword(newPassword);
    await this.db.transaction(async (tx) => {
      const cur = await tx.get<UserRow>('SELECT * FROM app_user WHERE id = ? FOR UPDATE', id);
      if (!cur) throw new AppError('用户不存在', 404, 'NOT_FOUND');
      assertVersion(cur.version, expectedVersion, '用户');
      const { changes } = await tx.run(
        'UPDATE app_user SET password_hash = ?, failed_attempts = 0, locked_until = NULL, updated_at = ?, version = version + 1 WHERE id = ? AND version = ?',
        hash, nowIso(), id, expectedVersion
      );
      assertUpdated(changes, '用户');
      await tx.run('UPDATE auth_session SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', nowIso(), id);
      await writeAudit(tx, actor, 'user', id, 'reset_password', {});
    });
  }

  /**
   * 管理员手动解锁：清零失败计数与锁定时间（被恶意输错锁住的账号不必干等 15 分钟）。
   * 不改密码、不踢会话；写审计。账号没被锁定时也允许调用（幂等）。
   */
  async unlockUser(actor: Actor, id: string): Promise<UserAccount> {
    await this.db.transaction(async (tx) => {
      const cur = await tx.get<UserRow>('SELECT * FROM app_user WHERE id = ? FOR UPDATE', id);
      if (!cur) throw new AppError('用户不存在', 404, 'NOT_FOUND');
      await tx.run('UPDATE app_user SET failed_attempts = 0, locked_until = NULL, updated_at = ?, version = version + 1 WHERE id = ?', nowIso(), id);
      await writeAudit(tx, actor, 'user', id, 'unlock', { wasLocked: !!cur.locked_until && cur.locked_until > nowIso() });
    });
    return this.getUser(id);
  }

  // ---------- 启动引导 ----------

  /**
   * 用户表为空时，用环境变量里的账号创建第一个管理员；之后不再读取。
   * 并发启动多个实例时由唯一索引 + 咨询锁兜底，只会创建一个。
   */
  async bootstrapAdmin(username: string | undefined, password: string | undefined): Promise<boolean> {
    if (!username || !password) return false;
    const problem = passwordProblem(password);
    if (problem) throw new Error(`FM_BOOTSTRAP_ADMIN_PASSWORD 不符合密码规则：${problem}`);
    const hash = await hashPassword(password);
    return this.db.transaction(async (tx) => {
      await tx.run('SELECT pg_advisory_xact_lock(hashtext(?))', 'bootstrap-admin');
      const n = (await tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_user'))!.n;
      if (n > 0) return false;
      const id = newId();
      const now = nowIso();
      await tx.run(
        `INSERT INTO app_user (id, username, display_name, role, password_hash, active, created_at, updated_at)
         VALUES (?,?,?,'admin',?,1,?,?)`,
        id, username.trim(), username.trim(), hash, now, now
      );
      await writeAudit(tx, { id: 'system', name: '系统' }, 'user', id, 'bootstrap_admin', { username: username.trim() });
      return true;
    });
  }
}
