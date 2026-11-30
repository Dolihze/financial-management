import { MAX_BATCH_YEAR, MIN_BATCH_YEAR, type ProjectArea } from '@fm/shared';

/** 批次号上限，与后端 MAX_BATCH_NO 保持一致 */
export const MAX_BATCH_NO = 100_000;

/**
 * 校验批次输入（字符串）。合法返回 null，否则返回具体原因。
 * - 甘肃电信：批次号，1 ~ MAX_BATCH_NO 的正整数；
 * - 安徽铁通：年份，MIN_BATCH_YEAR ~ MAX_BATCH_YEAR 的整数（只存一个年份，如 2009）。
 * 都拒绝空值、负数、小数、科学计数法、带空格/字母等怪异写法。
 */
export function validateBatchNo(raw: string | undefined, area: ProjectArea = '甘肃电信'): string | null {
  const v = (raw ?? '').trim();
  if (area === '安徽铁通') {
    if (!v) return '请输入年份';
    if (!/^\d+$/.test(v)) return '年份只能是数字，如 2009';
    const y = Number(v);
    if (y < MIN_BATCH_YEAR || y > MAX_BATCH_YEAR) return `年份必须在 ${MIN_BATCH_YEAR} ~ ${MAX_BATCH_YEAR} 之间`;
    return null;
  }
  if (!v) return '请输入批次号';
  if (!/^\d+$/.test(v)) return '批次号只能是正整数';
  const n = Number(v);
  if (n < 1) return '批次号必须从 1 开始';
  if (n > MAX_BATCH_NO) return `批次号不能超过 ${MAX_BATCH_NO}`;
  return null;
}
