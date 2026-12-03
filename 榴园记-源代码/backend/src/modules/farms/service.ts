/**
 * 果园/片区/树（统称 scope）。AC16 的主场。
 *
 * ⚠️ AC16 原文：
 *   > plant 月份、缺坐标、只有 lat、GCJ 未转换、空品种
 *   > → 月精度保留；缺值 null；半坐标拒绝；**不拿园区默认品种/坐标补用户数据**
 *
 * 最后一句是关键：**缺就是缺**。
 * 片区的品种是"净皮甜"，不代表这一株也是 —— 同一片区可能混栽（规格 02 §2.1 第 4 条）。
 */
import type { Pool, PoolClient } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import { runMutation } from '../../shared/mutation.ts'
import { replaceEntity } from '../../shared/replace.ts'

export type ScopeKind = 'plot' | 'block' | 'tree'

/** 地块（园子/片区/树）的对外形状，`GET /scopes` 的 `data.items[]` 就是它。 */
export interface ScopeRow {
  id: string
  kind: string
  parentId: string | null
  label: string
  /** ⚠️ null = 没说。**不许拿片区的顶上** */
  cultivar: string | null
  lat: number | null
  lon: number | null
  areaMu: string | null
  /** 备注。⚠️ 建园引导里用户填的那个「备注」存这里 */
  note: string | null
  /** `YYYY-MM-DD`。month 精度时是当月 1 日，但**展示要靠 precision 区分** */
  plantedOn: string | null
  plantingPrecision: 'day' | 'month' | null
  traits: string[]
  reportedHealth: string | null
  archived: boolean
  version: number
}

const COLS = `id, kind, parent_id, label, cultivar,
  lat::float8 AS lat, lon::float8 AS lon, area_mu::text AS area_mu, note,
  to_char(planted_on,'YYYY-MM-DD') AS planted_on, planting_precision,
  traits, reported_health, archived, version`

