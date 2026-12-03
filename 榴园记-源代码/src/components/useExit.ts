import { ref } from 'vue'
import { cssMs, prefersReduced } from '@/components/motion'

/**
 * 弹层离场动画：先播动画、播完再卸载。
 *
 * ⚠️ 弹层都用 `v-if` 挂载，一置假节点立刻从 DOM 摘掉、`animation` 没机会播，
 *    所以原来是"啪"地消失。做法是延迟卸载：
 *      const { leaving, withExit } = useExit()
 *      withExit(() => { sheetOn.value = false })
 *      <view v-if="sheetOn" :class="leaving ? 'sheet-mask-out' : 'sheet-mask-in'">
 * ⚠️ 两个动画类必须**互斥**（都用三元）：同时挂上就变成"看 CSS 顺序"，改顺序就静默失效。
 * ⚠️ 开了「减弱动效」时立刻关、不等（那时 `animation: none`，等 180ms 只会像卡住）。
 */



/**
 * @returns `leaving` 给模板判离场类名（只读）、`withExit(close)` 是包住关闭动作的入口
 * @sideEffect 起来一个 `--dur-exit` 的定时器，到点先复位 `leaving` 再调 `close`
 *   —— 所以 `close` 里做的事（置 `v-if` 为假）会比点击晚一帧动画
 */
export function useExit() {
  /** 正在播离场动画。模板据此切成 `*-out` 类 */
  const leaving = ref(false)

  /**
   * 播离场动画，播完调 `close`（真正把 `v-if` 置假）。
   * ⚠️ 连点要挡住：正在离场时再点一次，会起第二个定时器，
   *    第一个把它关掉之后第二个又来关一次 —— 界面会闪。
   */
  function withExit(close: () => void): void {
    if (leaving.value) return
    if (prefersReduced()) {
      close()
      return
    }
    leaving.value = true
    setTimeout(() => {
      leaving.value = false
      close()
    }, cssMs('--dur-exit', 180))
  }

  return { leaving, withExit }
}
