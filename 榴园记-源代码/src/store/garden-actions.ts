/**
 * 建园引导的保存动作。
 *
 * ⚠️ 它改的是登录时自动建好的那个园子（「我的果园」），不是新建一个 ——
 *  后端保证账号任何时候都有园子和根 plot，页面才不用到处处理"还没园子"。
 * ⚠️ 不传的字段后端不动，只填名字不会把坐标抹掉。
 */
import { HAS_BACKEND } from '@/services/backend/config'
import { createScope, updateScope } from '@/services/backend/entities'

import { dropPlaceholderBlock, setPlotCoords, store } from './index'
import { plotMeta } from './backend'

/**
 * 面积规范化：`12.5` → `12.500`。
 *
 * 后端 `Dec3` 要求正好 3 位小数，但没人会手打 `12.500`，所以前端补零。
 * 验的是用户实际打的（1~3 位都行）。不合法返回 `null` 而不是 0 ——
 * "填得不对"和"面积是 0"是两件事。
 *
 * @param raw 用户在面积输入框里打的原文，来自建园引导 / 区域编辑
 * @returns 补零到 3 位的字符串（12.5 → 12.500）；不合法返回 null
 */
export function normalizeArea(raw: string): string | null {
  const t = raw.trim()
  if (!/^\d{1,9}(\.\d{1,3})?$/.test(t) || Number(t) <= 0) return null
  // `toFixed(3)` 会四舍五入 —— 4 位小数上面已经挡掉了
  return Number(t).toFixed(3)
}

export interface SaveGardenResult {
  ok: boolean
  message?: string
  hint?: string
}

// 链路：建园页传入园名/备注/坐标/品种/面积/区域数组 → 本函数补三位小数面积
// → PUT /api/v1/scopes/:id，再逐个 POST /api/v1/scopes（kind=block）
// → 响应的 block id 写进 store.blocks 并清掉占位片区 → 果园页从 store.blocks 读

/**
 * 保存建园引导里填的内容（改的是登录时自动建好的那个园子）。
 *
 * @param input 园名（必填）、备注、坐标、品种、面积（字符串）、区域划分数组；全来自建园页表单
 * @returns { ok:true } 或 { ok:false, message, hint }，失败话术直接给用户看
 * @sideEffect 有后端时先 PUT /scopes/:id 再 POST /scopes 建片区，成功后才改内存
 */
