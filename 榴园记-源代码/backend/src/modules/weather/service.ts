/**
 * 【演示功能② · 天气与裂果预警】 天气代理：上游 Open-Meteo → 前端的形状。
 *
 * ⚠️ 铁律：**上游缺哪个字段就给 null，绝不填 0** ——
 *    "没拿到"和"是 0 毫米"是两件事，填 0 会让裂果预警把旱天算成雨天。
 * ⚠️ 这里**不判"会不会下雨"**：那个阈值是前端的领域规则
 *    （「后端不许自己再写一个 1」），所以后端只给 `rainNext48hMm` 这个事实。
 */

/** 上游地址。**可以用环境变量覆盖**：一是拿来测"上游挂了"这条路径，
 *  二是将来换国内源（和风/彩云）时不用改代码。 */
export const OPEN_METEO_URL =
  process.env.WEATHER_UPSTREAM ?? 'https://api.open-meteo.com/v1/forecast'

/** 逐小时预报的一项（上游缺值就是 null） */
export interface WeatherHour {
  time: string
  tempC: number | null
  code: number | null
}

/** 逐日预报的一项：最高/最低温、天气码、紫外线、日出日落 */
export interface WeatherDay {
  date: string
  maxC: number | null
  minC: number | null
  code: number | null
  uvMax: number | null
  /**
   * 日出 / 日落（上游给的本地时间）。插画分日夜版，判断只能用这两个。
   * ⚠️ 不能拿固定钟点（6:00–19:00）顶替：本地日出 6 月约 5:30、12 月约 7:40，
   *    差两个多小时，换季时会把"天没亮"画成大太阳。
   * ⚠️ 上游没给就给 `null`，不许编一个时刻。
   */
  sunrise: string | null
  sunset: string | null
}

/** 天气接口给前端的形状；「会不会下雨」的阈值在前端，后端只给毫米数 */
export interface WeatherPayload {
  rain24hMm: number | null
  tempMaxC: number | null
  tempNowC: number | null
  windKmh: number | null
  /**
   * 未来 48 小时降水总量（mm）。
   * ⚠️ **给的是毫米，不是布尔** —— "会不会下雨"由前端按自己的阈值判（见文件头）。
   * ⚠️ 不够 48 小时数据就是 null，**不拿"从现在到末尾"冒充 48 小时**。
   */
  rainNext48hMm: number | null
  weatherCode: number | null
  hourly: WeatherHour[]
  daily: WeatherDay[]
}

