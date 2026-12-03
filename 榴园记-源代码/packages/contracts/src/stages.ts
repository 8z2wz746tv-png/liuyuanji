/**
 * 生育期词表。**唯一起源**：期别的名字、顺序、该拍什么，都从这里取。
 *
 * ⚠️ 放在 `contracts`（前后端共享）而不是前端 `src/domain/`：
 *    后台录入**也要**选期别。后台自己抄一份的后果**已经发生过** ——
 *    实测 `admin/` 里那份把萌芽写成了 `bud_break`（正确是 `bud_burst`），
 *    于是"选了萌芽"的建议存进去之后 `stages` 里是个**词表里没有的 id**：
 *    端上 `stageById` 直接抛错、那条建议在任何期别都不显示，而且没有任何报错。
 *    抄一份词表 = 迟早有第二次。
 *
 * 文档里的分期表应该由 scripts/gen-docs.mjs 从这里生成，不许手抄一份
 * （见 docs/技术方案.md §4 的「禁止再抄」守门测试）。
 */

export type StageId =
  | 'dormant'
  | 'bud_burst'
  | 'squaring'
  | 'flowering'
  | 'fruit_set'
  | 'fruit_growth'
  | 'coloring'
  | 'ripe'
  | 'leaf_fall'

/** 这个期该拍哪种照片。整树期没有果可检，只能远景（docs/前端设计.md §3.1） */
export type ShotMode = 'tree' | 'close'

export interface Stage {
  id: StageId
  name: string
  /**
   * 两字简称，给色带、缩略图这种放不下全名的地方用。
   * 不许在页面里用 name.slice(0, 2) 现截：「果实膨大期」截出来是「果实」，意思全错。
   */
  short: string
  /** 生长顺序，1 起。用于判断"跨没跨期别边界" */
  order: number
  shot: ShotMode
  /** BBCH 码。⚠️ 全部是推算值，没核过原文（docs/技术方案.md §4） */
  bbch: string
  bbchVerified: boolean
}

export const STAGES: readonly Stage[] = [
  { id: 'dormant', name: '休眠期', short: '休眠', order: 1, shot: 'tree', bbch: '00', bbchVerified: false },
  { id: 'bud_burst', name: '萌芽期', short: '萌芽', order: 2, shot: 'tree', bbch: '07-09', bbchVerified: false },
  { id: 'squaring', name: '现蕾期', short: '现蕾', order: 3, shot: 'close', bbch: '51-59', bbchVerified: false },
  { id: 'flowering', name: '开花期', short: '开花', order: 4, shot: 'close', bbch: '60-69', bbchVerified: false },
  { id: 'fruit_set', name: '坐果期', short: '坐果', order: 5, shot: 'close', bbch: '71-73', bbchVerified: false },
  { id: 'fruit_growth', name: '果实膨大期', short: '膨大', order: 6, shot: 'close', bbch: '74-79', bbchVerified: false },
  { id: 'coloring', name: '着色期', short: '着色', order: 7, shot: 'close', bbch: '81-85', bbchVerified: false },
  { id: 'ripe', name: '成熟期', short: '成熟', order: 8, shot: 'close', bbch: '87-89', bbchVerified: false },
  { id: 'leaf_fall', name: '落叶期', short: '落叶', order: 9, shot: 'tree', bbch: '91-97', bbchVerified: false },
] as const

/** 期别 id 列表。给 schema 的 `enum`、参数校验用（运行时唯一出处） */
export const STAGE_IDS: readonly StageId[] = STAGES.map((s) => s.id)

/** 这个词表认得它吗。⚠️ 不认就是**不认**，不兜底成某个默认期 */
export function isStageId(v: string): v is StageId {
  return STAGES.some((s) => s.id === v)
}

const BY_ID = new Map<StageId, Stage>(STAGES.map((s) => [s.id, s]))

/**
 * 按 id 取整条期别记录（名字/简称/顺序/该拍什么）。
 * @param id 期别 id；调用方来自建议的 `stages[]`、识别的 `stage` 字段、或页面选中值
 * @returns Stage；任何展示、排序、判跨期都以它为准
 * @throws Error 词表里没有这个 id —— 说明数据里有抄错的词，不当默认期兜底
 */
export function stageById(id: StageId): Stage {
  const s = BY_ID.get(id)
  if (!s) {
    // 失败必须是失败：词表里没有就是 bug，不静默兜底成某个默认期
    throw new Error(`期别不在词表里：${id}`)
  }
  return s
}

/**
 * 期别 id → 全名（「果实膨大期」这种）。
 * @param id 期别 id，来源同上
 * @returns 全名字符串；页面标题、通知文案直接显示它
 */
export function stageName(id: StageId): string {
  return stageById(id).name
}

/**
 * 期别 id → 两字简称（「膨大」）。
 * @param id 期别 id
 * @returns 简称；给色带、缩略图这类放不下全名的地方用
 */
export function stageShort(id: StageId): string {
  return stageById(id).short
}

/** 该期该拍整树还是近景。拍照页选模式、结果页给"换模式"提示都用它 */
export function shotForStage(id: StageId): ShotMode {
  return stageById(id).shot
}

/** 树体期（休眠/萌芽/落叶）：这些期没有果可检，只拍果实一定判不出来 */
export function isTreeStage(id: StageId): boolean {
  return shotForStage(id) === 'tree'
}

/** 期别是否发生了跨越（用于"期别可能已经变了"的提示） */
export function crossedStage(from: StageId, to: StageId): boolean {
  return stageById(from).order !== stageById(to).order
}
