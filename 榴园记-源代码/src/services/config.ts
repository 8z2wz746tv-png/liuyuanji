/**
 * ⚠️ 原来这里有个 `API_BASE = 'http://127.0.0.1:8787'` —— **已删**。
 *    那是老的 `server/` 原型的地址，写死成 127.0.0.1（手机上那是手机自己）。
 *    天气和知识库先后都改成了 `services/backend/config.ts` 里那套**运行时推导**，
 *    所以这个常量没有调用方了。**后端地址只此一处**，就是那边。
 *
 * 保留这个文件是因为 `DEFAULT_COORDS` / 高德 key 还在这儿。
 */

/**
 * 试点园区的坐标：本地（不写具体地名，避免暴露参赛队伍所在地区）。
 * 以后从园子配置里取（每块地一个坐标），现在先放这一处。
 */
// 消费方：services/weather.ts 的取天气函数拿它当默认坐标（页面没传坐标时用）
export const DEFAULT_COORDS = { lat: 34.37, lon: 109.21 }

/**
 * 高德地图 key。
 *
 * ⚠️ **从环境变量读，不写进代码**（`VITE_AMAP_KEY`，见 `.env.example`；
 *    `.env` 已在 `.gitignore` 里）。密钥进仓库等于公开 —— 会被刷爆配额。
 *
 * ⚠️ `''` = **没配**。这时候**不静默降级**：地图区明写"还没配 key"，
 *    定位仍然能用（`uni.getLocation` 不需要 key），只是不出图。
 */
// 消费方：services/amap.ts 拼 JS API 地址（AMAP_KEY）与安全密钥（AMAP_SECURITY），
// HAS_AMAP 决定地图区画图还是提示未配置
export const AMAP_KEY: string = (import.meta.env?.VITE_AMAP_KEY as string | undefined) ?? ''

/** 高德 JS API 2.0 的安全密钥。同样从环境变量读 */
export const AMAP_SECURITY: string = (import.meta.env?.VITE_AMAP_SECURITY as string | undefined) ?? ''

/** 有没有配地图 key。界面据此决定是画地图还是提示未配置 */
export const HAS_AMAP: boolean = AMAP_KEY.length > 0
