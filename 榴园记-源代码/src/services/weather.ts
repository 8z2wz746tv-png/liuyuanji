import type { Weather } from '@/domain/rules'
import type { ApiResponse } from '@/domain/api'
import { DEFAULT_COORDS } from './config'
import { API_PREFIX } from './backend/config'
import { apiBase } from './backend/endpoint'
import { rainNext48hFromMm } from '@/domain/rules'

/**
 * 天气源。走我们自己的后端代理（`server/main.ts` → Open-Meteo）。
 *
 * 铁律：**拿不到就是拿不到**，返回 `weather: null` + 原因，不许编一个晴天出来。
 * 上层据此显示"天气未知"，**不许当成没雨**（docs/前端设计.md §3.3 第 3 条）。
 */

export type WeatherUnavailableReason =
  /** 后端还没接（理论上不该再出现） */
  | 'not_implemented'
  /** 手机没网 */
  | 'offline'
  /** 有网，但连不上我们自己的后端 */
  | 'service_unreachable'
  /** 后端连不上上游天气 */
  | 'upstream_error'
  /** 后端返回的东西读不懂 */
  | 'bad_response'

export interface WeatherResult {
  weather: Weather | null
  /** weather 为 null 时必填，说明为什么没拿到 */
  reason: WeatherUnavailableReason | null
}

/**
 * @param reason 拿不到天气的原因，来自 WeatherResult.reason
 * @returns 一句给农户看的话；页面在"天气未知"卡片上直接显示
 */
export function weatherReasonText(reason: WeatherUnavailableReason | null): string {
  switch (reason) {
    case 'offline':
      return '没网，拿不到未来天气'
    case 'service_unreachable':
      return '连不上服务器，拿不到天气'
    case 'upstream_error':
      return '天气服务没响应'
    case 'not_implemented':
      return '天气还没接上'
    case 'bad_response':
      return '天气数据读不懂'
    default:
      return '天气未知'
  }
}

function networkType(): Promise<string> {
  return new Promise((resolve) => {
    uni.getNetworkType({
      success: (r) => resolve(r.networkType),
      // 探测失败不编：给 'unknown'，调用方按"连不上"处理（"没探成"≠"没网"）
      fail: () => resolve('unknown'),
    })
  })
}

/**
 * 取当前天气（走自己的后端代理，后端再去问 Open-Meteo）。
 *
 * @param lat 纬度，默认试点园区坐标；页面要按园子定位时显式传
 * @param lon 经度，同上
 * @returns { weather, reason }：拿不到时 weather 为 null 且 reason 说明原因
 *   （store/index.ts 的 refreshWeather 把它写进 store.realWeather）
 */
export async function fetchWeather(
  lat: number = DEFAULT_COORDS.lat,
  lon: number = DEFAULT_COORDS.lon
): Promise<WeatherResult> {
  let res: UniApp.RequestSuccessCallbackResult
  try {
    res = await new Promise<UniApp.RequestSuccessCallbackResult>((resolve, reject) => {
      uni.request({
        /**
         * ⚠️ **改打新后端**。
         *
         *    原来写的是 `API_BASE` = `http://127.0.0.1:8787` —— 那是**老原型服务**，
         *    而新后端**根本没接天气**，8787 上现在什么都没有。
         *    ⚠️ 写死 `127.0.0.1` 更要命：手机上那是**手机自己**，现场演示必挂。
         *    现在跟其它接口一样**运行时推导**（`backend/config.ts`）。
         *
         * ⚠️ 天气接口**无鉴权**（公开数据），不用带 token。
         */
        // ⚠️ 用 `apiBase()` 而不是构建期常量：地址可能在运行时被换成局域网 IP
        url: `${apiBase()}${API_PREFIX}/weather?lat=${lat}&lon=${lon}`,
        method: 'GET',
        timeout: 10000,
        success: resolve,
        fail: reject,
      })
    })
  } catch {
    // 请求失败要分清是"没网"还是"服务没起"，别混成一个原因
    const nt = await networkType()
    return { weather: null, reason: nt === 'none' ? 'offline' : 'service_unreachable' }
  }

  if (res.statusCode !== 200) return { weather: null, reason: 'bad_response' }

  const body = res.data as ApiResponse<{ weather: Weather | null; reason: string | null }> | undefined
  if (!body || body.ok !== true) return { weather: null, reason: 'bad_response' }

  /**
   * ⚠️ **后端给的是毫米，布尔在这里算**。
   *    阈值 `RAIN_NEXT48H_MM` 的唯一出处是 `@shiliu/contracts` 的 `risk.ts`（前后端共用：
   *    后端预警与端上横幅必须同一套阈值，各写一份必然漂）；`@/domain/rules` 只是再导出，
   *    这里经 `rainNext48hFromMm` 用它做判断，**不自己写数**。
   *    所以后端只回事实（`rainNext48hMm`），"会不会下雨"由这里判。
   */
  const raw = body.data.weather as (Weather & { rainNext48hMm?: number | null }) | null
  if (raw === null) {
    return { weather: null, reason: (body.data.reason as WeatherUnavailableReason | null) ?? null }
  }
  return {
    weather: { ...raw, rainNext48h: rainNext48hFromMm(raw.rainNext48hMm ?? null) },
    reason: null,
  }
}

/**
 * 历史某一天的天气（天气页「回看」用）。
 *
 * ⚠️ 落库形状跟实时一致（`rain24hMm` / `tempMaxC` / `daily` …），
 *    这样规则引擎不需要为历史另写一套。
 * ⚠️ 历史没有"当前温度"：后端给 `tempNowC = null`，这里**不补 0**。
 * ⚠️ 失败同样给 `null + reason`，不编一个晴天。
 *
 * @param date YYYY-MM-DD，来自天气页的日期选择
 * @param lat 纬度，默认试点园区坐标
 * @param lon 经度，默认试点园区坐标
 * @returns { weather, reason }；历史没有"当前温度"，后端给 null，这里不补 0
 */
export async function fetchWeatherHistory(
  date: string,
  lat: number = DEFAULT_COORDS.lat,
  lon: number = DEFAULT_COORDS.lon
): Promise<WeatherResult> {
  let res: UniApp.RequestSuccessCallbackResult
  try {
    res = await new Promise<UniApp.RequestSuccessCallbackResult>((resolve, reject) => {
      uni.request({
        url: `${apiBase()}${API_PREFIX}/weather/history?lat=${lat}&lon=${lon}&date=${date}`,
        method: 'GET',
        timeout: 12000,
        success: resolve,
        fail: reject,
      })
    })
  } catch {
    const nt = await networkType()
    return { weather: null, reason: nt === 'none' ? 'offline' : 'service_unreachable' }
  }
  if (res.statusCode !== 200) return { weather: null, reason: 'bad_response' }
  const body = res.data as ApiResponse<{ weather: Weather | null; reason: string | null }> | undefined
  // ⚠️ `ApiResponse` 是 ok/err 联合，先收窄再读 `data`（直接取会报"err 上没有 data"）
  if (!body || body.ok !== true) return { weather: null, reason: 'bad_response' }
  const data = body.data
  if (data.weather === null) {
    return { weather: null, reason: (data.reason as WeatherUnavailableReason | null) ?? 'bad_response' }
  }
  const raw = data.weather as Weather & { rainNext48hMm?: number | null }
  return {
    weather: { ...raw, rainNext48h: rainNext48hFromMm(raw.rainNext48hMm ?? null) },
    reason: null,
  }
}
