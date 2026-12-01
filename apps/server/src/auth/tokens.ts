import { createHash, randomBytes } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';
import type { UserRole } from '@fm/shared';

/** access token：15 分钟；refresh token：30 天（每次刷新轮换） */
export const ACCESS_TTL_SECONDS = 15 * 60;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const ISSUER = 'fm-server';
const AUDIENCE = 'fm-client';

export interface AccessClaims {
  userId: string;
  sessionId: string;
  role: UserRole;
}

export const MIN_SECRET_BYTES = 32;

/** 校验 JWT 密钥（唯一的校验规则）：缺失或太短直接报错，不要带着弱密钥上线；通过则原样返回 */
export function validateJwtSecret(raw: string | undefined): string {
  if (raw === undefined || Buffer.byteLength(raw, 'utf8') < MIN_SECRET_BYTES) {
    throw new Error(`未配置有效的 JWT 密钥：请设置环境变量 FM_JWT_SECRET（至少 ${MIN_SECRET_BYTES} 字节的随机串）。开发环境请用 npm run dev 启动。`);
  }
  return raw;
}

/** 校验并转成签名用的字节串 */
export function parseJwtSecret(raw: string | undefined): Uint8Array {
  return new TextEncoder().encode(validateJwtSecret(raw));
}

export async function signAccessToken(secret: Uint8Array, c: AccessClaims): Promise<string> {
  return new SignJWT({ sid: c.sessionId, role: c.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(c.userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TTL_SECONDS}s`)
    .sign(secret);
}

/** 校验 access token；无效 / 过期返回 null（不抛错，调用方统一回 401） */
export async function verifyAccessToken(secret: Uint8Array, token: string): Promise<AccessClaims | null> {
  try {
    const { payload } = await jwtVerify(token, secret, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'] });
    if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') return null;
    if (payload.role !== 'admin' && payload.role !== 'accountant') return null;
    return { userId: payload.sub, sessionId: payload.sid, role: payload.role };
  } catch {
    return null;
  }
}

/** 随机 256 位 refresh token（base64url） */
export function newRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

/** refresh token 只存 SHA-256 哈希：库泄露也无法直接拿去换 token */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
