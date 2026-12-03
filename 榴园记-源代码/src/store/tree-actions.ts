/**
 * 建树的写操作。三条规矩：
 * ① **先写后端、成功了再改内存** —— 反过来时请求失败界面已经显示"建好了"，
 *    甚至已经返回上一页，而后端根本没有这株树。
 * ② 本地重名校验留着（少一次往返、话术更贴上下文），但**唯一性靠后端索引** ——
 *    并发时本地那句 `some()` 挡不住。
 * ③ 品种缺就是 null，不拿片区品种顶上（AC16）。当前页面强制要选，
 *    所以走不到那条路，留着是以后放开用。
 */
import { createScope, updateScope } from '@/services/backend/entities'

/** 界面上那三个健康选项。**只在建树页和详情页各引用一次**，不各写一份 */
export type HealthLabel = '健康' | '一般' | '需关注'

/**
 * 界面中文 → 后端词表。
 * ⚠️ 映射**只此一处**：界面上说「一般」，后端只认 `unknown` ——
 *    两处各写一份的话，改一处就会漂。
 * ⚠️ 「一般」映射成 `unknown`（**不是 `normal`**）：
 *    用户没明确说好，就不能替他记成"健康"。
 */
/**
 * @param label 界面上选的中文（「健康/一般/需关注」），来自建树页与详情页
 * @returns 后端词表；null/undefined 一律返回 null（"没说"不等于"健康"）
 */
export function healthToBackend(label: HealthLabel | null | undefined): 'normal' | 'needs_attention' | 'unknown' | null {
  if (label === null || label === undefined) return null
  if (label === '健康') return 'normal'
  if (label === '需关注') return 'needs_attention'
  return 'unknown'
}

/** 后端词表 → 界面中文。详情页回填用 */
/**
 * @param v 后端 reportedHealth 字段，来自 /scopes 返回
 * @returns 界面中文；认不出或 null 返回 null，详情页据此不显示健康项
 */
export function healthFromBackend(v: string | null): HealthLabel | null {
  if (v === 'normal') return '健康'
  if (v === 'needs_attention') return '需关注'
  if (v === 'unknown') return '一般'
  return null
}

import { addTree, setCurrentTree, store, updateTree } from './index'
import { setTreeVersion, treeVersionOf } from './backend'
import { canWriteBackend } from '@/store/backend'

export interface SaveTreeResult {
  ok: boolean
  /** 成功时给 store 里那株树的 id（后端 id） */
  treeId?: string
  message?: string
  hint?: string
}

// 链路：v2-tree-create 传入编号/品种/片区/词条/健康 → 本函数补后端词表与 idOverride
// → POST /api/v1/scopes（kind=tree）→ 响应 id 写进 store.trees 并设为当前树
// → 果园页与拍照页从 store.trees 读

/**
 * 建一株树：先写后端，成功了才改内存。
 *
 * @param input 编号、品种、所属片区、种植时间、词条、健康；全来自建株页表单
 * @returns { ok:true, treeId }（后端 id）或 { ok:false, message, hint }
 * @sideEffect 没后端时只落内存；有后端时 POST /scopes 并把后端 id 写进 store
 */