/** 按上游时区算出「当前整点」的字符串，用来在 hourly.time 里定位 */
function localHourKey(nowMs: number, offsetSec: number): string {
  const d = new Date(nowMs + offsetSec * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:00`
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function arrOf(v: unknown, kind: 'number' | 'string'): unknown[] | null {
  if (!Array.isArray(v)) return null
  if (kind === 'number' && !v.every((x) => typeof x === 'number')) return null
  if (kind === 'string' && !v.every((x) => typeof x === 'string')) return null
  return v
}

/**
 * 纯映射，不发请求 —— 所以能单测。
 * 形状不对就返回 null（调用方报 upstream_error），**不许拼一个半真半假的出来**。
 */
/**
 * 上游实时响应 → 前端 `WeatherPayload`。
 *
 * @param raw `fetchFromOpenMeteo` 拿回来的 JSON（未校验形状）
 * @param nowMs 当前毫秒时间戳，路由传 `Date.now()`；用来在 `hourly.time` 里定位"现在"
 * @returns 映射结果；关键结构缺失（无 `utc_offset_seconds`）时返回 `null`，
 *   路由据此回 `reason:'bad_response'`。缺的单个数值一律给 `null`，不填 0
 */
export function mapOpenMeteo(raw: unknown, nowMs: number): WeatherPayload | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  const offset = numOrNull(r.utc_offset_seconds)
  if (offset === null) return null

  const cur = (r.current ?? {}) as Record<string, unknown>
  const hourly = (r.hourly ?? {}) as Record<string, unknown>
  const times = arrOf(hourly.time, 'string')
  const precip = arrOf(hourly.precipitation, 'number')

  let rain24hMm: number | null = null
  let next48: number | null = null
  let hourlyOut: WeatherHour[] = []
  if (times && precip && times.length === precip.length) {
    const ts = times as string[]
    const ps = precip as number[]
    const idx = ts.indexOf(localHourKey(nowMs, offset))
    if (idx >= 0) {
      // ⚠️ **必须四舍五入，不能直接返回浮点累加的结果**。
      //    逐小时降水量是浮点，24 个加起来会带出尾数 ——
      //    实测界面上显示过「未来 24 小时降水 4.399999999999995 毫米」。
      //    上游本身的精度就是 0.1mm，留 1 位小数既够用又不丢信息。
      const sum1 = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 10) / 10
      if (idx + 24 <= ps.length) rain24hMm = sum1(ps.slice(idx, idx + 24))
      // 48 小时不够就从现在到末尾求和 —— 那样不是"未来 48 小时"，所以宁可给 null
      if (idx + 48 <= ps.length) next48 = sum1(ps.slice(idx, idx + 48))

      const hTemp = arrOf(hourly.temperature_2m, 'number') as number[] | null
      const hCode = arrOf(hourly.weather_code, 'number') as number[] | null
      // ⚠️ 未来 24 条。逐小时预报要的是"接下来"，不是"今天 0 点起"
      for (let k = idx; k < Math.min(idx + 24, ts.length); k += 1) {
        hourlyOut.push({
          time: ts[k]!,
          tempC: hTemp && hTemp.length === ts.length ? numOrNull(hTemp[k]) : null,
          code: hCode && hCode.length === ts.length ? numOrNull(hCode[k]) : null,
        })
      }
    }
  }

  let dailyOut: WeatherDay[] = []
  const daily = (r.daily ?? {}) as Record<string, unknown>
  const dt = arrOf(daily.time, 'string') as string[] | null
  if (dt) {
    const dmax = arrOf(daily.temperature_2m_max, 'number') as number[] | null
    const dmin = arrOf(daily.temperature_2m_min, 'number') as number[] | null
    const dcode = arrOf(daily.weather_code, 'number') as number[] | null
    // ⚠️ 紫外线在新旧响应里可能整个字段都不在 —— 那就每项给 null（"没拿到"），
    //    **不编 0**（0 = 真的没有紫外线，是另一个意思）
    const duv = arrOf(daily.uv_index_max, 'number') as number[] | null
    // ⚠️ 日出日落是**字符串**（`2026-10-15T06:42`），跟上面几个数值列的取法不同
    const dsr = arrOf(daily.sunrise, 'string') as string[] | null
    const dss = arrOf(daily.sunset, 'string') as string[] | null
    for (let k = 0; k < Math.min(7, dt.length); k += 1) {
      const at = (a: number[] | null) => (a && a.length === dt.length ? numOrNull(a[k]) : null)
      const st = (a: string[] | null) => (a && a.length === dt.length ? (a[k] ?? null) : null)
      dailyOut.push({
        date: dt[k]!,
        maxC: at(dmax),
        minC: at(dmin),
        code: at(dcode),
        uvMax: at(duv),
        sunrise: st(dsr),
        sunset: st(dss),
      })
    }
  }

  // ⚠️ 逐小时和逐日都是**空数组**表达"上游没给"，不用 null ——
  //    数组本来就有"空"这个状态（跟前端 `Weather` 的约定一致）
  return {
    rain24hMm,
    tempMaxC: numOrNull(cur.temperature_2m),
    tempNowC: numOrNull(cur.temperature_2m),
    windKmh: numOrNull(cur.wind_speed_10m),
    rainNext48hMm: next48,
    weatherCode: numOrNull(cur.weather_code),
    hourly: hourlyOut,
    daily: dailyOut,
  }
}

/**
 * 历史上某一天的天气（Open-Meteo 档案接口）。
 *
 * 用途：天气页的「回看」——农户真的会问"上周下没下雨"，
 * 而且规则引擎可以对**历史那天**重算一遍风险（复盘"那天该不该防"）。
 *
 * ⚠️ `tempNowC` 给 **null**：历史没有"当前温度"这回事，不拿日最高顶替。
 * ⚠️ 要**多取两天**：霜冻判断用"未来两天最低温"，历史那天也要能看到后两天的值。
 */
export const OPEN_METEO_ARCHIVE_URL =
  process.env.WEATHER_ARCHIVE_UPSTREAM ?? 'https://archive-api.open-meteo.com/v1/archive'

/**
 * 取历史某天（及后两天）的天气原始响应。
 *
 * @param lat 纬度，路由 `parseCoord(-90,90)` 校验过的数字
 * @param lon 经度，同上（-180..180）
 * @param date `YYYY-MM-DD`，路由已挡掉未来日期
 * @param timeoutMs 请求超时，默认 8s；到点用 AbortController 掐掉
 * @returns `{ok:true,raw}` 或 `{ok:false,detail}`（detail 是 HTTP 状态或异常文本，会回给前端）
 */
export async function fetchArchiveDay(
  lat: number,
  lon: number,
  date: string,
  timeoutMs = 8000
): Promise<UpstreamResult> {
  const end = addDays(date, 2)
  const url =
    `${OPEN_METEO_ARCHIVE_URL}?latitude=${lat}&longitude=${lon}` +
    `&start_date=${date}&end_date=${end}` +
    '&hourly=temperature_2m,weather_code,precipitation,wind_speed_10m' +
    '&daily=temperature_2m_max,temperature_2m_min,weather_code,uv_index_max,precipitation_sum,sunrise,sunset' +
    '&timezone=auto'
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ac.signal })
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` }
    return { ok: true, raw: await res.json() }
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) }
  } finally {
    clearTimeout(timer)
  }
}

