/**
 * 金额 / 数量 / 日期的精确格式。**唯一出处**。
 *
 * ⚠️ 规格 02 §1 的三条硬规定，每一条都能让账目出错：
 *
 *  ① **金额用十进制字符串，恰好两位小数**（NUMERIC(11,2)，0.01—999999999.99）。
 *     用 JS `number` 传 0.1+0.2 会得到 0.30000000000000004 ——
 *     账本上多出浮点尾数，农户对不上账。AC17 专门验这个。
 *  ② **数量三位小数**（NUMERIC(12,3)）。
 *  ③ **作业日 `occurredOn` 是真实作业日**，不是创建时间。
 */

/** 金额：恰好两位小数的十进制字符串，正数 */
export const MONEY_RE = /^(?:0|[1-9]\d{0,8})\.\d{2}$/
/** 数量：恰好三位小数 */
export const QUANTITY_RE = /^(?:0|[1-9]\d{0,8})\.\d{3}$/
/** 面积：恰好三位小数 */
export const AREA_RE = /^(?:0|[1-9]\d{0,8})\.\d{3}$/
/** 作业日：YYYY-MM-DD */
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
/** 当地时刻：HH:mm（可空） */
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

export const MONEY_MAX = '999999999.99'
export const QUANTITY_MAX = '999999999.999'

/**
 * 校验金额字符串。
 * ⚠️ **不用 `Number()` 判断** —— `Number('1e2')` 是 100、`Number(' 1.00 ')` 是 1，
 *    这两个都不该通过。只认正则，纯字符串比对。
 */
export function isValidMoney(s: string): boolean {
  if (!MONEY_RE.test(s)) return false
  // 金额必须 > 0（规格：范围 0.01 起，不收负金额；正负由 direction 表达）
  return s !== '0.00'
}

/**
 * 校验数量字符串（三位小数，且不能是 0.000）。
 * @param s 前端传上来的十进制字符串，如 `"12.500"`（斤/公斤/亩都走这条）
 * @returns 合法返回 true；调用方据此决定放行还是回 VALIDATION_FAILED
 */
export function isValidQuantity(s: string): boolean {
  if (!QUANTITY_RE.test(s)) return false
  return s !== '0.000'
}

/**
 * 斤 → 公斤，**十进制精确转换**（规格 02 §1：1 斤 = 0.5 kg）。
 *
 * ⚠️ 页面可以显示斤，但**保存前必须在这里转**，且不许用浮点乘。
 *    写这个函数是为了让"转换只发生在一处" —— 各页面自己 `* 0.5` 迟早出偏差。
 */
export function jinToKg(jin: string): string | null {
  if (!QUANTITY_RE.test(jin)) return null
  // 把三位小数的字符串当成"千分之一斤"的整数，除以 2 得"千分之一公斤"
  const [int = '0', frac = ''] = jin.split('.')
  const thousandthsOfJin = BigInt(int + frac)
  const thousandthsOfKg = thousandthsOfJin / 2n
  const whole = thousandthsOfKg / 1000n
  const rest = (thousandthsOfKg % 1000n).toString().padStart(3, '0')
  return `${whole}.${rest}`
}
