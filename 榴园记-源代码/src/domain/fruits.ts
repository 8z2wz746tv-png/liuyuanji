import type { StageId } from './stages'

/**
 * 果子级的记录。
 *
 * ⚠️ 产品口径：**果子不跨时间认身份** —— 每次拍照产生一批，按 (树, 日期) 分组，
 *    所以没有 fruitId 的跨批次延续，只有 batch。
 *    要按批次存是因为农户问的是"比上次多了还是少了"。
 */

// 消费方：pages/result（summarize / defectsLabel / POS_NAME / DEFECT_NAME）、
//   pages/v2-browse（scanHeadline）、components/FruitMap.vue（hasDefects）、
//   store/index.ts 与 services/backend/to-store-shape.ts（summarize / posFromBox）

/**
 * 果面缺陷 = 病害分类器真能判出来的 4 种病。
 * ⚠️ `healthy` **不在这个类型里**：健康 = `defects: []`（判过了没病），
 *    跟 `null`（没判过）是两件事。
 */
export type FruitDefect = 'alternaria' | 'anthracnose' | 'bacterial_blight' | 'cercospora'

/** 相对大小分级。**这是可靠的**，因为只需要比画面里的果谁大谁小 */
export type SizeGrade = 'small' | 'medium' | 'large'

/**
 * 画面九宫格位置。
 * ⚠️ 这是**画面里**的位置，**不是树上真实方位**。写清楚，别让农户以为
 * "左上"就是树的西北角。真实方位要等固定的拍摄位姿+方位标定，现在没有。
 */
export type PosHint = 'tl' | 'tc' | 'tr' | 'ml' | 'mc' | 'mr' | 'bl' | 'bc' | 'br'

/** 归一化框（0~1，相对原图）。画到照片上时直接用百分比，跟图片显示多大无关 */
export interface NormBox {
  x: number
  y: number
  w: number
  h: number
}

/**
 * 一个**检测框**：模型在画面里找到了目标。
 *
 * ⚠️ **它不是一颗果**。框只说明"这块画面里有目标"，不说明那颗果的期别以外的事
 *    （大小、缺陷都没有）。所以它单独一条通道，**不进 `fruits`** ——
 *    混进去会把"检出 4 个框"变成"4 颗果"，果园的果数与产量统计全被污染。
 * ⚠️ 来源有两处：服务端 `detections`、端上兜底 `runTree` 的本地换算，形状必须一致。
 */
export interface BoxHit {
  box: NormBox
  score: number
  /** 这个框判出的期别；类别超出词表时为 null（不硬塞） */
  stage: StageId | null
}

export interface DetectedFruit {
  /**
   * 这颗果判出来的期别。
   *
   * ⚠️ **可以是 null**：近景（病虫害）那张走的是**病害分类器**，
   * 它整图给一个病害标签，**根本不知道期别**。
   * 硬填一个期别就是编 —— 缺值给 null，不编（`docs/AGENTS.md` 第三节）。
   */
  stage: StageId | null
  /**
   * 相对大小分级。**也可以是 null**：近景只有一颗果，
   * "在画面里算大算小"没有参照物，分级没意义。
   */
  sizeGrade: SizeGrade | null
  /**
   * 直径（毫米）。**只有画面里有已知尺寸的参照物时才填，否则 null**。
   * 单张照片没有参照物就测不出绝对尺寸，估一个数出来会让产量预估全假。
   */
  diameterMm: number | null
  /**
   * 果面缺陷。
   *
   * ⚠️ **`null` = 这个识别器不判缺陷**，跟"空数组 = 判过了、没看出问题"是两件事。
   * 现在跑的 YOLO11n 只判期别，**没有缺陷识别能力**，所以真实模型的输出这里永远是 null。
   * 写成 `[]` 就等于替模型编了一句"我看过了，没有缺陷"——它根本没看过。
   * 见 docs/AGENTS.md 第三节「缺值给 null，不编 0」。
   */
  defects: FruitDefect[] | null
  /** 归一化检测框，0~1 */
  box: NormBox
  confidence: number
}

export interface Fruit extends DetectedFruit {
  id: string
  scanId: string
  /** 当天第几号果，1 起。**只在这一批里有意义** */
  index: number
  pos: PosHint
}