/** `YYYY-MM-DD` 加 n 天。存档接口的日期范围用它算 */
function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}


/**
 * 档案接口的响应 → 与实时天气**同一种形状**。
 *
 * ⚠️ 存档没有 `current` 段，所以"当前温度/当前风速"必须另行取：
 *    · `tempNowC` 给 **null**（历史那天没有"现在"这个概念，别拿日最高顶替）
 *    · `windKmh` 取**当天逐小时最大值**（历史回看关心的是"那天风大不大"）
 * ⚠️ `rain24hMm` 是**当天 0~23 点**的累计，不是"从现在起 24 小时" —— 历史只能这么算。
 */
/**
 * 档案接口响应 → 与实时天气同一种形状（前端复用同一个 `Weather` 渲染）。
 *
 * @param raw `fetchArchiveDay` 的原始 JSON
 * @param date 要回看的那天（`YYYY-MM-DD`），用来在逐小时/逐日数组里挑出这一天
 * @returns `WeatherPayload`；连 `hourly.time` 都没有、或那天不在数组里就返回 `null`
 *   （路由回 `bad_response`）。`tempNowC` 恒为 null —— 历史没有"当前温度"
 */
export function mapArchiveDay(raw: unknown, date: string): WeatherPayload | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  const hourly = (r.hourly ?? {}) as Record<string, unknown>
  const times = arrOf(hourly.time, 'string') as string[] | null
  if (!times) return null

  const sum1 = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 10) / 10
  const hTemp = arrOf(hourly.temperature_2m, 'number') as number[] | null
  const hCode = arrOf(hourly.weather_code, 'number') as number[] | null
  const hPrec = arrOf(hourly.precipitation, 'number') as number[] | null
  const hWind = arrOf(hourly.wind_speed_10m, 'number') as number[] | null

  const dayIdx = times.map((t, i) => (t.startsWith(date) ? i : -1)).filter((i) => i >= 0)
  if (dayIdx.length === 0) return null

  const hourlyOut: WeatherHour[] = dayIdx.map((i) => ({
    time: times[i]!,
    tempC: hTemp && hTemp.length === times.length ? numOrNull(hTemp[i]) : null,
    code: hCode && hCode.length === times.length ? numOrNull(hCode[i]) : null,
  }))

  const rain24hMm = hPrec && hPrec.length === times.length
    ? sum1(dayIdx.map((i) => hPrec[i] ?? 0))
    : null
  // 历史那天的"未来 48 小时"= 当天 + 次日的降水
  const twoDays = times.map((t, i) => (t >= date && t < addDays(date, 2) ? i : -1)).filter((i) => i >= 0)
  const rainNext48hMm = hPrec && hPrec.length === times.length && twoDays.length > 0
    ? sum1(twoDays.map((i) => hPrec[i] ?? 0))
    : null
  const windKmh = hWind && hWind.length === times.length
    ? Math.round(Math.max(...dayIdx.map((i) => hWind[i] ?? 0)) * 10) / 10
    : null

  const daily = (r.daily ?? {}) as Record<string, unknown>
  const dt = arrOf(daily.time, 'string') as string[] | null
  let dailyOut: WeatherDay[] = []
  let tempMaxC: number | null = null
  let weatherCode: number | null = null
  if (dt) {
    const dmax = arrOf(daily.temperature_2m_max, 'number') as number[] | null
    const dmin = arrOf(daily.temperature_2m_min, 'number') as number[] | null
    const dcode = arrOf(daily.weather_code, 'number') as number[] | null
    const duv = arrOf(daily.uv_index_max, 'number') as number[] | null
    const dsr = arrOf(daily.sunrise, 'string') as string[] | null
    const dss = arrOf(daily.sunset, 'string') as string[] | null
    for (let k = 0; k < Math.min(3, dt.length); k += 1) {
      const at = (a: number[] | null) => (a && a.length === dt.length ? numOrNull(a[k]) : null)
      const st = (a: string[] | null) => (a && a.length === dt.length ? (a[k] ?? null) : null)
      dailyOut.push({
        date: dt[k]!,
        maxC: at(dmax),
        minC: at(dmin),
        code: at(dcode),
        uvMax: at(duv),
        sunrise: st(dsr),
        sunset: st(dss),
      })
    }
    const k0 = dt.indexOf(date)
    if (k0 >= 0) {
      tempMaxC = dmax && dmax.length === dt.length ? numOrNull(dmax[k0]) : null
      weatherCode = dcode && dcode.length === dt.length ? numOrNull(dcode[k0]) : null
    }
  }

  return {
    rain24hMm,
    tempMaxC,
    tempNowC: null,
    windKmh,
    rainNext48hMm,
    weatherCode,
    hourly: hourlyOut,
    daily: dailyOut,
  }
}