export async function saveGarden(input: {
  name: string
  note?: string
  lat?: number | null
  lon?: number | null
  /**
   * 主栽品种。
   *
   * ⚠️ **`scopes.cultivar` 任何层级都能写**（只有长度 ≤80 的约束）——
   *    所以根 plot 能直接存品种，不用另建一张表。
   */
  cultivar?: string | null
  /**
  * ⚠️ `area_mu` 只允许 plot / block 写（`scopes_area_kind` 约束）。
  * ⚠️ 传字符串不传数字：`numeric(10,3)` 用 JS number 有精度问题。
   */
  areaMu?: string | null
  /**
   * 区域划分（`kind='block'`）。
   *
   * ⚠️ **2026-10-15 补上：原来只收集不落库**（`v2-garden` 里那个 `zones`
   *    数组存完就丢），于是新用户的园子**一个片区都没有** ——
   *    而建树要求"上级必须是 block"，实测新用户点「建一株」必失败。
   *    这是那条死路的**根因**，不是建株页的问题。
   *
   * ⚠️ 名字为空的条目**跳过**（不编"区域 N"存进去）。
   */
  zones?: { name: string; areaMu?: string | null }[]
}): Promise<SaveGardenResult> {
  const name = input.name.trim()
  if (name === '') return { ok: false, message: '给果园起个名字', hint: '例如「东坡石榴园」' }

  /**
   * 面积要**先校验 + 规范化**。
   *
   * ⚠️ **后端 `Dec3` 的 pattern 是 `^(0|[1-9]\d{0,8})\.\d{3}$`**
   *    —— 小数点后**必须正好 3 位**。我第一版以为"最多 3 位"，
   *    发 `12.5` 过去被拒（实测），而错误话术是通用的
   *    「填的内容有问题」，用户根本不知道该改哪个框。
   *
   * ⚠️ **但没人会手打 `12.500`** —— 所以前端补零，不把这个规矩推给用户。
   *    12.5 → 12.500，12 → 12.000。
   */
  let areaMu: string | null = null
  if (input.areaMu !== undefined && input.areaMu !== null && input.areaMu !== '') {
    const norm = normalizeArea(input.areaMu)
    if (norm === null) {
      return { ok: false, message: '面积填得不对', hint: '写数字，最多 3 位小数，例如 12.5' }
    }
    areaMu = norm
  }

  // 演示模式：只改内存
  if (!HAS_BACKEND || plotMeta.version === 0) {
    store.plot.name = name
    setPlotCoords(input.lat ?? null, input.lon ?? null)
    return { ok: true }
  }

  // ⚠️ **只把"有值"的字段传过去** —— 传 `undefined` 表示"不改这一项"，
  //    传 `null` 表示"清空它"。这两件事不一样，别弄混
  const r = await updateScope(store.plot.id, plotMeta.version, {
    label: name,
    ...(input.note !== undefined && input.note !== '' ? { note: input.note } : {}),
    ...(input.lat !== undefined && input.lat !== null ? { lat: input.lat } : {}),
    ...(input.lon !== undefined && input.lon !== null ? { lon: input.lon } : {}),
    // ⚠️ 空串 → `null`（"没填"），不是空字符串 ——
    //    空串会被后端当成一个真实的品种名存下来
    ...(input.cultivar !== undefined
      ? { cultivar: input.cultivar === null || input.cultivar === '' ? null : input.cultivar }
      : {}),
    // ⚠️ 传**补零之后**的 `areaMu`（`12.500`），不是用户打的 `12.5`
    ...(input.areaMu !== undefined ? { areaMu } : {}),
  })
  if (!r.ok) return { ok: false, message: r.message, hint: r.hint }

  // ✅ 后端成功了才改内存
  store.plot.name = name
  plotMeta.version = r.data.version
  if (input.note !== undefined) plotMeta.note = input.note === '' ? null : input.note
  if (input.cultivar !== undefined) plotMeta.cultivar = input.cultivar === '' ? null : input.cultivar
  if (input.lat !== undefined) setPlotCoords(input.lat, input.lon ?? null)

  /**
   * ⚠️ **区域划分要真的落库**。
   *
   *    原来 `v2-garden` 那个 `zones` 数组只在本页 `ref` 里转一圈就没了 ——
   *    保存返回 `ok`、用户以为存上了，**库里一个 block 都没有**。
   *    后果：建树要求"上级必须是 block"，**每个新用户点「建一株」都必失败**。
   *
   *    ⚠️ 名字为空的条目**跳过** —— 不编"区域 N"存进去。
   *    ⚠️ 有一条失败就整体失败：**不许静默降级**
   *       （只提示"部分失败"会让用户以为都存上了）。
   *    ⚠️ 用后端返回的 id 进内存，不用本地自增 —— 否则后续操作挂在假 id 上。
   */
  const wantZones = (input.zones ?? []).filter((z) => z.name.trim() !== '')
  for (const z of wantZones) {
    const a = z.areaMu === undefined || z.areaMu === null || z.areaMu === ''
      ? null
      : normalizeArea(z.areaMu)
    const zr = await createScope({
      kind: 'block',
      parentId: store.plot.id,
      label: z.name.trim(),
      ...(a !== null ? { areaMu: a } : {}),
    })
    if (!zr.ok) {
      return {
        ok: false,
        message: `区域「${z.name.trim()}」没存上：${zr.message ?? '未知原因'}`,
        hint: zr.hint,
      }
    }
    // ⚠️ `cultivar` 是必填（可为 null）—— 区域不单独指定品种，
    //    缺就是 null，**不拿园子的品种顶上**（AC16）
    store.blocks.push({
      id: zr.data.id,
      plotId: store.plot.id,
      name: z.name.trim(),
      cultivar: null,
    })
  }
  /**
   * ⚠️ 建完真片区，**把合成的占位片区去掉**。
   *    不清的话 `blocks[0]` 仍是 plot 的 id，建株必失败 ——
   *    这是"新用户建不了树"那条死路的最后一环。
   */
  dropPlaceholderBlock()
  return { ok: true }
}
