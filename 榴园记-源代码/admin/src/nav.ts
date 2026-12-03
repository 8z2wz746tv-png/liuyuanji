/**
 * 后台的模块表 + 极简 hash 路由。
 *
 * ⚠️ **不引 vue-router**：这个后台只有一层的平级页面，没有嵌套、没有动态段、
 *    没有守卫。为它装一个几十 KB 的路由库，换来的只是"更标准的写法"。
 *    hash（`#/market`）够了，而且刷新能停在原处 —— 后台调试时很常用。
 *
 * ⚠️ **模块表只此一处**：侧栏、页面标题、"当前是哪个"全从这里取。
 *    散着写的话，加一个模块要改三处，而漏掉的那处表现成"点了没反应"。
 */
import type { ContentKind } from './api'

export interface Module {
  /** hash 里那一段，也是"当前在哪"的判据 */
  key: string
  /** 侧栏上的名字 */
  name: string
  /** 页面标题下面那句话：这个模块是干什么的 */
  hint: string
}

export const MODULES: readonly Module[] = [
  { key: 'advice', name: '农事建议', hint: '农户手机上「这个时期该干什么」。审定过才会上手机，发出去之后改不动' },
  { key: 'policy', name: '政策', hint: '地方政策文件。⚠️ 审定了才会出现在农户手机上' },
  { key: 'article', name: '农事资讯', hint: '种植技巧、市场动态这类文章。⚠️ 审定了才会出现在农户手机上' },
  { key: 'market', name: '行情', hint: '站里录的收购价。发出去之后农户能在首页看到' },
  { key: 'observations', name: '区域观测', hint: '站里对这片产区的判断（病虫害、物候、灾害）。标成「已发布」才会进包' },
  { key: 'sources', name: '来源库', hint: '手册、论文、网站、专家口述。录内容时挑一条，不用每次重打' },
  { key: 'publish', name: '发布', hint: '把上面这些打成一份签名包发给农户手机' },
  { key: 'audit', name: '操作记录', hint: '谁在什么时候改了什么、改动前后是什么' },
  { key: 'admins', name: '管理员账号', hint: '停用 / 启用 / 改名。⚠️ 新建账号只能走命令行' },
  { key: 'farmers', name: '农户台账', hint: '有多少户在用、种了多少、记了什么。只读' },
] as const

export type ModuleKey = (typeof MODULES)[number]['key']

const KEYS = new Set<string>(MODULES.map((m) => m.key))

/** 内容类模块（共用同一个列表 + 编辑界面，只是 `kind` 不同） */
/** 内容类模块对应的 ContentKind；App.vue 据此决定渲染 ContentView 还是别的视图 */
export const CONTENT_KIND_OF: Partial<Record<ModuleKey, ContentKind>> = {
  advice: 'advice',
  policy: 'policy',
  article: 'article',
}

/**
 * 按 key 找模块定义。
 * @param key 来自 App.vue 的 active（也就是 currentModuleKey 的结果）
 * @returns 模块定义（名字/hint 由 App.vue 渲染标题）；认不出给 null
 */
export function moduleOf(key: string): Module | null {
  return MODULES.find((m) => m.key === key) ?? null
}

/** 从 `location.hash` 读当前模块。认不出的（比如地址栏被手改）回到第一个 */
/**
 * 从地址栏 hash 读当前模块。
 * @returns App.vue 初始化 active、并监听 hashchange 时都用它；hash 不合法时回到第一个模块
 */
export function currentModuleKey(): ModuleKey {
  const raw = window.location.hash.replace(/^#\/?/, '')
  return (KEYS.has(raw) ? raw : MODULES[0]!.key) as ModuleKey
}

/**
 * 跳模块。
 * ⚠️ 用 `location.hash` 赋值而不是 `pushState` —— 前者会**自动进历史**，
 *    浏览器的后退键就能在模块之间走，不用自己维护栈。
 */
/**
 * 跳到某个模块。
 * @param key 目标模块 key
 * @sideEffect 改 location.hash（因此进浏览历史）
 */
export function go(key: ModuleKey): void {
  window.location.hash = `#/${key}`
}