function toRow(r: Record<string, unknown>): ScopeRow {
  return {
    id: String(r.id), kind: String(r.kind), parentId: (r.parent_id as string | null) ?? null,
    label: String(r.label), cultivar: (r.cultivar as string | null) ?? null,
    lat: r.lat === null ? null : Number(r.lat),
    lon: r.lon === null ? null : Number(r.lon),
    areaMu: (r.area_mu as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    plantedOn: (r.planted_on as string | null) ?? null,
    plantingPrecision: (r.planting_precision as 'day' | 'month' | null) ?? null,
    traits: (r.traits as string[]) ?? [],
    reportedHealth: (r.reported_health as string | null) ?? null,
    archived: Boolean(r.archived), version: Number(r.version),
  }
}

/** 种植时间的入参：`YYYY-MM`（只知道月份）或 `YYYY-MM-DD`（知道具体哪天） */
export interface PlantedInput {
  /** `YYYY-MM-DD`（day 精度）或 `YYYY-MM`（month 精度） */
  plantedOn?: string | null
  plantingPrecision?: 'day' | 'month' | null
}

/**
 * 归一化种植日期。**month 精度落库成当月 1 日，但 precision 保留**。
 *
 * ⚠️ 规格 02 §2.1 第 4 条：不能把"只知道 3 月"展示成"3 月 1 日确切种植"。
 *    所以 precision 必须存下来，界面靠它决定显示"2020年3月"还是"2020年3月1日"。
 */
/**
 * @param input `plantedOn` + `plantingPrecision`，来自 `POST/PUT /scopes` 的请求体
 * @returns 落库用的 `date`（month 精度补成当月 1 日）与要一起存的 `precision`；
 *   调用方把两者分别写进 `scopes.planted_on`/`planting_precision`
 */
export function normalizePlantedOn(input: PlantedInput): { date: string | null; precision: 'day' | 'month' | null } {
  const raw = input.plantedOn?.trim() ?? ''
  if (raw === '') return { date: null, precision: null }

  // `YYYY-MM` → month 精度，补成 1 日
  if (/^\d{4}-\d{2}$/.test(raw)) {
    return { date: `${raw}-01`, precision: 'month' }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    // ⚠️ 客户端**明确说**是 month 精度、但给了非 1 日的日期 → 拒
    //    （数据库也有 CHECK，但报错信息更友好）
    const day = Number(raw.slice(8, 10))
    const p = input.plantingPrecision ?? 'day'
    if (p === 'month' && day !== 1) {
      throw new ApiError('VALIDATION_FAILED', {
        message: '只知道月份的话，日期请填当月 1 日',
        hint: '或者把精度改成"具体到日"',
        details: { fieldErrors: [{ path: 'plantedOn', message: 'month 精度必须是当月 1 日' }] },
      })
    }
    return { date: raw, precision: p }
  }
  throw new ApiError('VALIDATION_FAILED', {
    message: '种植时间格式不对',
    hint: '写 2020-03（只知道月份）或 2020-03-15（知道具体哪天）',
    details: { fieldErrors: [{ path: 'plantedOn', message: '要 YYYY-MM 或 YYYY-MM-DD' }] },
  })
}

/**
 * 删除前的依存检查（规格 02 §2.1 第 7/8 条）：删除前必须无活跃子 scope、
 * 无关联的业务行（**含回收站记录**），有历史时归档而不假删除；
 * `deleted_at` 只用于"空档案误建"的回收，最后一个活 block 不得删除。
 * ⚠️ "含回收站记录"最容易漏：只看活跃记录的话，删掉一条农事再删片区会成功，
 *    恢复那条农事时它的 scope 指向已删片区 —— 恢复出一条孤儿。
 */
/**
 * 是不是"唯一键冲突"（PostgreSQL 23505），而且撞的是**指定的那条约束**。
 *
 * ⚠️ 要连约束名一起判，不能只看 23505 —— 同一个表上还有别的唯一键
 *    （比如片区、树都有自己的），报错话术完全不同：
 *    说错了会让用户去改一个跟冲突无关的字段。
 */
function isUniqueViolation(e: unknown, constraint: string): boolean {
  if (typeof e !== 'object' || e === null) return false
  const err = e as { code?: unknown; constraint?: unknown }
  return err.code === '23505' && err.constraint === constraint
}

/**
 * @param c 调用方事务连接（删除接口自己开的事务）
 * @param farmId 当前用户园子
 * @param id 要删的地块
 * @returns null 表示可以删；否则是一条**给农户看的中文理由**，路由直接回 409
 */
export async function checkScopeDeletable(c: PoolClient, farmId: string, id: string): Promise<string | null> {
  const kindRow = await c.query<{ kind: string }>(`SELECT kind FROM scopes WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [farmId, id])
  const kind = kindRow.rows[0]?.kind
  // 第 7 条：园子不可删
  if (kind === 'plot') return '园子不能删除。要停用整个园子请走账号注销流程'

  // 第 7 条：有活跃子 scope
  const kids = await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM scopes WHERE farm_id=$1 AND parent_id=$2 AND deleted_at IS NULL`, [farmId, id]
  )
  const kidN = Number(kids.rows[0]?.n ?? 0)
  if (kidN > 0) return `下面还有 ${kidN} 个没删的${kind === 'block' ? '树' : '子节点'}，先处理它们`

  // 第 7 条：**含回收站**的业务行。四张表都要查
  const used = await c.query<{ n: number }>(
    `SELECT (
       (SELECT count(*) FROM operations     WHERE farm_id=$1 AND scope_id=$2) +
       (SELECT count(*) FROM ledger_entries WHERE farm_id=$1 AND scope_id=$2) +
       (SELECT count(*) FROM harvests       WHERE farm_id=$1 AND scope_id=$2) +
       (SELECT count(*) FROM tasks          WHERE farm_id=$1 AND scope_id=$2)
     )::int AS n`,
    [farmId, id]
  )
  const usedN = Number(used.rows[0]?.n ?? 0)
  if (usedN > 0) {
    return `这个地块上有 ${usedN} 条历史记录（含回收站里的）。有历史的地块请用「归档」而不是删除`
  }

  // 第 8 条：最后一个活 block 不得删除
  if (kind === 'block') {
    const blocks = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM scopes WHERE farm_id=$1 AND kind='block' AND deleted_at IS NULL`, [farmId]
    )
    if (Number(blocks.rows[0]?.n ?? 0) <= 1) {
      return '这是最后一个片区，不能删。片区是必有的那一层'
    }
  }
  return null
}

/**
 * 恢复前的检查。**规格 02 §2.1 第 8 条**：恢复时重做唯一性/父级状态检查。
 *
 * ⚠️ 父级已删/已归档时不许恢复 —— 否则恢复出一条挂在不存在分支上的记录。
 */
/**
 * @param c 调用方事务连接
 * @param farmId 当前用户园子
 * @param id 要从回收站恢复的地块
 * @returns null 表示可以恢复；否则是拒绝理由（父级已删/已归档等），路由回 409
 */
export async function checkScopeRestorable(c: PoolClient, farmId: string, id: string): Promise<string | null> {
  const r = await c.query<{ parent_id: string | null; kind: string }>(
    `SELECT parent_id, kind FROM scopes WHERE farm_id=$1 AND id=$2`, [farmId, id]
  )
  const row = r.rows[0]
  if (!row) return '找不到这个地块'
  if (row.parent_id === null) return '园子不能恢复（它本来就不该被删）'

  const p = await c.query<{ deleted: boolean; archived: boolean }>(
    `SELECT (deleted_at IS NOT NULL) AS deleted, archived FROM scopes WHERE farm_id=$1 AND id=$2`, [farmId, row.parent_id]
  )
  const parent = p.rows[0]
  if (!parent) return '上级地块已经不在了'
  if (parent.deleted) return '上级地块已被删除，先恢复上级'
  if (parent.archived) return '上级地块已归档，先解除归档'
  return null
}

/**
 * @param deps.pool 数据库连接池，`buildApp()` 传
 * @param deps.today 注入"今天"（YYYY-MM-DD，默认东八区），用来挡未来种植时间
 */
export interface ScopeDeps {
  pool: Pool
  today?: () => string
}

/**
 * 地块（园子/片区/树）的增改查。路由在 `routes-ledger.ts`（`/scopes`、`/trash`），
 * 前端走 `src/services/backend/entities.ts` 的 `listScopes`/`createScope`/`updateScope`。
 */
export class ScopeService {
  private readonly deps: ScopeDeps
  constructor(deps: ScopeDeps) {
    this.deps = deps
  }

  private today(): string {
    if (this.deps.today) return this.deps.today()
    return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  }

  /**
   * 改一个地块（全量替换）。
   *
   * ⚠️ **建园引导要用它** —— 用户在新手引导里填的名字/备注/坐标，
   *    要写回那个自动建好的根 plot。
   *    ⚠️ 没有这个方法的话，引导页只能"看起来保存了" ——
   *       而实际上什么都没落库（这正是它原来的状态）。
   *
   * ⚠️ **乐观锁**：`expectedVersion` 不符就 `VERSION_CONFLICT`。
   *    两台设备同时改同一块地时，不能后写的把先写的悄悄覆盖掉。
   */
  /**
   * @param ctx 园子 + 登录者 + 幂等键算出的 operationId
   * @param id 地块 id
   * @param expectedVersion 乐观锁版本，不符回 `VERSION_CONFLICT`
   * @param input 只改传了的字段（引导页只填名字时不会把坐标抹掉）
   * @returns id + 新版本，路由包成 `data`
   * @sideEffect 写 `scopes` 对应列并记变更日志
   */
  async replace(
    ctx: { farmId: string; userId: string; operationId: string },
    id: string,
    expectedVersion: number,
    input: {
      label?: string
      cultivar?: string | null
      note?: string | null
      lat?: number | null
      lon?: number | null
      areaMu?: string | null
      /** 树的描述词条（≤12 条，每条 ≤40 字）。⚠️ 只有树能写（DB 有 CHECK） */
      traits?: string[]
      /**
       * 树的健康状态。⚠️ **只有树能写**，且取值是词表
       * （`normal` / `needs_attention` / `unknown`），DB 有 CHECK 兜底。
       */
      reportedHealth?: string | null
    }
  ): Promise<{ id: string; version: number; duplicate: boolean }> {
    const fields: { path: string; message: string }[] = []
    // ⚠️ 词表跟 `scopes_health_ck` 一致：DB 会挡，但挡了就是 500 —— 这里先给中文话术
    if (
      input.reportedHealth !== undefined &&
      input.reportedHealth !== null &&
      !['normal', 'needs_attention', 'unknown'].includes(input.reportedHealth)
    ) {
      fields.push({ path: 'reportedHealth', message: '健康状态只有 正常 / 需关注 / 不确定 三种' })
    }
    if (input.traits !== undefined) {
      if (input.traits.length > 12) fields.push({ path: 'traits', message: '描述词条最多 12 个' })
      if (input.traits.some((t) => t.trim().length === 0 || t.length > 40)) {
        fields.push({ path: 'traits', message: '每个词条 1~40 字' })
      }
    }
    if (input.label !== undefined) {
      const t = input.label.trim()
      if (t.length === 0) fields.push({ path: 'label', message: '名字不能空着' })
      else if (t.length > 80) fields.push({ path: 'label', message: '名字最多 80 字' })
    }
    // ⚠️ **半坐标拒绝**（AC16）—— 只给纬度不给经度是常见的手滑
    const hasLat = input.lat !== undefined && input.lat !== null
    const hasLon = input.lon !== undefined && input.lon !== null
    if (hasLat !== hasLon) {
      fields.push({ path: hasLat ? 'lon' : 'lat', message: '经度和纬度要么都给，要么都别给' })
    }
    if (input.note !== undefined && input.note !== null && input.note.length > 500) {
      fields.push({ path: 'note', message: '备注最多 500 字' })
    }
    if (fields.length > 0) {
      throw new ApiError('VALIDATION_FAILED', {
        message: '填的内容有问题', hint: '看看标红的那几项', details: { fieldErrors: fields },
      })
    }

    const client = await this.deps.pool.connect()
    try {
      // ⚠️ 用**共用**的乐观锁助手（`shared/replace.ts`）——
      //    它已经把"没找到"和"版本冲突"分开了，不在这里再写一遍
      const r = await replaceEntity(
        client,
        ctx,
        {
          table: 'scopes', entityType: 'scope', id, expectedVersion,
          sets: {
            // ⚠️ **只改传了的字段**。全量覆盖的话，
            //    引导里只填了名字也会把坐标抹掉
            ...(input.label !== undefined ? { label: input.label.trim() } : {}),
            ...(input.cultivar !== undefined ? { cultivar: input.cultivar?.trim() ? input.cultivar.trim() : null } : {}),
            ...(input.note !== undefined ? { note: input.note?.trim() ? input.note.trim() : null } : {}),
            ...(input.lat !== undefined ? { lat: input.lat } : {}),
            ...(input.lon !== undefined ? { lon: input.lon } : {}),
            ...(input.areaMu !== undefined ? { area_mu: input.areaMu } : {}),
            // ⚠️ 去空白 + 去重，空数组存 `{}`（DB 默认值就是空数组，不是 NULL）
            ...(input.traits !== undefined
              ? { traits: [...new Set(input.traits.map((t) => t.trim()).filter((t) => t !== ''))] }
              : {}),
            ...(input.reportedHealth !== undefined ? { reported_health: input.reportedHealth } : {}),
          },
          payload: { id, expectedVersion, ...input },
          changedFields: Object.keys(input),
        },
        () => ({ id }),
        'id, version'
      )
      return { id, version: r.version, duplicate: r.duplicate }
    } finally {
      client.release()
    }
  }

  /**
   * @param farmId 当前用户园子
   * @param kind 可选，来自 `GET /scopes?kind=plot|block|tree`
   * @param blockId 可选 `parentId` 过滤，取某个片区下的树
   * @returns 按名字排序的地块列表，路由包成 `data.items`
   */
  async list(farmId: string, kind?: ScopeKind, blockId?: string): Promise<ScopeRow[]> {
    const args: unknown[] = [farmId]
    let where = 'farm_id = $1 AND deleted_at IS NULL'
    if (kind) { args.push(kind); where += ` AND kind = $${args.length}` }
    if (blockId) { args.push(blockId); where += ` AND parent_id = $${args.length}` }
    const r = await this.deps.pool.query(`SELECT ${COLS} FROM scopes WHERE ${where} ORDER BY label`, args)
    return r.rows.map(toRow)
  }

  /**
   * @param farmId 当前用户园子（跨账号查不到）
   * @param id 地块 id，来自 `GET /scopes/:id`
   * @returns 地块行，没有就是 null
   */
  async get(farmId: string, id: string): Promise<ScopeRow | null> {
    const r = await this.deps.pool.query(`SELECT ${COLS} FROM scopes WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [farmId, id])
    return r.rows[0] ? toRow(r.rows[0]) : null
  }

  /**
   * 建一个 scope。
   *
   * ⚠️ **品种不许拿父级的顶上**（AC16 最后一句）。
   *    不传就是 `null`，界面显示"没写品种"，
   *    而不是悄悄显示片区的"净皮甜"。
   */
  /**
   * @param ctx.farmId / ctx.userId 来自路由的 `farmOf` 与 `req.auth`
   * @param ctx.operationId 幂等键算出的 id，落 `scopes.id`
   * @param input 请求体：kind/parentId/label 必填，其余可选（见各字段校验）
   * @returns id + 版本 + 幂等标记，路由包成 `data`
   * @sideEffect 写 `scopes` 一行并记变更日志；片区重名会翻成 400 而不是 500
   */
  async create(
    ctx: { farmId: string; userId: string; operationId: string },
    input: {
      kind: ScopeKind
      parentId: string | null
      label: string
      cultivar?: string | null
      lat?: number | null
      lon?: number | null
      areaMu?: string | null
      traits?: string[]
      reportedHealth?: string | null
      planted?: PlantedInput
    }
  ): Promise<{ id: string; version: number; duplicate: boolean }> {
    const fields: { path: string; message: string }[] = []
    if (input.label.trim().length === 0) fields.push({ path: 'label', message: '要写个名字' })
    else if (input.label.length > 80) fields.push({ path: 'label', message: '名字最多 80 字' })

    // ⚠️ **半坐标拒绝**（AC16）。只给纬度不给经度是常见的手滑，必须挡住
    const hasLat = input.lat !== null && input.lat !== undefined
    const hasLon = input.lon !== null && input.lon !== undefined
    if (hasLat !== hasLon) {
      fields.push({ path: hasLat ? 'lon' : 'lat', message: '经度和纬度要么都给，要么都别给' })
    }
    if (hasLat && (input.lat! < -90 || input.lat! > 90)) fields.push({ path: 'lat', message: '纬度要在 -90 到 90' })
    if (hasLon && (input.lon! < -180 || input.lon! > 180)) fields.push({ path: 'lon', message: '经度要在 -180 到 180' })

    // ⚠️ 规格 02 §2.1 第 4 条：只有 tree 能填树专属字段
    const isTree = input.kind === 'tree'
    let planted = { date: null as string | null, precision: null as 'day' | 'month' | null }
    if (isTree && input.planted && (input.planted.plantedOn ?? '') !== '') {
      try {
        planted = normalizePlantedOn(input.planted)
      } catch (e) {
        if (e instanceof ApiError) {
          const fe = (e.details as { fieldErrors: { path: string; message: string }[] }).fieldErrors
          fields.push(...fe)
        } else throw e
      }
      // ⚠️ 种植日不能是未来
      if (planted.date && planted.date > this.today()) {
        fields.push({ path: 'plantedOn', message: '种植时间不能是未来' })
      }
    }
    if (!isTree && input.planted && (input.planted.plantedOn ?? '') !== '') {
      fields.push({ path: 'plantedOn', message: '只有树才能写种植时间' })
    }
    if (!isTree && (input.traits?.length ?? 0) > 0) {
      fields.push({ path: 'traits', message: '只有树才能写特征' })
    }
    if ((input.traits?.length ?? 0) > 12) {
      fields.push({ path: 'traits', message: '特征最多 12 个' })
    }
    // ⚠️ 面积只有园子和片区能填
    if (input.areaMu != null && input.kind === 'tree') {
      fields.push({ path: 'areaMu', message: '树不用填面积' })
    }

    if (fields.length > 0) {
      throw new ApiError('VALIDATION_FAILED', {
        message: '填的内容有问题', hint: '看看标红的那几项', details: { fieldErrors: fields },
      })
    }

    // 父级必须同 farm 且层级正确
    if (input.kind !== 'plot') {
      if (!input.parentId) throw new ApiError('VALIDATION_FAILED', { message: '要指定上级', details: { fieldErrors: [{ path: 'parentId', message: '缺上级' }] } })
      const wantParentKind = input.kind === 'block' ? 'plot' : 'block'
      const p = await this.deps.pool.query<{ kind: string }>(
        `SELECT kind FROM scopes WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [ctx.farmId, input.parentId]
      )
      if (p.rows.length === 0) throw new ApiError('NOT_FOUND', { message: '找不到上级地块' })
      if (p.rows[0]!.kind !== wantParentKind) {
        // ⚠️ 话术是给**农户**看的，不是给开发看的。
        //    原来直接抛 `tree 的上级必须是 block` —— 用户截图里看到的就这句，
        //    谁也看不懂，而且不告诉他下一步干什么。
        throw new ApiError('VALIDATION_FAILED', {
          message:
            input.kind === 'tree'
              ? '这株树不能直接挂在园子上，得先挂到片区'
              : '这个片区要挂在园子下面，不能挂到别的片区上',
          hint: '层级是 园子 → 片区 → 树',
        })
      }
    }

    const id = ctx.operationId
    const client = await this.deps.pool.connect()
    try {
      try {
        return await this.createScopeInner(client, ctx, input, id, planted)
      } catch (e) {
        /**
         * ⚠️ **片区重名不是"服务端出错了"**。
         *
         *    库上有 `scopes_block_label_uq`（同一园子里片区名唯一）。
         *    重复插入会抛 `23505`，而它原来**没人接** —— 直接冒成 500，
         *    界面上写的是「服务端出错了」。实测路径：新增果园保存一次 →
         *    改个园名再保存 → 区域名没变 → 500。
         *
         *    ⚠️ 这是**用户自己就能改**的问题（换个名字），报 500 有两个坏处：
         *       ① 农户不知道该干什么；② 运维会去翻后端日志找一个并不存在的故障。
         *    按 `VALIDATION_FAILED` + `fieldErrors` 报，前端会把它标在「区域名」那一格上。
         */
        if (isUniqueViolation(e, 'scopes_block_label_uq')) {
          throw new ApiError('VALIDATION_FAILED', {
            message: `这个园子里已经有一个叫「${input.label.trim()}」的片区了`,
            hint: '换个名字，或者直接用已有的那个',
            details: {
              fieldErrors: [{ path: '/label', message: '这个名字已经用过了' }],
            },
            cause: e,
          })
        }
        throw e
      }
    } finally {
      client.release()
    }
  }

  /**
   * 真正的写库。**抽出来是为了给 `create` 包一层"唯一键冲突"的翻译** ——
   * 参数类型跟 `create` 一字不差（那边用的是内联类型，没有命名类型可引）。
   */
  private async createScopeInner(
    client: PoolClient,
    ctx: { farmId: string; userId: string; operationId: string },
    input: {
      kind: ScopeKind
      parentId: string | null
      label: string
      cultivar?: string | null
      lat?: number | null
      lon?: number | null
      areaMu?: string | null
      traits?: string[]
      reportedHealth?: string | null
      planted?: PlantedInput
    },
    id: string,
    planted: { date: string | null; precision: string | null }
  ): Promise<{ id: string; version: number; duplicate: boolean }> {
    const r = await runMutation(client, ctx, {
        entityType: 'scope', entityId: id, payload: input, version: 1, op: 'create',
        changedFields: ['kind', 'label', 'cultivar', 'lat', 'lon'],
        apply: async (c) => {
          await c.query(
            `INSERT INTO scopes (id,farm_id,kind,parent_id,label,cultivar,lat,lon,area_mu,planted_on,planting_precision,traits,reported_health)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::numeric,$10,$11,$12,$13)`,
            [id, ctx.farmId, input.kind, input.parentId, input.label.trim(),
             // ⚠️ 空串归一成 null（规格 02 §1：SQL NULL 与空字符串不混用）
             input.cultivar?.trim() ? input.cultivar.trim() : null,
             input.lat ?? null, input.lon ?? null, input.areaMu ?? null,
             planted.date, planted.precision, input.traits ?? [], input.reportedHealth ?? null]
          )
          return { id }
        },
      })
    return { id, version: r.version, duplicate: r.duplicate }
  }
}
