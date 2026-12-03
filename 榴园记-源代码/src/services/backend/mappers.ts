/**
 * 后端 DTO ↔ store 形状的映射。**只此一处**。
 *
 * ⚠️ 有这一层才不用改 27 个页面：它们吃的是 `store` 的形状，直接灌后端 DTO
 *    会让改动面从 3 个文件变成 27 个。代价是多一层。
 * ⚠️ 映射要如实：后端没有的字段给 null、**不编默认值**（不许拿园区品种顶上）。
 *    日期在这里转一次（后端给 `YYYY-MM-DD`，store 要毫秒时间戳），
 *    别让每个页面各转一遍 —— 各转一遍就会有时区差异。
 *
 * 消费方：store/backend.ts（启动回填）、store/operation-actions.ts（写回后端）
 */
import type { OperationRecord } from '@/domain/operation'
import type { OperationKind } from '@/domain/operation'
import type { Scope } from '@/domain/scope'
import type { TreeRecord } from '@/domain/plot'

import type { OperationDto, ScopeDto } from './entities'

/**
 * `YYYY-MM-DD` → 当天 **本地** 中午的毫秒时间戳。
 *
 * ⚠️ **中午而不是零点**：零点的话，用户在东八区看到的"3 月 1 日"
 *    在 UTC 是 2 月 28 日 16 点 —— 跨时区展示会差一天。
 *    取当天正午，任何 ±12 小时内的时区都会落在同一天。
 *
 * ⚠️ **不能用 `new Date('2026-03-01')`** —— 那按 **UTC** 解析，
 *    在东八区会变成 3 月 1 日 08:00，看起来对，但西半球就错一天。
 */
/**
 * @param date 后端给的 YYYY-MM-DD 字符串（如农事记录的 occurredOn）
 * @returns 当天本地正午的毫秒时间戳，store 里的记录统一用毫秒；格式不合规则回退当前时刻
 */
export function dateOnlyToMs(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!m) return Date.now()
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0).getTime()
}

/** 毫秒时间戳 → `YYYY-MM-DD`（**本地**日期） */
/**
 * @param ms 毫秒时间戳，来自 store 里的记录或页面选中的日期
 * @returns 本地日期 YYYY-MM-DD，用来拼写请求体（后端只收这一天）
 */
export function msToDateOnly(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const mo = String(d.getMonth() + 1).padStart(2, '0')
  const da = String(d.getDate()).padStart(2, '0')
  return `${y}-${mo}-${da}`
}

/**
 * 后端的 scope → store 的 `Scope`。
 *
 * ⚠️ store 的 `Scope` 是**判别的联合**（`{level:'plot'|'block'|'tree', id}`），
 *    而后端的 `kind` 有四种（多一个 `fruit`）。
 *    `fruit` 在 store 里**没有对应** —— 它不是长期实体（规格 02 §1），
 *    所以映射不出来的返回 `null`，**不硬塞成 tree**。
 */
/**
 * @param dto 后端 scope 实体，来自 /scopes 或单条返回
 * @returns store 的 Scope（plot/block/tree）；fruit 等映射不出来的返回 null，不硬塞成 tree
 */
export function scopeOf(dto: ScopeDto): Scope | null {
  switch (dto.kind) {
    case 'plot':
      return { level: 'plot', id: dto.id }
    case 'block':
      return { level: 'block', id: dto.id }
    case 'tree':
      return { level: 'tree', id: dto.id }
    default:
      // ⚠️ `fruit` 等：**返回 null 而不是猜一个**。
      //    猜成 tree 的话，挂果实的记录会显示成一棵不存在的树
      return null
  }
}

/** 后端的 scope → store 的 `TreeRecord`（只有 tree 能转） */
/**
 * @param dto 后端 scope 实体；只有 kind=tree 且 parentId 非空才转得出来
 * @returns store 的 TreeRecord，缺的字段如实给 null；store/backend.ts 用它铺树列表
 */
