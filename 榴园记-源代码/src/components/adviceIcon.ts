import type { IconName } from './icons'
import type { AdviceKind } from '@/domain/advice'

/**
 * 建议类别 → 图标。**唯一出处**。
 *
 * ⚠️ 跟 `opIcon.ts` / `weatherIcon.ts` 同一条规矩：domain 不依赖 UI，
 *    词表在 domain、画什么符号在展示层。
 */
export const ADVICE_ICON: Record<AdviceKind, IconName> = {
  /** 要做的事：农事操作 —— 跟 `.li` 行里"该动手了"的语气对齐 */
  operation: 'scissors',
  /** 警示：裂果风险、病害高发这类，要一眼看出是"注意" */
  warning: 'alert',
  /** 投入品：水、肥、药 —— 用袋子，跟农资的直觉一致 */
  input: 'bag',
}

/** 取图标。传进来的 kind 一定是词表里的，兜底只为类型安全 */
/**
 * @param kind 建议类别，来自 `domain/advice.ts` 的 `AdviceKind`（规则算出的建议项自带）
 * @returns 图标名，交给 `Icon.vue` 的 `name` prop 渲染；调用方是 `pages/result` 的建议列表
 */
export function adviceIcon(kind: AdviceKind): IconName {
  return ADVICE_ICON[kind] ?? 'info'
}
