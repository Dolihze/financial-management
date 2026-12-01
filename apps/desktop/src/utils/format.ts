import { formatMoney as formatMoneyWithSymbol, fromCents, toCents } from '@fm/shared';

export { fromCents, toCents };

/** 前端展示金额：千分位 + 两位小数，不带货币符号（如 1,234.50 / -0.50） */
export function formatMoney(cents: number): string {
  return formatMoneyWithSymbol(cents, '');
}

/** 今天的本地日期 YYYY-MM-DD（不能用 toISOString，会因时区差一天） */
export function today(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 统一的保存 / 删除失败处理：弹出错误提示；如果是乐观锁冲突（别人先改过了），再调用 reload 刷新当前页数据，
 * 这样页面上的 version 是最新的，用户重新操作不会反复冲突。
 */
import { ElMessage } from 'element-plus';
import { isVersionConflict } from '@/api/http';
export async function reportError(e: unknown, reload?: () => Promise<unknown> | unknown): Promise<void> {
  ElMessage.error(errorMessage(e));
  if (isVersionConflict(e) && reload) {
    try {
      await reload();
    } catch {
      /* 刷新失败不再提示第二次 */
    }
  }
}