export async function saveTree(input: {
  label: string
  cultivar: string | null
  blockId: string
  /** 种植时间，`YYYY-MM` 或 `YYYY-MM-DD`。空 = 没填 */
  plantedOn?: string | null
  /** 描述词条。⚠️ 空数组 = 没选，不是 null（后端是 `text[]`） */
  traits?: string[]
  /** 健康状态。⚠️ 界面说的是「健康/一般/需关注」，映射在这一层做 */
  health?: HealthLabel | null
}): Promise<SaveTreeResult> {
  const label = input.label.trim()
  if (label === '') return { ok: false, message: '要给这株树起个编号' }

  // ⚠️ 本地的重名校验（后端也有唯一索引，但这条能省一次往返）
  if (store.trees.some((t) => t.blockId === input.blockId && t.label === label)) {
    return { ok: false, message: `这片地已经有一株叫「${label}」的`, hint: '换个编号' }
  }

  // 演示模式：只落内存
  if (!canWriteBackend()) {
    const t = addTree({
      label,
      cultivar: input.cultivar,
      blockId: input.blockId,
      traits: input.traits ?? [],
      reportedHealth: healthToBackend(input.health),
    })
    setCurrentTree(t.id)
    return { ok: true, treeId: t.id }
  }

  const r = await createScope({
    kind: 'tree',
    parentId: input.blockId,
    label,
    // ⚠️ 缺就是 null（AC16）—— 不拿片区品种顶上
    cultivar: input.cultivar,
    // ⚠️ 有词条才传；没有就不传（后端缺省是 `[]`，传空数组也是 `[]`，等价但少一个键）
    ...(input.traits !== undefined && input.traits.length > 0 ? { traits: input.traits } : {}),
    ...(healthToBackend(input.health) !== null ? { reportedHealth: healthToBackend(input.health) } : {}),
    ...(input.plantedOn !== undefined && input.plantedOn !== null && input.plantedOn !== ''
      ? { plantedOn: input.plantedOn }
      : {}),
  })
  if (!r.ok) {
    return { ok: false, message: r.message, hint: r.hint }
  }

  // ✅ 后端成功了才改内存。**用后端的 id**，不用 `nextId`
  const t = addTree({
    label,
    cultivar: input.cultivar,
    blockId: input.blockId,
    idOverride: r.data.id,
    traits: input.traits ?? [],
    reportedHealth: healthToBackend(input.health),
  })
  setCurrentTree(t.id)
  return { ok: true, treeId: t.id }
}

/**
 * 改一株树的信息（写后端）。
 *
 * ⚠️ **原来详情弹窗只调了内存里的 `updateTree`** —— 改完提示"改好了"，
 *    一刷新全回来了。这条补上后端写入，并且**先写后端、成功了才改内存**
 *    （跟 `saveTree` 同一个口径：请求失败时界面不能显示成功）。
 *
 * ⚠️ 需要 `version` 做乐观锁：调之前先 `loadFromBackend` 拉到的版本存在 store 里。
 *    拿不到版本就报错（**不猜一个 version 发过去** —— 那会静默覆盖别人的修改）。
 */
/**
 * 改一株树的信息（详情弹窗），需要版本号做乐观锁。
 *
 * @param input 树 id + 要改的字段；版本号从 treeVersionOf 取，不猜
 * @returns { ok:true, treeId } 或 { ok:false, message, hint }
 * @sideEffect PUT /scopes/:id，成功后更新内存与版本号；没后端时只落内存
 */
export async function saveTreeDetail(input: {
  id: string
  label: string
  cultivar: string | null
  plantedAt?: string | null
  note?: string
  traits?: string[]
  health?: HealthLabel | null
}): Promise<SaveTreeResult> {
  const label = input.label.trim()
  if (label === '') return { ok: false, message: '编号不能是空的' }
  const t = store.trees.find((x) => x.id === input.id)
  if (t === undefined) return { ok: false, message: '找不到这株树' }

  // 演示模式：只落内存
  if (!canWriteBackend()) {
    applyLocal()
    return { ok: true, treeId: input.id }
  }

  const version = treeVersionOf(input.id)
  if (version === null) {
    return { ok: false, message: '这株树还是本地状态', hint: '下拉刷新一下再改' }
  }
  const r = await updateScope(input.id, version, {
    label,
    cultivar: input.cultivar,
    note: input.note ?? null,
    ...(input.traits !== undefined ? { traits: input.traits } : {}),
    ...(healthToBackend(input.health) !== null ? { reportedHealth: healthToBackend(input.health) } : {}),
  })
  if (!r.ok) return { ok: false, message: r.message, hint: r.hint }

  applyLocal()
  setTreeVersion(input.id, r.data.version)
  return { ok: true, treeId: input.id }

  function applyLocal(): void {
    updateTree({
      id: input.id,
      label,
      cultivar: input.cultivar,
      ...(input.plantedAt !== undefined ? { plantedAt: input.plantedAt } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.traits !== undefined ? { traits: input.traits } : {}),
      ...(input.health !== undefined ? { reportedHealth: healthToBackend(input.health) } : {}),
    })
  }
}