export function treeOf(dto: ScopeDto): TreeRecord | null {
  if (dto.kind !== 'tree' || dto.parentId === null) return null
  return {
    id: dto.id,
    blockId: dto.parentId,
    label: dto.label,
    // ⚠️ **缺就是 null**，不拿片区品种顶上（AC16 明禁）
    cultivar: dto.cultivar,
    // ⚠️ 后端的 `traits` 一直是 `string[]`（空就是 `[]`），不转成 null
    traits: dto.traits,
    // ⚠️ 后端的词表可能以后加值 —— 认不出的当"没说"，**不猜**
    reportedHealth: HEALTH_FROM_BACKEND[dto.reportedHealth ?? ''] ?? null,
  }
}

/** 后端健康状态词表 → 本地。**只此一处**，界面上的中文在 `HEALTH_LABEL` 里 */
const HEALTH_FROM_BACKEND: Record<string, 'normal' | 'needs_attention' | 'unknown'> = {
  normal: 'normal',
  needs_attention: 'needs_attention',
  unknown: 'unknown',
}

/**
 * store 的 `OperationKind` ←→ 后端的 kind 词表。
 *
 * ⚠️ 两边的词**不完全一样**，键必须写前端那一套（`domain/operation.ts` 的 OperationKind）：
 *    前端叫 `bagging` / `thinning`，后端（DB CHECK）叫 `bag` / `thin_fruit`。
 *    原来这张表的键写成了后端的名字，于是"套袋/疏果"在 `opKindToBackend` 里查不到，
 *    全部落成 `other`——**记一笔显示成"其他"，而且不报错**（类型是 Record<string,string> 抓不到）。
 *    现在把类型收紧成 `Record<OperationKind, string>`，少一个键 TS 直接报错。
 */
const OP_KIND_TO_BACKEND: Record<OperationKind, string> = {
  irrigation: 'irrigation',
  spray: 'spray',
  fertilize: 'fertilize',
  prune: 'prune',
  weed: 'weed',
  bagging: 'bag',
  thinning: 'thin_fruit',
  custom: 'other',
}


/** 后端 kind → store 的 `OperationKind`。**反着来也只有一个出处** */
/**
 * @param kind 后端的 kind 词表（bag / thin_fruit / other …），来自农事记录 DTO
 * @returns 前端的 OperationKind；认不出的映射成 custom，记录不丢
 */
export function opKindFromBackend(kind: string): OperationKind {
  for (const [front, back] of Object.entries(OP_KIND_TO_BACKEND)) {
    if (back === kind) return front as OperationKind
  }
  // ⚠️ 认不出的**映射成 custom**，不丢信息（记录还在，只是显示成"其他"）。
  //    直接丢的话，用户会看到"有一条农事不见了"
  return 'custom'
}

/**
 * @param kind 前端词表的类别，来自"记一笔"界面选中的那一项
 * @returns 后端 DB CHECK 认的字符串，拼进写请求体
 */
export function opKindToBackend(kind: OperationKind): string {
  return OP_KIND_TO_BACKEND[kind]
}

/** 后端 operation → store 的 `OperationRecord` */
/**
 * @param dto 后端农事记录；occurredOn 是 YYYY-MM-DD
 * @param scope 这条记录挂在哪一层，由调用方先算好（通常 scopeOf 的结果）
 * @returns store 的 OperationRecord，日期已转成毫秒；store/backend.ts 回填列表用
 */
export function operationOf(dto: OperationDto, scope: Scope): OperationRecord {
  const kind = opKindFromBackend(dto.kind)
  return {
    id: dto.id,
    scope,
    kind,
    // ⚠️ `customLabel` 只有 `kind === 'other'` 才有值（后端有 CHECK 保证）。
    //    非 custom 的时候给 null，**不拿 kind 的中文名顶上**
    label: kind === 'custom' ? dto.customLabel : null,
    at: dateOnlyToMs(dto.occurredOn),
    note: dto.note ?? undefined,
  } as OperationRecord
}

/** store 的 `Scope` → 后端要的 `scopeId`。**直接就是 id**，这里只是个显式的转换点 */
/**
 * @param scope store 的 Scope
 * @returns 后端要的 scopeId（就是 id）；显式转换点，别在页面里手写 .id
 */
export function scopeIdOf(scope: Scope): string {
  return scope.id
}
