/**
 * 农事建议的形状。**唯一起源**：docs/技术方案.md §5。
 * 录入与审定规则见 docs/知识库录入规范.md，这里只放结构。
 *
 * ⚠️ 放在 `contracts`（前后端共享）：**发布包里的条目就是这个形状**，
 *    后端要照着它拼（`modules/admin/publish.ts`），前端要照着它验
 *    （`domain/kbVerify.ts` 的 `isPackage`）。两边各写一份类型的话，
 *    "后端发的形状"和"端上认的形状"迟早对不上，而那种错是**静默的**：
 *    端上只报一句 `bad_shape`，看不出缺了哪个字段。
 */
import type { StageId } from './stages.ts'
import type { DiseaseClassKey } from './vision.ts'

export type ReviewStatus = 'draft' | 'unreviewed' | 'expert-approved' | 'deprecated'
export type AdviceKind = 'operation' | 'warning' | 'input'
export type SourceType = 'institute' | 'paper' | 'manual' | 'expert'

/** 三个词表的运行时出处。数据库 CHECK 里那份白名单由守门测试跟它们比对 */
export const ADVICE_KINDS: readonly AdviceKind[] = ['operation', 'warning', 'input']

/**
 * 天气风险的词表。**端上按它匹配对策**，后端按它做库约束。
 *
 * ⚠️ 与 `src/domain/rules.ts` 的 `RiskId` 是同一批值（那边是 `typeof` 这段推出来的）——
 *    两处各写一份的话，新增一条风险就会出现"规则算得出来、对策挂不上"。
 */
export const ADVICE_RISK_IDS = [
  'crack',
  'sunburn',
  'frost',
  'disease_rain',
  'bloom_rain',
  'wind',
  'drought',
  'hail',
] as const
export type AdviceRiskId = (typeof ADVICE_RISK_IDS)[number]
/** 来源类型的运行时词表。后台录入表单的候选值、库约束的白名单都取这里 */
export const SOURCE_TYPES: readonly SourceType[] = ['institute', 'paper', 'manual', 'expert']
/**
 * 审定状态的运行时词表。
 * ⚠️ 只有 `expert-approved` 允许渲染 `dosage` —— 守门规则见 adviceLint.ts
 */
export const REVIEW_STATUSES: readonly ReviewStatus[] = ['draft', 'unreviewed', 'expert-approved', 'deprecated']

/**
 * 来源的短写：URL 取域名，文献编号截前 24 字。
 *
 * ⚠️ 放在 contracts 而不是端上 `domain/advice.ts`：**后台也要用它** ——
 *    后台表格里把整条 URL 展开的话，一条就撑 5 行，19 条要滚 2900px（实测）。
 *    两边各写一份的话，"同一个来源在两个界面显示成不同样子"，改一处漏一处。
 */
export function sourceHost(ref: string): string {
  // ⚠️ 用 `m?.[1] ?? …` 而不是 `m ? m[1] : …`：契约包开了
  //    `noUncheckedIndexedAccess`，`m[1]` 的类型是 `string | undefined`（TS2322）。
  return ref.match(/^https?:\/\/([^/]+)/)?.[1] ?? ref.slice(0, 24)
}

export interface AdviceSource {
  type: SourceType
  /** 必须能指到可访问的 URL 或文献编号。指不到就不许录（docs/知识库录入规范.md §1） */
  ref: string
  /** 资料年份/日期，必填。用药类超过 5 年一律不得放开剂量 */
  date: string
}

export interface Advice {
  id: string
  stages: StageId[]
  /**
   * **对症范围**：这条建议是写给哪种病害的。
   *
   * ⚠️ 有值 = 只在识别出这些病害时展示（按病给对策）；
   *    没有这个字段 = 按期别说事（原来的行为）。
   * ⚠️ 别用 `stages` 兼作病害：期别和病害是两个维度，混在一起会同时错两边。
   */
  diseases?: DiseaseClassKey[]
  /**
   * **天气风险对策**：这条建议是写给哪种天气风险的（暴雨、霜冻、高温…）。
   * ⚠️ 跟 `diseases` 一样是"对症"维度，不是期别；为空 = 按期别。
   */
  risks?: AdviceRiskId[]
  region: string
  cultivars?: string[]
  triggers?: {
    rain24h?: string
    tempMax?: string
    daysSinceIrrigation?: string
  }
  kind: AdviceKind
  /** 建议原文。**任何情况下都不许出现浓度或剂量数字** */
  text: string
  /** 剂量只能放这里，且 reviewed 必须是 expert-approved */
  dosage?: string
  source: AdviceSource
  reviewed: ReviewStatus
  /** reviewed = expert-approved 时必填：谁签的字。⚠️ `org` 不能省，出事要能追到人 */
  review?: { by: string; org: string; date: string }
  /** reviewed = deprecated 时必填：被哪条 id 取代 */
  supersededBy?: string
}
