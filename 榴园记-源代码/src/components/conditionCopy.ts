import type { Conditions, Risk } from '@/domain/rules'
import { daysSinceIrrigation } from '@/domain/rules'

/**
 * 天气 / 灌水 / 裂果风险的展示文案。**只此一份**：首页、结果页、提醒页都从这里取，
 * 改一个字不用改三处，也不会出现"首页说不知道、提醒页说没灌过"这种口径打架。
 *
 * 三条口径（docs/前端设计.md §3.3 第 3 条）：
 *   - 天气没拿到 → "天气未知"，不是"没雨"
 *   - 灌水没记录 → "不知道你多久没灌过"，不是"没灌过"
 *   - 风险算不出 → "判断不了"，不是"低"
 */

/**
 * @param reasonText 拿不到天气时的**原因**（"连不上服务器，拿不到天气"这类）。
 *   只写"天气未知"农户不知道为什么，也分不清是自己没网还是服务挂了。
 *   没给原因就退回中性的"天气未知"，**不许编一个**。
 */
export function weatherLabel(c: Conditions, reasonText?: string | null): string {
  const w = c.weather
  if (!w || w.rainNext48h === null) return reasonText || '天气未知'
  const parts: string[] = []
  if (w.rainNext48h) parts.push('两天内有雨')
  else parts.push('两天内没雨')
  if (w.tempMaxC !== null) parts.push(`最高 ${Math.round(w.tempMaxC)}°C`)
  if (w.rain24hMm !== null) parts.push(`24h 降水 ${w.rain24hMm.toFixed(1)}mm`)
  return parts.join(' · ')
}

/**
 * 灌水一句话：多久没灌过。
 * @param c 环境条件快照，来自 store 的 conditions（`lastIrrigationAt` 是农户自己记的时间）
 * @param now 当前毫秒时间戳，调用方传 `Date.now()` —— 不在这里取，方便同屏多次调用对同一时刻
 * @returns 上屏短语；没有记录时返回"不知道你多久没灌过"，**不写"没灌过"**
 */
export function irrigationLabel(c: Conditions, now: number): string {
  const d = daysSinceIrrigation(c, now)
  if (d === null) return '不知道你多久没灌过'
  return d === 0 ? '今天灌过水' : `${d} 天前灌过水`
}

/**
 * 裂果风险一句话。
 * @param r 风险结论，来自 `domain/rules` 算出的 `Risk`；`null` = 没算出来
 * @returns "低/中/高"；算不出返回"判断不了"，**不拿"低"顶**
 */
export function riskLabel(r: Risk | null): string {
  switch (r?.level) {
    case 'low':
      return '低'
    case 'medium':
      return '中'
    case 'high':
      return '高'
    default:
      return '判断不了'
  }
}

/** 徽标配色：高用石榴红、中用琥珀、低用叶绿；判断不了用中性灰——不许借"低"的绿色 */
/**
 * @param r 风险结论，同 `riskLabel` 的那一份
 * @returns 徽标的 class 名（`b-garnet` / `b-warn` / `b-ok` / `b-line`），直接拼进模板的 `:class`
 */
export function riskBadge(r: Risk | null): string {
  switch (r?.level) {
    case 'high':
      return 'b-garnet'
    case 'medium':
      return 'b-warn'
    case 'low':
      return 'b-ok'
    default:
      return 'b-line'
  }
}
