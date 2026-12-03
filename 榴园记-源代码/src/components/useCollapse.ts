import { ref } from 'vue'
import { cssMs, prefersReduced } from '@/components/motion'

/**
 * 展开/收起，**收起时先播动画再卸载**。
 *
 * ⚠️ 展开的内容都用 `v-if`，`v-if` 一变假节点立刻没了，所以收起是硬切。
 *    做法跟弹层离场一样：先把 `v-if` 留着、播完动画再置假。
 *    （`useExit.ts` 是单个的版本，这里是"一批 key"的版本。）
 *
 *     const blocks = useCollapse()
 *     <view class="blk-h" @click="blocks.toggle(b.id)">
 *     <view v-if="blocks.isOpen(b.id)" :class="blocks.isLeaving(b.id) ? 'expand-out' : 'expand-in'">
 *
 * @param single `true` = 同时只允许展开一个（果园页：展开一株就收起别的）
 */



/**
 * @param single 见上；默认 false = 各块独立展开/收起
 * @returns `isOpen(k)` 决定 `v-if`、`isLeaving(k)` 决定挂 `expand-out` 还是 `expand-in`、
 *   `toggle(k)` 给点击处理；调用方是 `pages/v2-orchard`（单株列表）与 `pages/v2-browse`
 * @sideEffect 收起时起一个 `--dur-exit` 的定时器，播完动画才把 key 从 `open` 里摘掉
 */
export function useCollapse(single = false) {
  const open = ref<Set<string>>(new Set())
  /** 正在播收起动画的 key（这时 `open` 里**还留着**它，节点还在 DOM 上） */
  const leaving = ref<Set<string>>(new Set())

  function isOpen(k: string): boolean {
    return open.value.has(k)
  }
  function isLeaving(k: string): boolean {
    return leaving.value.has(k)
  }

  function drop(k: string): void {
    const o = new Set(open.value)
    o.delete(k)
    open.value = o
    const l = new Set(leaving.value)
    l.delete(k)
    leaving.value = l
  }

  function toggle(k: string): void {
    // 已经在收起动画里 → 忽略（连点会起两个定时器，界面闪）
    if (leaving.value.has(k)) return

    if (open.value.has(k)) {
      if (prefersReduced()) {
        drop(k)
        return
      }
      leaving.value = new Set(leaving.value).add(k)
      setTimeout(() => drop(k), cssMs('--dur-exit', 180))
      return
    }

    // 展开：single 模式下先把别的收掉
    if (single) {
      for (const other of [...open.value]) if (other !== k) drop(other)
    }
    open.value = new Set(open.value).add(k)
  }

  return { isOpen, isLeaving, toggle }
}
