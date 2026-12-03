/**
 * WMO 天气代码 → 我们的天气种类。**唯一出处**。
 * 上游的 28 个取值归并成 **11 种** —— 对农户来说"小雨/中雨/大雨"的区分没意义，
 * 他要知道的是"今天下不下、要不要防"。
 *
 * ⚠️ 不直接映射到图标名：图标是 UI 的事，domain 不该知道有哪些图标。
 *    这里只给语义，由 components 层挑图标。
 * ⚠️ 未知代码给 `'unknown'` 不猜 —— 显示"不知道"比显示一个错的晴天图标强。
 */

// 消费方：pages/v2-home（今日天气一行）、pages/v2-weather（整页天气卡）
// 上游数据：services/weather.ts 拉回的 Open-Meteo 响应
export type WeatherKind =
  | 'clear' // 0
  | 'partly' // 1, 2
  | 'overcast' // 3
  | 'fog' // 45, 48
  | 'drizzle' // 51, 53, 55
  | 'freezing' // 56, 57, 66, 67
  | 'rain' // 61, 63, 65
  | 'showers' // 80, 81, 82
  | 'snow' // 71, 73, 75, 77, 85, 86
  | 'storm' // 95, 96, 99
  | 'unknown'

const TABLE: Record<number, WeatherKind> = {
  0: 'clear',
  1: 'partly',
  2: 'partly',
  3: 'overcast',
  45: 'fog',
  48: 'fog',
  51: 'drizzle',
  53: 'drizzle',
  55: 'drizzle',
  56: 'freezing',
  57: 'freezing',
  61: 'rain',
  63: 'rain',
  65: 'rain',
  66: 'freezing',
  67: 'freezing',
  71: 'snow',
  73: 'snow',
  75: 'snow',
  77: 'snow',
  80: 'showers',
  81: 'showers',
  82: 'showers',
  85: 'snow',
  86: 'snow',
  95: 'storm',
  96: 'storm',
  99: 'storm',
}

/**
 * WMO 代码 → 天气种类。`null`（没拿到代码）和无法识别的代码都给 `'unknown'`。
 *
 * ⚠️ 这两种情况**在界面上是同一种表现**（"不知道"），但它们的原因不同：
 * 前者是"上游没给"，后者是"上游给了我们没跟上"。要区分得看 `weatherCode` 本身。
 *
 * @param code 上游 WMO 代码，取自 services/weather.ts 拿回的 weather.weatherCode
 * @returns 11 种语义之一；页面再配 WEATHER_KIND_NAME 出中文、按图标表挑图标
 */
export function weatherKind(code: number | null | undefined): WeatherKind {
  if (code === null || code === undefined) return 'unknown'
  return TABLE[code] ?? 'unknown'
}

/** 中文名。**只此一份** —— 天气图标下面那行字用它 */
export const WEATHER_KIND_NAME: Record<WeatherKind, string> = {
  clear: '晴',
  partly: '晴间多云',
  overcast: '阴',
  fog: '雾',
  drizzle: '毛毛雨',
  freezing: '冻雨',
  rain: '雨',
  showers: '阵雨',
  snow: '雪',
  storm: '雷阵雨',
  unknown: '不知道',
}

/**
 * 风速 km/h → 蒲福风级（级）。
 *
 * ⚠️ **这是单位换算，不是编数据** —— 表是蒲福风级的标准分级
 * （中国天气播报用的"几级风"就是它）。上游 Open-Meteo 给的是 km/h，
 * 农户看"2 级"比看"8.6 km/h"直观得多。
 *
 * 边界取**下闭上开**，跟通行分级一致（6 km/h 算 2 级，不是 1 级）。
 *
 * @param kmh 风速（公里每小时），取自 services/weather.ts 里的 windKmh
 * @returns 蒲福风级 0~12；拿不到、非有限数或负数返回 null，页面显示「没拿到」
 */
export function beaufortFromKmh(kmh: number | null | undefined): number | null {
  if (kmh === null || kmh === undefined || !Number.isFinite(kmh)) return null
  if (kmh < 0) return null
  const UPPER = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118]
  for (let i = 0; i < UPPER.length; i++) if (kmh < UPPER[i]) return i
  return 12
}

/**
 * 本地时间的 ISO 串（`2026-10-15T02:00`），**不带时区**。
 *
 * ⚠️ 跟上游给的时间格式对齐 —— Open-Meteo 在 `timezone=auto` 下
 *    返回的就是这种"本地墙上时间"，两头一致才能直接比字符串。
 *
 * @param d 要格式化的时刻，默认当前；页面只为算「现在是不是夜里」时直接不传
 * @returns 形如 2026-10-15T02:00 的本地墙上时间串，可跟日出日落串直接比大小
 */
export function localIso(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * 这个时刻算不算夜里。插画分日夜版，不判的话**凌晨 2 点会画大太阳**。
 *
 * ⚠️ 判据必须用上游的日出日落，不能拿固定钟点顶替：本地日出 6 月约 5:30、
 *    12 月约 7:40，写死"6:00–19:00"换季必然画错。
 * ⚠️ 拿不到就返回 `false`（按白天画），不自己编一个时刻。
 * ⚠️ 两个串格式相同且都是本地墙上时间，**直接比字符串就对**，解析成 Date 反而踩时区。
 *
 * @param timeIso 如 `2026-10-15T02:00`
 * @param days    逐日预报；按**日期前缀**匹配同一天
 * @returns true 表示这个时刻算夜里；拿不到日出日落一律 false（按白天画）
 */
export function isNightAt(
  timeIso: string,
  days: readonly { sunrise: string | null; sunset: string | null }[]
): boolean {
  const dayKey = timeIso.slice(0, 10)
  const day = days.find((d) => d.sunrise?.slice(0, 10) === dayKey)
  const rise = day?.sunrise
  const set = day?.sunset
  if (!rise || !set) return false
  // 日出前、日落后都算夜里。边界取"日出那一刻算白天、日落那一刻算夜里"
  return timeIso < rise || timeIso >= set
}

/**
 * 降水量显示成"X.X 毫米"。**唯一出处**。
 *
 * ⚠️ 必须四舍五入：逐小时降水量是浮点，24 个加起来会带出尾数 ——
 *    实测首页显示过「未来 24 小时降水 4.399999999999995 毫米」，
 *    看着就像程序坏了，农户会不信这个数。
 * ⚠️ 上游精度就是 0.1mm，留 1 位既够用也不丢信息。
 */
export function round1(v: number): number {
  return Math.round(v * 10) / 10
}

/**
 * @param v 降水量（毫米），取自 services/weather.ts 里的 rain24hMm 一类字段
 * @returns 「X.Xmm」；没拿到就返回「没拿到」，不写 0 冒充没下雨
 */
export function mm1(v: number | null | undefined): string {
  if (v === null || v === undefined) return '没拿到'
  return `${round1(v)}mm`
}