/** 上游调用的结果：成功带原始 JSON，失败带一句可读的原因（不抛异常） */
export type UpstreamResult =
  | { ok: true; raw: unknown }
  | { ok: false; detail: string }

/**
 * 取实时 + 未来 7 天预报的原始响应。
 *
 * @param lat 纬度，路由 `parseCoord(-90,90)` 校验过的数字
 * @param lon 经度，同上
 * @param timeoutMs 超时毫秒数，默认 8000
 * @returns `{ok:true,raw}` 或 `{ok:false,detail}`；失败**不抛**，让路由回 200 + reason
 */
export async function fetchFromOpenMeteo(
  lat: number,
  lon: number,
  timeoutMs = 8000
): Promise<UpstreamResult> {
  const url =
    `${OPEN_METEO_URL}?latitude=${lat}&longitude=${lon}` +
    // ⚠️ `current=weather_code` 不能省 —— 没有它前端只能从降雨推图标，
    //    "阴天"和"晴天"会画得一模一样（老原型踩过）
    '&current=weather_code,temperature_2m,wind_speed_10m' +
    '&hourly=temperature_2m,weather_code,precipitation' +
    // ⚠️ `sunrise,sunset` 是 2026-10-15 加的 —— 天气插画分日夜两版，靠它俩判
    '&daily=temperature_2m_max,temperature_2m_min,weather_code,uv_index_max,precipitation_sum,sunrise,sunset' +
    '&timezone=auto&forecast_days=7'
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ac.signal })
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` }
    return { ok: true, raw: await res.json() }
  } catch (e) {
    // ⚠️ 失败要留痕：把原因带回去，不吞
    return { ok: false, detail: e instanceof Error ? e.message : String(e) }
  } finally {
    clearTimeout(timer)
  }
}
