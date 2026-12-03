/**
 * 分层登记表。依赖只能向下（层号大的可以 import 层号小的），禁止环。
 *
 * 新增顶层目录必须在这里登记，否则 scripts/check-layers.mjs 判红。
 * 这是「模块超限先抽代码，不抬上限」那类规矩里的一条：不给登记就不许加层。
 */
export const LAYERS: Record<string, number> = {
  domain: 10, // 词表、形状、规则。不许 import 任何 UI 或原生
  fixtures: 15, // 演示夹具（假数据）。**依赖 domain 的形状**，所以排在 domain 之上；
  //              真模型接上就删。第一版把它放在层 5（domain 之下）被守门判红——它要 import
  //              domain 的类型，那就是向上依赖，放在下面本来就说不通。
  vision: 20, // 识别桥接。现在全是假的，见 src/vision/mock.ts
  services: 20, // 天气等外部数据源。拿不到就返回 null，不许编默认值
  store: 30, // 页面共享状态
  components: 40, // 共用组件
  pages: 50, // 页面

  // 图片等静态资源。**不是代码**，谁都不许 import 它（它也没有可 import 的东西），
  // 所以给个最低层号占位。不登记的话守门会判红——那是对的，新增顶层目录就该被拦下来问一句。
  static: 1,
}

/** 从 import 路径推断顶层模块名；不是顶层模块的返回 null */
/**
 * @param importPath 一条 import 的原样路径（如 `@/components/Icon.vue`），由 `scripts/check-layers.mjs` 喂进来
 * @returns 顶层目录名（`components` / `pages` …）；不是 `@/xxx/` 形式或没登记过的返回 null
 */
export function layerOfPath(importPath: string): string | null {
  const m = importPath.match(/^@\/([a-zA-Z0-9_-]+)\//)
  if (!m) return null
  return m[1] in LAYERS ? m[1] : null
}
