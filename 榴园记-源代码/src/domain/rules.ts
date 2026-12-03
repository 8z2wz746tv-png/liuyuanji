/**
 * 【演示功能② · 天气与裂果预警】 建议筛选（规则本体已抽到 `@shiliu/contracts` 的 `risk.ts`）。
 *
 * 这一层只负责"哪条建议该出现在这个期别/地区/病害/风险下"。
 */
import type { Advice } from './advice'
import { isVisible } from './advice'
import type { StageId } from './stages'
import { LOCAL_ADVICE } from './knowledge/local'

/* 风险规则**只有一个家**（contracts/risk.ts）；这里原样再导出，页面调用方式不变 */
export {
  HAIL_CODES,
  DISEASE_RAIN_DAYS,
  DROUGHT_DAYS,
  FROST_MIN_C,
  NO_CONDITIONS,
  RAIN_NEXT48H_MM,
  STAGE_VALIDITY_DAYS,
  SUNBURN_TEMP_C,
  WIND_KMH,
  crackRisk,
  daysSinceIrrigation,
  freshness,
  isRainCode,
  rainNext48hFromMm,
  weatherRisks,
  type Conditions,
  type DayPoint,
  type Freshness,
  type FreshnessState,
  type HourPoint,
  type Observation,
  type Risk,
  type RiskId,
  type RiskLevel,
  type Weather,
  type WeatherRisk,
} from '@shiliu/contracts'

/* ───────────────────────── 建议筛选 ───────────────────────── */

export interface AdviceQuery {
  stage: StageId
  region: string
  /** 该期没有已录入建议时返回空数组，**不许拿别的期的顶上** */
}

export function adviceFor(q: AdviceQuery, all: Advice[] = LOCAL_ADVICE): Advice[] {
  return all.filter(
    (a) =>
      isVisible(a) &&
      a.region === q.region &&
      // ⚠️ 对症条目（`diseases` / `risks`）不按期别说话：
      //    混进来的话每个期别都会看到一堆病对策/天气对策
      a.diseases === undefined &&
      a.risks === undefined &&
      a.stages.includes(q.stage)
  )
}

/**
 * **对症建议**：识别出哪些病害，就给对应病的对策。
 *
 * ⚠️ 一个病 2~3 条（`DISEASE_ADVICE`），按 `diseases` 精确匹配，不做模糊。
 * ⚠️ 健康果也有「对症」条目（预防/采收管理）—— 判成健康不等于没事可做。
 */
export function adviceForDiseases(
  defects: string[],
  region: string,
  all: Advice[] = LOCAL_ADVICE
): Advice[] {
  if (defects.length === 0) return []
  return all.filter(
    (a) =>
      isVisible(a) &&
      a.region === region &&
      a.diseases !== undefined &&
      a.diseases.some((d) => defects.includes(d))
  )
}

/**
 * **天气风险对策**：遇到哪种天气，就给对应天气的动作。
 *
 * ⚠️ 一个风险 2 条（`local-risk-*`），按 `risks` 精确匹配，不做模糊。
 * ⚠️ 不同风险之间按 id 去重（同一批页面里只显示一次）。
 */
export function adviceForRisks(
  riskIds: string[],
  region: string,
  all: Advice[] = LOCAL_ADVICE
): Advice[] {
  if (riskIds.length === 0) return []
  const hit = all.filter(
    (a) =>
      isVisible(a) &&
      a.region === region &&
      a.risks !== undefined &&
      a.risks.some((r) => riskIds.includes(r))
  )
  return [...new Map(hit.map((a) => [a.id, a])).values()]
}


/**
 * 建议视图：**任何时候都拿得到内容**。
 *
 * ⚠️ 用户明确要"任何情况下都显示建议"：期别判不出来（近景识别、拒答）时，
 *    如果直接返回空数组，界面就只剩"还没判出期别"一句空话。
 *    这时退到**全期别的「注意事项」**（`kind='warning'`）—— 这些不依赖具体期别，
 *    本来就是对整季都成立的提醒。
 * ⚠️ 退回时 `stageKnown=false`，界面必须写明"还没判出期别，先看这些通用注意"，
 *    不能让人以为这些是按当前期别挑的。
 */
export interface AdviceView {
  items: Advice[]
  /** false = 这些不是按当前期别挑的，是通用注意事项 */
  stageKnown: boolean
}

export function adviceView(
  q: { stage: StageId | null; region: string },
  all: Advice[] = LOCAL_ADVICE
): AdviceView {
  if (q.stage !== null) {
    const hit = adviceFor({ stage: q.stage, region: q.region }, all)
    // 该期真没录：退到通用注意事项，而不是给一片空白
    if (hit.length > 0) return { items: hit, stageKnown: true }
  }
  const fallback = all.filter(
    (a) =>
      isVisible(a) &&
      a.region === q.region &&
      a.diseases === undefined &&
      a.risks === undefined &&
      a.kind === 'warning'
  )
  return { items: fallback, stageKnown: false }
}

/** 该期有没有建议可给。没有的时候 UI 要明写"暂无已录入建议" */
export function hasAdvice(q: AdviceQuery, all: Advice[] = LOCAL_ADVICE): boolean {
  return adviceFor(q, all).length > 0
}

/**
 * 「果实小贴士」为什么是空的 —— 给 UI 一句**真实原因**。
 *
 * ⚠️ 之前一律显示「还没接知识库」：包明明在（后台发的那版有 17 条），
 *    真实情况却是"这颗果还没判出期别"或"这个期别没录"。
 *    把三种原因混成一句"没接知识库"，用户会以为整个知识库是空的。
 */
export function adviceEmptyReason(q: {
  /** 签名包里有多少条建议（0 = 真的没接到） */
  kbCount: number
  /** 有没有选中一颗果 */
  hasFruit: boolean
  /** 这颗果判出来的期别（null = 还没判） */
  stage: StageId | null
}): string {
  if (q.kbCount === 0) return '知识库还没收到（后台发一版就会来）'
  if (!q.hasFruit) return '先选一颗果 —— 拍一张，或建一株'
  if (q.stage === null) return '这颗果还没判出期别'
  return '这个期别还没录入建议'
}
