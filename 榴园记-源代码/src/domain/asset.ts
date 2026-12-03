/**
 * 静态资源（`static/`）的运行时地址。
 *
 * ⚠️ **JS 里拼路径不能用 `/static/...`**：H5 指站点根没事，但 App 的页面是
 *    `file:///.../www/__uniappview.html`，绝对路径会指到**文件系统根** → 图标全丢（实测）。
 *    CSS 里的 `url('/static/x')` 会被构建改写成相对路径，所以只有 JS 运行时拼的
 *    （图标 mask、tab mask、示例图）会踩这个坑。
 * ⚠️ 相对路径两边都对：H5 文档基址是 `/`，App 是 `www/`。**新增地方一律走这里**。
 */
/**
 * 把静态资源路径转成运行时可用地址。
 *
 * @param path 以 `/static/...` 开头的资源路径。来自 components/icons.ts 的图标
 *   mask 表与 components/tabMask.ts 的 tab 图标表，都在运行时由 JS 拼
 * @returns 去掉前导斜杠的相对路径；H5 与 App 两端都能解析，直接喂给 CSS mask
 */
export function staticUrl(path: string): string {
  return path.replace(/^\/+/, '')
}