/**
 * 一次果子扫描 = 一张照片里检出的全部果子。
 *
 * ⚠️ **这里不存"挂在哪一层"** —— 从 `shotId` 找那张照片的 `scope` 就行。
 * 两处各存一份迟早会不一致（改了 shot 忘了改 scan）。
 */
export interface FruitScan {
  id: string
  shotId: string
  at: number
  fruits: Fruit[]
}

/**
 * 有没有**判出**缺陷。`null`（没判过）返回 false，但 UI 必须另外把"未判"说出来，
 * 不许用"没看出问题"糊过去。
 *
 * @param f 一颗果，或任何带 defects 字段的对象；来自 store 里当前这批 FruitScan.fruits
 * @returns true 才允许给果子标「有病」的红色态；null（没判过）一律返回 false
 */
export function hasDefects(f: { defects: FruitDefect[] | null }): boolean {
  return f.defects !== null && f.defects.length > 0
}

// 消费方：defectsLabel 与 pages/result、pages/v2-browse 的缺陷文案
export const DEFECT_NAME: Record<FruitDefect, string> = {
  alternaria: '黑斑病',
  anthracnose: '炭疽病',
  bacterial_blight: '细菌性枯萎病',
  cercospora: '褐斑病',
}

/**
 * 缺陷的展示文案。**只此一份**——结果页和单株页共用。
 *
 * ⚠️ 三种状态必须分开说，尤其 `null` 不许糊成"正常"：
 *   null  → 「未判缺陷」  这个识别器没这个能力
 *   []    → 「没看出问题」判过了，没发现
 *   [...] → 具体缺陷名
 *
 * @param defects 取自 DetectedFruit.defects；null = 这个识别器不判缺陷
 * @returns 三种文案之一，pages/result 直接把果子行的副标题拼出来
 */
export function defectsLabel(defects: FruitDefect[] | null): string {
  if (defects === null) return '未判缺陷'
  if (defects.length === 0) return '没看出问题'
  return defects.map((d) => DEFECT_NAME[d]).join('、')
}

// 消费方：pages/result 显示「照片左上」这类方位（画面方位，不是树上真方位）
export const POS_NAME: Record<PosHint, string> = {
  tl: '左上',
  tc: '上中',
  tr: '右上',
  ml: '左中',
  mc: '正中',
  mr: '右中',
  bl: '左下',
  bc: '下中',
  br: '右下',
}

/**
 * 由归一化检测框算出画面九宫格位置。
 *
 * @param box 归一化框（0~1）。来自检测器输出的 DetectedFruit.box，
 *   经 services/backend/to-store-shape.ts 或 store/index.ts 落库前算出并随果保存
 * @returns 'tl' … 'br' 之一，配合 POS_NAME 出中文；算的是画面方位，不是树上真方位
 */
export function posFromBox(box: { x: number; y: number; w: number; h: number }): PosHint {
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  const col = cx < 1 / 3 ? 0 : cx < 2 / 3 ? 1 : 2
  const row = cy < 1 / 3 ? 0 : cy < 2 / 3 ? 1 : 2
  const cols = ['l', 'c', 'r'] as const
  const rows = ['t', 'm', 'b'] as const
  return `${rows[row]}${cols[col]}` as PosHint
}

export interface ScanSummary {
  total: number
  byStage: Partial<Record<StageId, number>>
  byDefect: Record<FruitDefect, number>
  /** 建议采收的果号（到了成熟期） */
  harvestReady: number[]
  /** 需要处理的果号（有缺陷：要摘、要疏、要单独打药） */
  needAction: number[]
  /**
   * 多数果处于哪个期。**打平就返回 null**，因为那时候"这棵树是什么期"
   * 这个问题本身没有答案，UI 要如实说"成熟度不一致"。
   */
  dominantStage: StageId | null
  /**
   * 这批**判过缺陷没有**。
   *
   * ⚠️ `false` = 识别器没这个能力（每颗果的 defects 都是 null）。
   * 这时候 UI **不许拿 `needAction.length === 0` 当"都没事"说**——
   * 那是"没看过"，不是"看过了没问题"。
   */
  defectAssessed: boolean
}

/**
 * 一批果子在界面上"叫什么"。**只此一份**。
 *
 * ⚠️ 不能用"期别是否为 null"判断：近景那条期别是 null 却**有结论**（结论是病名）。
 *    判据是 `defectAssessed`，**不是看 mode** —— mode 只说明点了哪个按钮，
 *    判没判过是数据说了算。
 */
