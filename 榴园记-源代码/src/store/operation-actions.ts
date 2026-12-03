/**
 * 农事的写操作。分出来是为了不动 `store/index.ts` 那 700 行 ——
 * 那边管形状和演示模式，这边管"真的写到后端"。
 *
 * 三条规矩：① **先写后端、成功了再改内存**（反过来时请求失败界面已经显示"记好了"，
 * 而记录根本没进后端）；② 失败要说清是哪一类（连不上 / 没登录 / 校验不过），
 * 三类的话术和下一步都不一样；③ **不知道后端 id 时不许假装成功** ——
 * 演示模式下没有 `backendFarmId`，调用方先用 `canWriteBackend()` 判断。
 */
import { createOperation, type OperationInput } from '@/services/backend/entities'
import { msToDateOnly, opKindToBackend } from '@/services/backend/mappers'
import { CUSTOM_LABEL_MAX, type OperationKind } from '@/domain/operation'
import type { Scope } from '@/domain/scope'

import { addOperation, store } from './index'
import { canWriteBackend } from '@/store/backend'

export interface SaveResult {
  ok: boolean
  /** 失败时给用户看的话术。**直接来自后端**，不重编 */
  message?: string
  hint?: string
}

/** 能不能写到后端。**演示模式下不能** */
// 链路：OpSheet/果园页传入 kind+scope+daysAgo → 本函数补 occurredOn（本地日期）与
// 后端词表（opKindToBackend）、截断自定义名 → POST /api/v1/operations
// → 响应 entity.id 写进 store.operations → v2-orchard 时间线与风险判断读它

/**
 * 记一笔农事。
 *
 * ⚠️ **顺序是"先后端、后内存"**，不是反过来。
 *
 * @param input 类别、作用域、at 或 daysAgo、自定义名、备注；来自"记一笔"面板
 * @returns { ok:true } 或 { ok:false, message, hint }，失败话术原样来自后端
 * @sideEffect 没后端时只落内存；有后端时 POST /operations，成功后用后端 id 写进 store
 */
export async function saveOperation(input: {
  kind: OperationKind
  scope: Scope
  /** 补记用：几天前干的 */
  daysAgo?: number
  at?: number
  label?: string
  note?: string
}): Promise<SaveResult> {
  // ⚠️ 自定义农事必须写名字 —— 这条**本地也要校验**：
  //    等后端报错会让用户白等一次往返，而且后端的话术没有前端上下文
  const label = (input.label ?? '').trim()
  if (input.kind === 'custom' && label === '') {
    return { ok: false, message: '自定义农事要写个名字', hint: '没有名字的"其他"以后看不懂' }
  }

  // 演示模式：直接落内存（原来的行为）
  if (!canWriteBackend()) {
    addOperation({
      kind: input.kind,
      scope: input.scope,
      ...(input.daysAgo !== undefined ? { daysAgo: input.daysAgo } : {}),
      ...(input.at !== undefined ? { at: input.at } : {}),
      ...(input.kind === 'custom' ? { label } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
    })
    return { ok: true }
  }

  const at = input.at ?? Date.now() - (input.daysAgo ?? 0) * 86_400_000
  const body: OperationInput = {
    scopeId: input.scope.id,
    kind: opKindToBackend(input.kind),
    // ⚠️ 日期用**本地**日期（`msToDateOnly`），不是 UTC ——
    //    用 UTC 的话，东八区晚上 8 点之后记的"今天"会变成明天
    occurredOn: msToDateOnly(at),
    // ⚠️ 后端只认 `kind='other'` 才带自定义名，而且 ≤12 字。
    //    两边都是 12（`domain/operation.ts` 的 `CUSTOM_LABEL_MAX`
    //    和迁移 003 的 CHECK）—— **核过，不是猜的**。
    //    这里再用 `CUSTOM_LABEL_MAX` 截一次，是为了"必然失败的请求不发出去"
    ...(input.kind === 'custom' ? { customLabel: label.slice(0, CUSTOM_LABEL_MAX) } : {}),
    ...(input.note !== undefined && input.note !== '' ? { note: input.note } : {}),
  }

  const r = await createOperation(body)
  if (!r.ok) {
    // ⚠️ **失败就失败** —— 不动内存，界面不该显示这笔记录
    return { ok: false, message: r.message, hint: r.hint }
  }

  // ✅ 后端写成功了，**现在**才改内存。
  //    用后端返回的 id（不是本地 `nextId`）—— 两套 id 会打架
  addOperation({
    kind: input.kind,
    scope: input.scope,
    at,
    ...(input.kind === 'custom' ? { label } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    // ⚠️ 传后端 id，覆盖 `nextId` 生成的那个
    idOverride: r.data.entity.id,
  })
  return { ok: true }
}

/**
 * 当前作用域能不能写。
 * ⚠️ **演示模式下也能写**（走内存），所以这里返回 true ——
 *    与 `canWriteBackend` 区分开：那个问的是"能不能写后端"。
 */
/**
 * @returns 当前作用域能不能写（只看有没有选中片区）。
 *   ⚠️ 跟 canWriteBackend 是两件事：演示模式下这里也返回 true（走内存）
 */
export function currentScopeWritable(): boolean {
  return store.currentBlockId !== ''
}
