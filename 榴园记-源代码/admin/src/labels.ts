/**
 * 后台界面用的中文标签。**取值集合从 `@shiliu/contracts` 来**（那边是唯一出处），
 * 这里只负责"显示成什么字"。
 *
 * ⚠️ 用 `satisfies Record<...>` 而不是普通对象：词表里**加了新值而这里忘了配中文**时，
 *    类型检查会红。不写这个约束的话，界面上会显示成空白或英文 key，而且要等到
 *    有人真去选那一项才发现。
 */
import { ADVICE_KINDS, SOURCE_TYPES, STAGES, type AdviceKind, type SourceType } from '@shiliu/contracts'

/** 表单里用的全称（带解释），让选的人知道每一项是什么意思 */
export const ADVICE_KIND_LABELS = {
  operation: '作业（该干什么）',
  warning: '预警（防什么）',
  input: '投入品（用什么）',
} satisfies Record<AdviceKind, string>

/** 表格里用的短标签。⚠️ 全称在 13px 的格子会折成两行，行高就废了 */
export const ADVICE_KIND_SHORT = {
  operation: '作业',
  warning: '预警',
  input: '投入品',
} satisfies Record<AdviceKind, string>

/** 来源类型的中文名。键集合受 satisfies 约束，缺一个类型编译就红 */
export const SOURCE_TYPE_LABELS = {
  institute: '科研院所 / 农技推广',
  paper: '论文 / 期刊',
  manual: '手册 / 栽培资料',
  expert: '本地专家',
} satisfies Record<SourceType, string>

/** 期别选项。**顺序和名字都来自词表**，不在这里排一遍 */
export const STAGE_OPTIONS = STAGES.map((s) => ({ id: s.id, short: s.short, full: s.name }))

/** 表单里"能选哪些"的 id 列表，直接引词表，不在后台重排 */
export const ADVICE_KIND_IDS = ADVICE_KINDS
export const SOURCE_TYPE_IDS = SOURCE_TYPES

const shortOf = (id: string): string => STAGE_OPTIONS.find((s) => s.id === id)?.short ?? id

/**
 * 表格里的期别：只显示前 `max` 个，多的折成 `+N`。
 * ⚠️ 不折的话一条跨四期的建议会把那一列撑爆，而列宽是固定的 —— 结果就是
 *    整行被撑高（实测：来源列把整表撑到 2900px 就是这么来的）。
 */
/**
 * 表格里的期别短标签。
 * @param stages content.stages（后端是数组，可空）；来自 ContentView/ObservationsView 的 row
 * @param max 表格里最多显示几个，观测表传 9，内容表用默认 2
 * @returns 一段可直出的文本；null/空数组给全角破折号，超出的折成 "+N"
 */
export function stageText(stages: string[] | null, max = 2): string {
  if (stages === null || stages.length === 0) return '—'
  const shorts = stages.map(shortOf)
  if (shorts.length <= max) return shorts.join('、')
  return `${shorts.slice(0, max).join('、')} +${shorts.length - max}`
}

/** 完整期别名，给 `title` 用（鼠标悬停看全） */
/**
 * 期别全称，只给单元格的 title（悬停提示）用。
 * @param stages 同上，来自行数据的 stages
 * @returns 用"、"连起来的一句话；null 给"没有期别"
 */
export function stageNames(stages: string[] | null): string {
  if (stages === null || stages.length === 0) return '没有期别'
  return stages.map((id) => STAGE_OPTIONS.find((s) => s.id === id)?.full ?? id).join('、')
}
