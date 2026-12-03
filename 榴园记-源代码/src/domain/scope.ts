/**
 * 层级作用域：**记录挂在哪一层**。
 *
 * 照搬 farmOS 的思路（见 docs/管理改造方案.md §十一）：
 *   - 层级由用户按需要建，**不用的层可以不建**
 *   - 记录可以挂在任意一层（农事操作本来就按片区做，所以默认挂片区）
 *   - **粗粒度的记录，在细粒度视图里也能看到** ← 这条 farmOS 自己承认没做好，我们要做对
 *
 * 所以这里是三层：园子 → 片区 → 株。株是**可选**的，没有株的农户只用前两层。
 */

/**
 * ⚠️ 2026-10-13 加了 `fruit`（果实）层。
 *    起因：用户要给**单个果实**记农事（"这个果打过药没有"），
 *    原来只有园子/片区/株三层，果实没处挂。
 *
 *    `fruit` 的 id 格式：**`<shotId>:<序号>`** ——
 *    顺着那次拍摄就能找到它挂在哪一株/哪个片区（见 store 的 `scopeParent`）。
 */
export type ScopeLevel = 'plot' | 'block' | 'tree' | 'fruit'

export interface Scope {
  level: ScopeLevel
  id: string
}

/** 从粗到细。祖先链、包含关系都按这个顺序算，**只此一份** */
export const LEVEL_ORDER: readonly ScopeLevel[] = ['plot', 'block', 'tree', 'fruit'] as const

export const LEVEL_NAME: Record<ScopeLevel, string> = {
  plot: '园子',
  block: '片区',
  tree: '树',
  fruit: '果实',
}

/**
 * 两个作用域是不是同一层、同一 id。任一为 null 都判不等（"没选"≠"相等"）。
 *
 * @param a 左侧作用域。来源是 store 里当前选中的 scope
 * @param b 右侧作用域。来源是某条记录自带的 scope
 * @returns 布尔；scopedView 用它区分"本级记的"和"从上层继承下来的"
 */
export function sameScope(a: Scope | null, b: Scope | null): boolean {
  return !!a && !!b && a.level === b.level && a.id === b.id
}

/**
 * 祖先链（含自己），从粗到细。
 *
 * 但**光有 scope 算不出祖先 id** —— 要知道某个片区属于哪个园子、某株树属于哪个片区。
 * 所以调用方得把"往上走"的函数传进来（就是 `parent`）。
 *
 * @param scope 起点作用域，通常就是当前正在看的那一层
 * @param parent 给一个 scope，返回它的上一层；没有上一层就返回 null。
 *   store/index.ts 传的是它自己的 `scopeParent`
 * @returns 从园子到自己，例：``[{plot,qin3}, {block,b1}, {tree,t3}]``
 */
export function ancestorChain(
  scope: Scope,
  parent: (s: Scope) => Scope | null
): Scope[] {
  const chain: Scope[] = [scope]
  let cur: Scope | null = parent(scope)
  // 防环：最多走 LEVEL_ORDER 那么多层，多了就是数据坏了
  let guard = 0
  while (cur && guard++ < LEVEL_ORDER.length) {
    chain.unshift(cur)
    cur = parent(cur)
  }
  return chain
}

export interface Scoped<T> {
  item: T
  /** 这条记录**实际**挂在哪一层 */
  from: ScopeLevel
  /** true = 不是本级记的，是从上层继承下来的。UI 要标出来（「来自片区」） */
  inherited: boolean
}

/**
 * 挑出"在这个作用域下应该看到的"记录：**本级 + 所有祖先级**。
 *
 * 这是把 farmOS 那条没做好的补上：在片区上记的「今天浇过水」，
 * 点开第 01 株时照样能看到，并且标着"来自片区"——
 * **不许让它看起来像是记在这株树上的**。
 *
 * @param items 每条记录自带它挂在哪一层
 * @param visible 当前看的是哪几层，一般由 ancestorChain 的结果转换而来
 * @param self 当前所在的那一层；用来给每条结果算 `inherited`
 * @returns 本级 + 祖先级的记录，每条带 `from`（实际挂在哪层）与 `inherited`（是否继承）
 */
export function scopedView<T>(
  items: { scope: Scope; data: T }[],
  visible: Scope[],
  self: Scope
): Scoped<T>[] {
  const inScope = new Set(visible.map((s) => `${s.level}:${s.id}`))
  return items
    .filter((it) => inScope.has(`${it.scope.level}:${it.scope.id}`))
    .map((it) => ({
      item: it.data,
      from: it.scope.level,
      inherited: !sameScope(it.scope, self),
    }))
}
