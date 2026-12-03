/**
 * 静态资源（`static/`）的运行时地址。
 *
 * ⚠️ **两个端要的路径形状不一样，不能用同一份**：
 *   · App：页面是 `file:///.../www/__uniappview.html`，`/static/...` 会指到**文件系统根**
 *          → 图标全丢（实测）。所以必须**相对**（`static/x`）。
 *   · H5：文档基址**取决于当前 pathname**。页面跑在 `/admin/`、`/pages/index/` 时，
 *          相对路径会解析成 `/admin/static/x` —— Vite 的 SPA 回退把 `index.html`
 *          当成 200 返回，`mask-image` 拿到 HTML 后**静默失效**（不报 404）。
 * ⚠️ **不能用条件编译判断**（`#ifdef H5`）：本项目实测 App 包里两个分支都会留下
 *    （见 `services/backend/client.ts:92`）。改用运行时字段 `uniPlatform`。
 * ⚠️ 新增拼路径的地方一律走这里，不要在 .vue / .ts 里手写 `static/...`。
 */

/** 是不是 H5。**首次调用算一次就缓存** —— tabMask 每次渲染都要问，别反复调系统信息 */
let h5Cache: boolean | null = null

function isH5(): boolean {
  if (h5Cache !== null) return h5Cache
  try {
    const info = uni.getSystemInfoSync() as { uniPlatform?: string }
    if (info.uniPlatform === 'h5') return (h5Cache = true)
    if (info.uniPlatform === 'app') return (h5Cache = false)
  } catch {
    // 拿不到平台信息（单测 / 异常环境）走下面的兜底
  }
  // 兜底：file:// 一定是 App；其余按 H5 处理。
  // 宁可猜 H5 —— 猜错只是路径多一层，猜成 App 在子路径下是**图标全丢**。
  h5Cache = !(typeof location !== 'undefined' && location.protocol === 'file:')
  return h5Cache
}

/**
 * 把静态资源路径转成运行时可用地址。
 *
 * @param path 以 `/static/...` 开头的资源路径。来自 components/icons.ts 的图标
 *   mask 表与 components/tabMask.ts 的 tab 图标表，都在运行时由 JS 拼
 * @returns H5：`/static/...`（锚到站点根，与当前 pathname 无关）；
 *   App：`static/...`（相对，走 webview 本地资源）
 */
export function staticUrl(path: string): string {
  const p = path.replace(/^\/+/, '')
  // H5 的 base 就是 `/`（vite.config.ts 没改过 base）。将来要部署到子路径，改这一行
  return isH5() ? `/${p}` : p
}
