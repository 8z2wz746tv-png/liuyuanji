/**
 * 农事建议。**类型搬到了 `@shiliu/contracts`**（前后端共享），这里只留几个展示用的小函数。
 *
 * ⚠️ 为什么类型要共享：**发布包里的条目就是这个形状** ——
 *    后端照着它拼（`modules/admin/publish.ts`），前端照着它验
 *    （`kbVerify.ts` 的 `isPackage`）。两边各写一份的话，
 *    "后端发的"和"端上认的"迟早对不上，而那种错是**静默的**：
 *    端上只说一句 `bad_shape`，看不出缺了哪个字段。
 */
import type { Advice } from '@shiliu/contracts'

export type {
  Advice,
  AdviceKind,
  AdviceSource,
  ReviewStatus,
  SourceType,
} from '@shiliu/contracts'

/**
 * 剂量能不能渲染：**白名单，默认不渲染**。
 * 不是"渲染时记得过滤掉黑名单"，而是"没签字就根本没有可渲染的东西"。
 * 见 docs/技术方案.md §5 与 docs/知识库录入规范.md §4。
 */
/**
 * 这条建议的用量能不能上屏（白名单口径：没专家签字就根本没有可渲染的东西）。
 *
 * @param a 一条建议。来自 store 里验签通过的列表：内置是 LOCAL_ADVICE，
 *   热更新通过后整份替换
 * @returns true 才允许渲染 `a.dosage`；pages/result 用它控制「用量：」那一行
 */
export function canRenderDosage(a: Advice): boolean {
  return a.reviewed === 'expert-approved' && !!a.dosage
}

/** 能展示给农户的条目：废弃的不展示，但保留 id 供追溯 */
/**
 * @param a 一条建议，来源同 canRenderDosage
 * @returns false 表示已废弃、不该展示（但 id 保留供追溯）；端上当前没有调用点
 */
export function isVisible(a: Advice): boolean {
  return a.reviewed !== 'deprecated'
}

/** 未审定的要打标，UI 必须显示 */
/**
 * @param a 一条建议，来源同 canRenderDosage
 * @returns true 表示没过专家审定；pages/result 据此打「未审定」徽标，
 *   并在末尾追加一句「用前请咨询本地农技站」
 */
export function isUnreviewed(a: Advice): boolean {
  return a.reviewed !== 'expert-approved'
}

/** ⚠️ 实现搬到了 `@shiliu/contracts`（前后端共享），这里只 re-export */
export { findDosage, sourceHost } from '@shiliu/contracts'
