/**
 * 后台几个页面共用的两件小事：提示条 + 列表加载。
 *
 * ⚠️ 抽出来是因为**七个页面**都要做同样几件事（读一份列表、失败时报错、
 *    操作完刷新、飘一条提示）。各写一遍的话，某个页面漏了"失败也要说清楚"
 *    谁都不会发现 —— 那种页面在接口挂掉时是一片空白。
 */
import { ref, type Ref } from 'vue'

import type { Result } from './api'

/** 飘一条提示。⏱ 6 秒：比 toast 常见的 3 秒长一点，中文长句子要读得完 */
/**
 * 页面级飘条。
 * @returns toast = 要显示的文案（空串=不显示），flash(msg) = 把文案飘出来
 *   msg 由调用方给，通常是"已保存""已提交，等审定"这类结果句
 * @sideEffect 起/重置一个 6 秒定时器；页面卸载不清也不影响，因为它只改一个 ref
 */
export function useToast(): { toast: Ref<string>; flash: (msg: string) => void } {
  const toast = ref('')
  let timer: ReturnType<typeof setTimeout> | null = null
  function flash(msg: string): void {
    toast.value = msg
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      toast.value = ''
    }, 6000)
  }
  return { toast, flash }
}

/**
 * 加载一份列表。
 *
 * ⚠️ `reload` 里**不清空旧数据**：清了的话每次操作完页面会闪一下空白。
 *    只在真拿到新数据时替换。
 * ⚠️ 失败时把 `message + hint` 都拿出来：只说"出错了"的话，
 *    "连不上后端"和"没权限"看起来一模一样，而下一步动作完全不同。
 */
/**
 * 列表加载骨架。
 * @param fetch 该页面的取数函数（如 () => listSources()），返回 ok/data.items 的信封
 * @returns items/loading/error 三个 ref 给模板，reload 给"操作完刷新"用
 * @sideEffect 成功后替换 items；失败时只写 error，旧数据留着不闪白
 */
export function useList<T>(fetch: () => Promise<Result<{ items: T[] }>>): {
  items: Ref<T[]>
  loading: Ref<boolean>
  error: Ref<string>
  reload: () => Promise<void>
} {
  const items = ref<T[]>([]) as Ref<T[]>
  const loading = ref(true)
  const error = ref('')

  async function reload(): Promise<void> {
    loading.value = true
    const r = await fetch()
    loading.value = false
    if (!r.ok) {
      error.value = `${r.message}。${r.hint}`
      return
    }
    error.value = ''
    items.value = r.data.items
  }

  return { items, loading, error, reload }
}

/**
 * 本地日期 `YYYY-MM-DD`。
 * ⚠️ 别用 `toISOString()`：东八区会把"今天"算成昨天（UTC 差 8 小时）。
 * ⚠️ 别在三个视图里各写一份 —— 之前 ContentView/MarketView/ObservationsView 各抄了一份。
 */
/**
 * 本地"今天"。
 * @returns YYYY-MM-DD，给表单里 quotedOn / observedOn / refDate 的默认值
 */
export function todayLocal(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** ISO 串 → 本地 `YYYY-MM-DD HH:mm`。直接截 ISO 的话会差 8 小时。 */
/**
 * ISO 时刻 → 本地 "YYYY-MM-DD HH:mm"。
 * @param iso 来自后端的时间列（released_at / requested_at / created_at 等），可空
 * @returns 可直接上屏的串；null 或空串给全角破折号；AdminsView 再 slice(0,10) 只取日期
 */
export function fmtLocalMinute(iso: string | null): string {
  if (iso === null || iso === '') return '—'
  const d = new Date(iso)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
