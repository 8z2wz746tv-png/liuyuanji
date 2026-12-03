import type { Scope } from './scope'

/**
 * 农事记录（farmOS 里叫 log）。
 *
 * ⚠️ 跟照片记录（`ShotRecord`）是两回事，所以单独一个类型：
 *    照片是一次识别、带期别和果子；农事是"干了一件事"，没有识别结果。
 * ⚠️ 它是**按片区**做的（一片地一次浇完，不是一棵一棵浇），所以天生挂在片区上，
 *    单株视图要靠层级继承才看得到，并且要标「来自片区」。
 */

export type OperationKind =
  // 原有 4 类
  | 'irrigation' // 浇水
  | 'spray' // 打药
  | 'fertilize' // 施肥
  | 'prune' // 修剪
  // 2026-10-12 新增
  | 'weed' // 除草
  | 'bagging' // 套袋
  | 'thinning' // 疏果
  /** 用户自己写的。这时候 `label` 必须有值 */
  | 'custom'

export interface OperationRecord {
  id: string
  /** 挂在哪一层。浇水的默认是片区 —— 一片地一次浇完，不会一棵一棵浇 */
  scope: Scope
  kind: OperationKind
  /**
   * 自定义操作的名称。**只有 `kind === 'custom'` 时才有值**，预设类别是 `null`。
   *
   * ⚠️ 这是**自由文本**，不许当枚举用 —— 统计时归到"其他"，不猜它是什么。
   */
  label: string | null
  at: number
  /** 备注。**没有就是没有，不许填"已记录"这种空话** */
  note?: string
}

// 消费方：operationName 兜底取词、components/OpSheet.vue 渲染快捷按钮上的字
export const OPERATION_NAME: Record<OperationKind, string> = {
  irrigation: '浇水',
  spray: '打药',
  fertilize: '施肥',
  prune: '修剪',
  weed: '除草',
  bagging: '套袋',
  thinning: '疏果',
  custom: '其他',
}

/**
 * 「记一笔」界面上常用操作的**排列顺序**。
 *
 * ⚠️ `custom` **不在这个表里** —— 它不是"第 8 种农活"，是"以上都不是"。
 * 混进去看起来就像并列的一项，用户不会意识到那里能自己写字。
 * 界面上单独做一个入口。
 */
// 消费方：components/OpSheet.vue 与 pages/v2-orchard 按这个顺序铺"记一笔"的按钮
export const QUICK_OPS: readonly OperationKind[] = [
  'irrigation',
  'spray',
  'fertilize',
  'prune',
  'weed',
  'bagging',
  'thinning',
] as const

/**
 * 一条农事记录该显示什么名字。**只此一份**。
 *
 * 自定义的显示用户写的字；万一没写（理论上拦在输入层，但要兜）显示"其他"。
 */
/**
 * 一条农事记录该显示什么名字。
 *
 * @param op 记录的最小投影，只需要 `kind` 与 `label` 两个字段；
 *   来自 store 里的操作记录列表，由 pages/v2-orchard 逐条传给列表项
 * @returns 上屏用的中文名；预设类别查 OPERATION_NAME，自定义类别用用户写的字
 */
export function operationName(op: { kind: OperationKind; label: string | null }): string {
  if (op.kind === 'custom') return op.label?.trim() || OPERATION_NAME.custom
  return OPERATION_NAME[op.kind]
}

/**
 * 自定义操作的名字长度上限。
 *
 * ⚠️ 定 12 是**界面约束不是数据约束**：按钮和列表行放不下更长的，
 * 农户也不会写长句子。超了在输入框那层就拦住，别让它进库。
 */
// 消费方：components/OpSheet.vue 与 pages/v2-orchard 在输入框层拦长度，
// store 的 operation-actions / index 再拦一次，别让它进库
export const CUSTOM_LABEL_MAX = 12
