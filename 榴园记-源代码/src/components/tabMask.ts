/**
 * 底部菜单栏图标的 mask 样式。
 *
 * ⚠️ 单独一个文件是为了**避免在 .vue 里写脚本函数** ——
 *    V2TabBar 用 `<script setup>`，函数写在里面也只能它自己用；
 *    抽出来以后别的组件要用同一套图标就不用再抄一遍路径拼法。
 */
import { staticUrl } from '@/domain/asset'

/**
 * 拼出底部菜单图标的 mask 内联样式。
 * @param file `src/static/tab/` 下不带扩展名的文件名（如 `home`），由 `V2TabBar` 的菜单表给
 * @returns 一整串可放进 `:style` 的 CSS 文本；颜色由 `currentColor` 决定
 */
export function maskStyle(file: string): string {
  const u = `url('${staticUrl(`static/tab/${file}.svg`)}')`
  return (
    `-webkit-mask-image:${u};mask-image:${u};` +
    '-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;' +
    '-webkit-mask-position:center;mask-position:center;' +
    '-webkit-mask-size:contain;mask-size:contain;'
  )
}