export interface ScanHeadline {
  kind: 'stage' | 'disease' | 'none'
  /** kind === 'stage' 时用它 */
  stage: StageId | null
  /** kind === 'disease' 时的病名（如"黑斑病"、"没看出问题"） */
  disease: string | null
  /** 病名是"有病"还是"没看出问题"。kind !== 'disease' 时为 false */
  bad: boolean
}

/**
 * 一批果在界面上"叫什么"的结论。
 *
 * @param fruits 同一张照片里检出的全部果（FruitScan.fruits）
 * @returns { kind, stage, disease, bad }；pages/v2-browse 据此决定卡片标题显示期别、
 *   病名还是"暂无结论"
 */
export function scanHeadline(fruits: Fruit[]): ScanHeadline {
  const sum = summarize(fruits)
  if (sum.defectAssessed) {
    const names = [...new Set(fruits.flatMap((f) => f.defects ?? []))]
    return {
      kind: 'disease',
      stage: null,
      disease: names.length ? names.map((d) => DEFECT_NAME[d]).join('、') : '没看出问题',
      bad: names.length > 0,
    }
  }
  if (sum.dominantStage) return { kind: 'stage', stage: sum.dominantStage, disease: null, bad: false }
  return { kind: 'none', stage: null, disease: null, bad: false }
}

/**
 * 把一批果汇总成结果页要的数字。
 *
 * @param fruits 同一张照片检出的全部果；来自 store 当前的 scan，
 *   或 services/backend/to-store-shape.ts 从后端补录转出来的那批
 * @returns 总数、期别/缺陷分布、可采收与需处理果号、多数果期别、是否判过缺陷；
 *   pages/result 与 store/index.ts 都用它出结论
 */
export function summarize(fruits: Fruit[]): ScanSummary {
  const byStage: Partial<Record<StageId, number>> = {}
  const byDefect: Record<FruitDefect, number> = {
    alternaria: 0,
    anthracnose: 0,
    bacterial_blight: 0,
    cercospora: 0,
  }
  const harvestReady: number[] = []
  const needAction: number[] = []

  for (const f of fruits) {
    // ⚠️ null 的期别/大小**不计入统计**：近景那张本来就没有期别，
    // 把它算进 byStage 会污染"多数果的期别"这个结论。
    if (f.stage !== null) byStage[f.stage] = (byStage[f.stage] ?? 0) + 1
    // defects === null 表示这个识别器不判缺陷 —— 那就一个都不计，
    // 但**也不能因此说"没有缺陷"**：ScanSummary 里另有一个 defectAssessed 标记
    if (f.defects) {
      for (const d of f.defects) byDefect[d] += 1
      if (f.defects.length > 0) needAction.push(f.index)
    }
    if (f.stage === 'ripe') harvestReady.push(f.index)
  }

  const defectAssessed = fruits.some((f) => f.defects !== null)

  let dominantStage: StageId | null = null
  let best = 0
  let tie = false
  for (const [k, v] of Object.entries(byStage) as [StageId, number][]) {
    if (v > best) {
      best = v
      dominantStage = k
      tie = false
    } else if (v === best) {
      tie = true
    }
  }

  return {
    total: fruits.length,
    byStage,
    byDefect,
    harvestReady: harvestReady.sort((a, b) => a - b),
    needAction: needAction.sort((a, b) => a - b),
    dominantStage: tie ? null : dominantStage,
    defectAssessed,
  }
}

/**
 * 产量预估。**只给计数和分级，不给公斤数。**
 *
 * 为什么不算重量：算重量要单果重，而单果重我们没有任何依据（既没有称过，
 * 也没有按品种的单果重资料）。给个"约 XX 斤"看着专业，实际是编的。
 * 等 M1 采到实测单果重再补这一块。
 */
export interface YieldEstimate {
  total: number
  /** 为什么没有重量 */
  note: string
}

/**
 * @param fruits 一批果
 * @returns 只有 total 与一句"为什么不给重量"；当前仓库内暂无调用点
 */
export function yieldEstimate(fruits: Fruit[]): YieldEstimate {
  // ⚠️ 不再提「大小分级」：我们没有大小模型，那个维度永远是"未判"——
  //    写进产量估算就是拿一个不存在的结论撑场面。
  return {
    total: fruits.length,
    note: '只给个数。要算重量得有单果重，现在没有依据。',
  }
}
