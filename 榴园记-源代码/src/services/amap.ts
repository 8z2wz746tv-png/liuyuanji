/**
 * 高德 JS API 的唯一入口。
 *
 * ⚠️ 不用 uni 的 `<map>`：它的点击回调 `trigger("tap", {}, {})` **第二个参数是空的**，
 *    所以 `e.detail.latitude` 永远是 `undefined` —— 而"有没有坐标"判的是
 *    `!== null`，`undefined !== null` 为真，于是**点一下地图反而把坐标写坏**。
 *    所以这里自己建地图、自己拿点击坐标。
 * ⚠️ `securityJsCode` 不能省：没有它插件能加载但一调就报 `INVALID_USER_SCODE`，
 *    而且必须在 **SDK 加载之前**挂到 `window._AMapSecurityConfig`。
 * ⚠️ 密钥只从 `.env` 读，不写进仓库。
 */
import { AMAP_KEY, AMAP_SECURITY, HAS_AMAP } from './config'

/** 只用得到的部分，够用就行 —— 引整套 @types 会把包撑大 */
interface LngLat {
  getLat(): number
  getLng(): number
}
interface AmapMap {
  on(event: string, cb: (e: { lnglat: LngLat }) => void): void
  setCenter(v: [number, number]): void
  setZoom(z: number): void
  add(overlay: unknown): void
  remove(overlay: unknown): void
  destroy(): void
  getCenter(): LngLat
}
interface AmapMarker {
  setPosition(v: [number, number]): void
  setMap(m: AmapMap | null): void
}
interface AmapGeocoder {
  getAddress(
    v: [number, number],
    cb: (status: string, result: { regeocode?: { formattedAddress?: string } }) => void
  ): void
}
interface AmapPoi {
  name?: string
  address?: string
  location?: { getLat(): number; getLng(): number }
}
interface AmapPlaceSearch {
  search(
    kw: string,
    cb: (status: string, result: { poiList?: { pois?: AmapPoi[] } }) => void
  ): void
}
interface AmapNs {
  Map: new (el: HTMLElement, opts: Record<string, unknown>) => AmapMap
  Marker: new (opts: Record<string, unknown>) => AmapMarker
  Geocoder: new (opts?: Record<string, unknown>) => AmapGeocoder
  PlaceSearch: new (opts?: Record<string, unknown>) => AmapPlaceSearch
  plugin(list: string[], cb: () => void): void
}

declare global {
  interface Window {
    AMap?: AmapNs
    _AMapSecurityConfig?: { securityJsCode: string; serviceHost?: string }
  }
}

/** 有没有配 key —— 界面据此决定画地图还是提示未配置 */
// 消费方：pages/init/create 与 pages/v2-garden 的地图区，决定画地图还是提示"还没配 key"
export const CAN_MAP = HAS_AMAP

let loading: Promise<AmapNs> | null = null

/**
 * 加载高德 SDK。**同一个页面只加载一次**（`loading` 是单例）。
 * ⚠️ 失败要**如实抛**，让调用方显示"地图没加载出来"——
 *    不许静默返回一个空壳，那样界面会画一张白图。
 */
/**
 * @returns 高德 SDK 的命名空间（单例，同一个页面只加载一次）；
 *   没配 key 或脚本加载失败时 reject，调用方要显示"地图没加载出来"
 */
export function loadAmap(): Promise<AmapNs> {
  if (!CAN_MAP) return Promise.reject(new Error('没配高德 key'))
  if (window.AMap) return Promise.resolve(window.AMap)
  if (loading) return loading

  loading = new Promise<AmapNs>((resolve, reject) => {
    // ⚠️ 必须在 script 之前设 —— 加载完再设不生效（实测被 uni 覆盖过）
    window._AMapSecurityConfig = { securityJsCode: AMAP_SECURITY, serviceHost: '' }
    const s = document.createElement('script')
    s.src =
      `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(AMAP_KEY)}` +
      `&plugin=AMap.Geocoder,AMap.PlaceSearch`
    s.async = true
    s.onload = () => {
      const ns = window.AMap
      if (ns) resolve(ns)
      else reject(new Error('高德 SDK 加载了但没挂上 window.AMap'))
    }
    s.onerror = () => reject(new Error('高德 SDK 没加载出来（检查网络）'))
    document.head.appendChild(s)
  })
  return loading
}

/** 插件按需加载。⚠️ 用 `AMap.plugin` 而不是再插一次 script —— 重复插会互相打架 */
function withPlugin(ns: AmapNs, names: string[]): Promise<void> {
  return new Promise((resolve) => ns.plugin(names, () => resolve()))
}

/**
 * 坐标 → 地名。
 * ⚠️ 拿不到就返回 `null`（**不编一个假地址**）——
 *    界面据此显示"没查到地名"，而不是显示一个看起来像真的地名。
 */
/**
 * @param lat 纬度，来自地图点击或 uni.getLocation
 * @param lon 经度，同上
 * @returns 格式化地址；拿不到就 null（不编一个假地名，超时 8 秒兜底）
 */
export async function reverseGeocode(lat: number, lon: number): Promise<string | null> {
  try {
    const ns = await loadAmap()
    await withPlugin(ns, ['AMap.Geocoder'])
    const g = new ns.Geocoder()
    return await new Promise<string | null>((resolve) => {
      g.getAddress([lon, lat], (status, result) => {
        const addr = result?.regeocode?.formattedAddress
        resolve(status === 'complete' && typeof addr === 'string' && addr ? addr : null)
      })
      // ⚠️ 超时兜底：高德偶尔不回调和也不报错，不兜的话界面会一直转圈
      setTimeout(() => resolve(null), 8000)
    })
  } catch (e) {
    console.warn('[amap] 查地名没成功:', e instanceof Error ? e.message : e)
    return null
  }
}

export interface PlaceHit {
  name: string
  address: string
  lat: number
  lon: number
}

/**
 * 地名 → 候选坐标。
 * ⚠️ 返回**空数组**表示"没搜到或搜不了"，**不抛** ——
 *    搜地址失败不该让整个建园流程挂掉，界面提示一下就行。
 * ⚠️ 精度只到村/路，**到不了地块**，所以选完还要能在地图上微调。
 */
/**
 * @param keyword 用户在搜索框里打的地名，来自建园引导
 * @param city 限定城市名，可选
 * @returns 候选点（最多 8 条）；搜不到或搜不了返回空数组，不抛
 */
export async function searchPlaces(keyword: string, city?: string): Promise<PlaceHit[]> {
  const kw = keyword.trim()
  if (!kw) return []
  try {
    const ns = await loadAmap()
    await withPlugin(ns, ['AMap.PlaceSearch'])
    const ps = new ns.PlaceSearch({ ...(city ? { city } : {}), pageSize: 8 })
    return await new Promise<PlaceHit[]>((resolve) => {
      ps.search(kw, (status, result) => {
        if (status !== 'complete') return resolve([])
        const pois = result?.poiList?.pois ?? []
        resolve(
          pois
            .filter((p) => p.location && p.name)
            .map((p) => ({
              name: p.name as string,
              address: p.address ?? '',
              lat: p.location!.getLat(),
              lon: p.location!.getLng(),
            }))
        )
      })
      setTimeout(() => resolve([]), 8000)
    })
  } catch (e) {
    // ⚠️ 失败要留痕（项目规矩：结论路径的 except 必须留痕）——
    //    不然"搜不到"和"功能坏了"在界面上长得一模一样，排查要绕远路
    console.warn('[amap] 搜地址没成功:', e instanceof Error ? e.message : e)
    return []
  }
}

export type { AmapMap, AmapMarker, AmapNs }
