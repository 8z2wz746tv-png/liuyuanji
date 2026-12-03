/**
 * 图标的唯一入口：名单 + mask 拼装。图形源是设计给的 `src/static/icons/*.svg`。
 *
 * ⚠️ 走 CSS mask 的理由：`<svg>` 标签在 App 端不保证被认；
 *    `<image src=svg>` 会把颜色写死在图里，跟不上色值令牌。
 *    mask 让图形只当"形状"，颜色由 `currentColor` 决定。
 * ⚠️ 代价是**颜色会丢、只剩形状** —— 这是刻意的：全项目上百处靠 currentColor 变色。
 */

/* ⚠️ 2026-10-14 删掉了原这里的手写路径表（`P`，56 个图标、约 11KB）。
   图标源已换成 `src/static/icons/*.svg`（设计给的矢量），那张表没人再读 ——
   只挂着一条 `void P` 占位。真要找回：`git show d6f052c:src/components/icons.ts`。 */

/** 有哪些图标：**以 static/icons 目录为准**，不在这里再抄一份名单。
 *  ⚠️ 删了路径表之后，类型只能从这份名单推 —— 写错名字会在 iconMask 里抛错。 */
const HAS_SVG = new Set<string>(["alert", "arrow-right", "bag", "bell", "book", "bug", "calendar", "camera", "check", "check-circle", "chevron-down", "chevron-left", "chevron-right", "clock", "close", "cloud-off", "database", "drop", "flash", "flask", "fruit", "grass", "grid", "help", "home", "image", "info", "layers", "leaf", "link", "more", "plus", "rain", "refresh", "scissors", "search", "settings", "shield", "source", "speaker", "sun", "thermo", "thin", "toggle", "tree", "user", "w-clear", "w-drizzle", "w-fog", "w-freezing", "w-overcast", "w-partly", "w-rain", "w-showers", "w-snow", "w-storm", "w-wind", "wifi"])

import { staticUrl } from '@/domain/asset'

export type IconName = string

/** 全部可用图标名，从上面的名单展开。**给需要遍历出图标的界面用**（不另抄一份名单） */
export const ICON_NAMES = [...HAS_SVG] as IconName[]


const cache = new Map<string, string>()

/**
 * 图标 mask 源：读 `src/static/icons/*.svg`（设计给的 61 个矢量图标）。
 *
 * ⚠️ 仍然是 CSS mask 用法，颜色由 `currentColor` 给 ——
 *    彩色图标的颜色会丢、只剩形状，这是刻意的（全项目 100+ 处靠它变色）。
 * ⚠️ `stroke` 参数保留但不再使用（调用方有传，删了要改一圈；新 svg 的线宽是设计定死的）。
 */
/**
 * @param name 图标名，必须是 `src/static/icons/*.svg` 里真实存在的（写错会抛异常）
 * @param stroke 保留参数，**当前不参与计算**（调用方还在传，删了要改一圈）
 * @returns 可直接塞进 `mask-image` 的 `url("...")` 串；结果按名字进 `cache`，同名单次进程只拼一次
 */
export function iconMask(name: IconName, stroke = 2): string {
  void stroke
  const key = name
  const hit = cache.get(key)
  if (hit) return hit
  if (!HAS_SVG.has(name)) {
    // 失败必须是失败：图标名写错就是 bug，不静默画个空框
    throw new Error(`图标不存在：${name}`)
  }
  const uri = `url("${staticUrl(`static/icons/${name}.svg`)}")`
  cache.set(key, uri)
  return uri
}

