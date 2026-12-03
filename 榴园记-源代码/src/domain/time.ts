/**
 * 日期文案。**只此一份** —— 片区页和单株页都要显示"这条记录是哪天干的"。
 *
 * ⚠️ 为什么不用"距今多少小时 ÷ 24"：
 *   ① **语义不对**。农户说"昨天打的药"，指的是**日期**，不是"24 小时之前"。
 *      晚上 11 点记的事，第二天早上 7 点看，按小时算是"8 小时前"，可那就是昨天。
 *   ② **会算错**。页面把 `now` 缓存在加载那一刻，而记录的时间戳是**保存那一刻**生成的，
 *      两者差不到整 24 小时 → `Math.floor` 成 0 → 明明选的"昨天"，列表显示"今天"。
 *      
 *
 * 所以按**自然日**算。
 */

const DAY = 86400000

function startOfDay(t: number): number {
  // 只保留"自然日"这一层：把时分秒毫秒抹平成当天 00:00，小时差才不会漏成天数差
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/**
 * 这条记录是哪天干的。
 *
 * 今天 / 昨天 / N 天前 —— **"昨天"单独给词**，因为农事记录里它最常见，
 * 说"1 天前"不如说"昨天"顺口。
 *
 * @param at 记录时间是哪一刻（毫秒时间戳）。来自记录条目的 `at` 字段，
 *   由 OpSheet.vue 与 pages/v2-orchard 的列表项逐条传进来
 * @param now 比较基准（毫秒），默认取当前时刻；测试与页面快照会显式传入
 * @returns 「今天 / 昨天 / 前天 / N 天前」，页面拿到直接上屏，不再二次加工
 */
export function dayText(at: number, now: number = Date.now()): string {
  const diff = Math.round((startOfDay(now) - startOfDay(at)) / DAY)
  if (diff <= 0) return '今天'
  if (diff === 1) return '昨天'
  if (diff === 2) return '前天'
  return `${diff} 天前`
}

/**
 * 拍这张照是哪天。
 *
 * 跟 `dayText` 同一套口径，但**不特殊化"昨天/前天"** ——
 * 照片时间线要的是"隔了多久"，跟农事记录的语感不一样。
 *
 * @param at 拍照时刻（毫秒时间戳），来自照片条目的 `at` 字段
 * @param now 比较基准（毫秒），默认取当前时刻
 * @returns 「今天 / N 天前」；本仓库内当前没有调用点，保留给照片时间线
 */
export function shotDayText(at: number, now: number = Date.now()): string {
  const diff = Math.round((startOfDay(now) - startOfDay(at)) / DAY)
  return diff <= 0 ? '今天' : `${diff} 天前`
}
