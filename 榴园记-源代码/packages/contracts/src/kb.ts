/**
 * 知识库更新包的**形状**。**唯一出处**。
 *
 * ⚠️ 放在 `contracts`（前后端共享）：**发布方（后端）和验证方（手机）必须认同一个形状**。
 *    原来这个类型只写在端上 `domain/kbVerify.ts` 里，后端要照着拼就只能"看着注释写一遍" ——
 *    那种漂移是**静默的**：端上只报一句 `bad_shape`，看不出缺了哪个字段。
 *
 * ⚠️ **一份包，不是四份**：建议、政策资讯、行情、区域观测都装在这一个包里
 *    （端上验一次签、只有一个版本号要单调递增）。拆成四份的话四个版本各自前进，
 *    "手机上现在是哪一版"和回滚立刻变成四维问题。
 *
 * ⚠️ **新增的几段都是可选的**：这样旧端（只认 `entries`）拿到新包不会崩，
 */
import type { Advice, AdviceSource } from './advice.ts'
import type { AdviceReviewState } from './adviceLint.ts'
import type { StageId } from './stages.ts'

/** 单调递增。端侧只接受**严格大于**当前版本的包 */
/** 端上自带的包版本。后端发布的 `version` 必须**严格大于**它，端上才肯换 */
export const KB_BUNDLED_VERSION = 2

/** 政策 / 资讯 */
export type NoticeKind = 'policy' | 'article'

export interface Notice {
  id: string
  kind: NoticeKind
  title: string
  /** 列表上显示的那一句 */
  summary: string
  /** 正文段落。⚠️ 后端按**空行**切好再发，端上不用管怎么分段的 */
  body: string[]
  tag: string | null
  /** 文件日期 / 发布日，YYYY-MM-DD */
  publishedOn: string
  source: AdviceSource
  reviewed: AdviceReviewState
  review?: { by: string; org: string; date: string }
  /**
   * 约几分钟读完。
   * ⚠️ **算出来的**（按字数估），不是谁填的 —— 所以端上要写"约 N 分钟"，
   *    不能写成精确值。
   */
  minutes: number
}

/** 一条行情（站里录的收购价） */
export interface MarketItem {
  variety: string
  grade: string | null
  /** ⚠️ 十进制字符串，不是 number：金额用浮点会漏出 3.8499999999999996 */
  price: string
  unit: string
  quotedOn: string
  /**
   * 跟上一个报价比的变化（正数=涨）。
   * ⚠️ 只有一条报价时是 `null` —— **不许填 0**："没有上一次可比"和"没涨没跌"不是一回事。
   */
  change: number | null
  sourceRef: string
}

export interface MarketSnapshot {
  /** 这批报价里最新的一天 */
  asOf: string
  items: MarketItem[]
}

/** 区域性病虫害 / 物候观测（农技站录的，不是农户自己园子里的） */
export interface RegionObservation {
  id: string
  region: string
  kind: 'pest' | 'disease' | 'phenology' | 'weather_damage'
  subject: string
  level: 'low' | 'medium' | 'high'
  observedOn: string
  stages: StageId[]
  detail: string
  sourceRef: string
}

export interface KbPackage {
  /** 单调递增。端侧只接受**严格大于**当前版本的包 */
  version: number
  generatedAt: string
  /** 农事建议。⚠️ 可以是空数组（某一版只改了资讯），但**必须存在** */
  entries: Advice[]
  notices?: Notice[]
  market?: MarketSnapshot
  observations?: RegionObservation[]
}

/** 传输形状：payload 是原始 JSON 的 base64，sig 是对那些字节的 ed25519 签名（base64） */
export interface KbEnvelope {
  payload: string
  sig: string
}
