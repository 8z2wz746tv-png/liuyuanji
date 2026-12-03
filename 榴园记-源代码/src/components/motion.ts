/**
 * 动效工具。
 *
 * ⚠️ **跟 CSS 变量一样，一个口径只写一处**。
 *    这几个函数原来在两处各写了一遍（`useExit` / `useCollapse`），
 *    改一处忘另一处就会让"动画时长"和"卸载时机"错位。
 */

/** 用户是不是要求减少动效。取不到就按"不减少"处理 */
/**
 * @returns true = 系统开了「减弱动效」；`useExit` / `useCollapse` 拿到 true 就跳过等待、立刻切状态
 */
export function prefersReduced(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/**
 * 读一个 CSS 时长变量，转成毫秒。
 *
 * ⚠️ 令牌的唯一出处在 `App.vue` 的 `page {}`，**JS 不另抄一份**。
 * ⚠️ `getComputedStyle` 返回的是**计算值**（`--dur-exit: 180ms` 读出来是 `.18s`），
 *    所以两种单位都要认。
 * ⚠️ 读不到就打 warn 不静默 —— 静默的话"读不到"和"就是默认值"分不清。
 */
/**
 * @param name CSS 时长变量名，调用方目前只传 `--dur-exit`
 * @param fallback 读不到时用的毫秒数，`useExit` / `useCollapse` 都传 180
 * @returns 毫秒数，交给 `setTimeout` 决定隔多久卸载节点
 */
export function cssMs(name: string, fallback: number): number {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fallback
  // 令牌定义在 `page` 上；uni-app 的 H5 把它编译成 `uni-page-body`
  const probe = document.querySelector('uni-page-body') ?? document.body
  const raw = getComputedStyle(probe).getPropertyValue(name).trim()
  const n = Number.parseFloat(raw)
  if (!raw || !Number.isFinite(n)) {
    console.warn(`[motion] 读不到 CSS 变量 ${name}，按 ${fallback}ms 处理`)
    return fallback
  }
  return raw.endsWith('ms') ? n : raw.endsWith('s') ? n * 1000 : n
}
