import type { IconName } from './icons'
import type { OperationKind } from '@/domain/operation'

/**
 * 农事类别 → 图标。**唯一出处**。
 *
 * ⚠️ 为什么放在组件层而不是 `domain/operation.ts`：
 * **domain 不该知道 UI 有哪些图标**（那也是分层：domain 不依赖 UI）。
 * 词表在 domain，画什么符号在展示层 —— 这条线要守住。
 *
 * ⚠️ 两个页面（片区页、单株页）原来各抄了一份 4 项的映射，
 * 加类别时两边都得改、漏一个就编译不过。现在共用这一份。
 */
export const OP_ICON: Record<OperationKind, IconName> = {
  irrigation: 'drop',
  spray: 'flask',
  fertilize: 'leaf',
  prune: 'scissors',
  weed: 'grass',
  bagging: 'bag',
  thinning: 'thin',
  custom: 'plus',
}

/** 取图标。传进来的 kind 一定是词表里的，兜底只为类型安全 */
/**
 * @param kind 农事类别，来自 `domain/operation.ts` 的 `OperationKind`（农户记的那条操作自带）
 * @returns 图标名；当前唯一调用方是 `OpSheet.vue`（注意：`OpSheet` 目前没被页面 import）
 */
export function opIcon(kind: OperationKind): IconName {
  return OP_ICON[kind] ?? 'plus'
}
