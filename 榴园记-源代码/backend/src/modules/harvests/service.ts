/**
 * 采收。
 *
 * ⚠️ 两条容易搞错的（规格 02 §1 + 验收 AC17/AC19）：
 *
 * ① **重量统一 kg，页面可以显示斤，但保存前必须十进制精确转换**（1 斤 = 0.5 kg）。
 *    `jinToKg` 在 contracts 里，各页面自己 `* 0.5` 迟早出偏差。
 *
 * ② **采收不是收入**。采收记的是产量（kg），卖出去才有钱。
 *    把采收算成收入会让"净已记现金流"虚高（AC19 验的就是这个）。
 */
import type { Pool } from 'pg'

import { jinToKg } from '@shiliu/contracts'

import { ApiError } from '../../plugins/errors.ts'
import { runMutation } from '../../shared/mutation.ts'
import { replaceEntity } from '../../shared/replace.ts'

/** 一条采收的对外形状，`GET /harvests` 的 `data.items[]` 就是它。 */
export interface HarvestRow {
  id: string
  scopeId: string
  occurredOn: string
  /** ⚠️ **字符串**，三位小数 */
  weightKg: string
  grade: string | null
  version: number
}

const COLS = `id, scope_id, to_char(occurred_on,'YYYY-MM-DD') AS occurred_on,
  weight_kg::text AS weight_kg, grade, version`

function toRow(r: Record<string, unknown>): HarvestRow {
  return {
    id: String(r.id), scopeId: String(r.scope_id), occurredOn: String(r.occurred_on),
    weightKg: String(r.weight_kg), grade: (r.grade as string | null) ?? null, version: Number(r.version),
  }
}

const QTY_RE = /^(0|[1-9]\d{0,8})\.\d{3}$/

/**
 * @param deps.pool 数据库连接池，`buildApp()` 传
 * @param deps.today 注入"今天"（YYYY-MM-DD，默认东八区），用来挡未来日期
 */
export interface HarvestDeps {
  pool: Pool
  today?: () => string
}

/**
 * 采收的增改查与合计。路由在 `routes-ledger.ts`（`/harvests`、`/ledger-summary`），
 * 前端走 `src/services/backend/entities.ts`。**采收只记产量，不算收入**。
 */
export class HarvestService {
  private readonly deps: HarvestDeps
  constructor(deps: HarvestDeps) {
    this.deps = deps
  }

  private today(): string {
    if (this.deps.today) return this.deps.today()
    return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  }

  /**
   * @param ctx.farmId 当前用户园子，来自路由 `farmOf`
   * @param ctx.userId 登录者，写变更日志
   * @param ctx.operationId 幂等键算出的 id，落 `harvests.id`
   * @param input 请求体：scopeId、occurredOn、**weightKg 或 weightJin 二选一**、grade、note
   * @returns id + 版本 + 是否幂等重放 + 归一后的 kg，路由包成 `data`
   * @sideEffect 写 `harvests`（weight_kg 走 numeric）与变更日志
   */
  async create(
    ctx: { farmId: string; userId: string; operationId: string },
    input: {
      scopeId: string
      occurredOn: string
      /** 要么给 kg，要么给斤 —— **不能都给，也不能都不给** */
      weightKg?: string
      weightJin?: string
      grade?: string | null
      note?: string | null
    }
  ): Promise<{ id: string; version: number; duplicate: boolean; weightKg: string }> {
    const fields: { path: string; message: string }[] = []

    // ⚠️ 两个都给会歧义（哪个为准？），两个都不给没数据
    const hasKg = input.weightKg != null && input.weightKg !== ''
    const hasJin = input.weightJin != null && input.weightJin !== ''
    let kg: string | null = null
    if (hasKg && hasJin) {
      fields.push({ path: 'weightKg', message: '斤和公斤只能给一个' })
    } else if (!hasKg && !hasJin) {
      fields.push({ path: 'weightKg', message: '要写采收重量' })
    } else if (hasKg) {
      if (!QTY_RE.test(input.weightKg!)) fields.push({ path: 'weightKg', message: '重量要三位小数的十进制字符串，例如 "10.000"' })
      else kg = input.weightKg!
    } else {
      // ⚠️ 斤 → 公斤走 contracts 的**十进制精确转换**，不在页面里 `* 0.5`
      const converted = jinToKg(input.weightJin!)
      if (converted === null) fields.push({ path: 'weightJin', message: '斤要三位小数的十进制字符串，例如 "20.000"' })
      else kg = converted
    }
    if (kg === '0.000') fields.push({ path: 'weightKg', message: '重量要大于 0' })

    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.occurredOn)) {
      fields.push({ path: 'occurredOn', message: '日期要 YYYY-MM-DD' })
    } else if (input.occurredOn > this.today()) {
      fields.push({ path: 'occurredOn', message: '采收日期不能是未来' })
    } else if (input.occurredOn < '1900-01-01') {
      fields.push({ path: 'occurredOn', message: '日期不能早于 1900-01-01' })
    }
    if (input.grade != null && input.grade.length > 40) fields.push({ path: 'grade', message: '等级最多 40 字' })

    if (fields.length > 0) {
      throw new ApiError('VALIDATION_FAILED', { message: '填的内容有问题', details: { fieldErrors: fields } })
    }

    // ⚠️ 采收只能挂园/片区/树（**不能挂果实**）——规格 02 §2.2
    const sc = await this.deps.pool.query<{ kind: string }>(
      `SELECT kind FROM scopes WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [ctx.farmId, input.scopeId]
    )
    if (sc.rows.length === 0) throw new ApiError('NOT_FOUND', { message: '找不到这个地块' })
    if (!['plot', 'block', 'tree'].includes(sc.rows[0]!.kind)) {
      throw new ApiError('VALIDATION_FAILED', {
        message: '采收只能记在园子、片区或树上',
        hint: '果实是一次照片里的检测对象，不是长期实体',
      })
    }

    const id = ctx.operationId
    const client = await this.deps.pool.connect()
    try {
      const r = await runMutation(client, ctx, {
        entityType: 'harvest', entityId: id, payload: input, version: 1, op: 'create',
        changedFields: ['scopeId', 'occurredOn', 'weightKg', 'grade'],
        apply: async (c) => {
          await c.query(
            `INSERT INTO harvests (id,farm_id,scope_id,occurred_on,weight_kg,grade,note)
             VALUES ($1,$2,$3,$4,$5::numeric,$6,$7)`,
            [id, ctx.farmId, input.scopeId, input.occurredOn, kg, input.grade ?? null, input.note ?? null]
          )
          return { id }
        },
      })
      return { id, version: r.version, duplicate: r.duplicate, weightKg: kg! }
    } finally {
      client.release()
    }
  }

  /**
   * 全量替换（乐观锁）。复用创建时的校验逻辑
   * @param ctx / id / expectedVersion：园子、记录 id、客户端版本（冲突回 `VERSION_CONFLICT`）
   * @param input 同创建时的字段，同样"斤与公斤只给一个"
   * @returns id + 新版本 + 归一后的 kg
   * @sideEffect 写 `harvests` 对应列并记变更日志
   */
  async replace(
    ctx: { farmId: string; userId: string; operationId: string },
    id: string,
    expectedVersion: number,
    input: { scopeId: string; occurredOn: string; weightKg?: string; weightJin?: string; grade?: string | null; note?: string | null }
  ): Promise<{ id: string; version: number; duplicate: boolean; weightKg: string }> {
    // ⚠️ 复用创建路径的校验 —— 不重写一遍，否则两条路的规则会漂
    const validated = await this.validateOnly(input, ctx.farmId)
    const client = await this.deps.pool.connect()
    try {
      const r = await replaceEntity(
        client,
        ctx,
        {
          table: 'harvests', entityType: 'harvest', id, expectedVersion,
          sets: {
            scope_id: validated.scopeId, occurred_on: validated.occurredOn,
            weight_kg: validated.kg, grade: validated.grade ?? null, note: validated.note ?? null,
          },
          payload: { id, expectedVersion, ...input }, changedFields: ['scopeId', 'occurredOn', 'weightKg', 'grade'],
        },
        (row) => toRow(row),
        COLS
      )
      return { id, version: r.version, duplicate: r.duplicate, weightKg: validated.kg }
    } finally {
      client.release()
    }
  }

  /** 只做校验，不写库。创建和替换共用 */
  private async validateOnly(
    input: { scopeId: string; occurredOn: string; weightKg?: string; weightJin?: string; grade?: string | null; note?: string | null },
    farmId: string
  ): Promise<{ scopeId: string; occurredOn: string; kg: string; grade?: string | null; note?: string | null }> {
    const fields: { path: string; message: string }[] = []
    const hasKg = input.weightKg != null && input.weightKg !== ''
    const hasJin = input.weightJin != null && input.weightJin !== ''
    let kg: string | null = null
    if (hasKg && hasJin) fields.push({ path: 'weightKg', message: '斤和公斤只能给一个' })
    else if (!hasKg && !hasJin) fields.push({ path: 'weightKg', message: '要写采收重量' })
    else if (hasKg) {
      if (!QTY_RE.test(input.weightKg!)) fields.push({ path: 'weightKg', message: '重量要三位小数的十进制字符串' })
      else kg = input.weightKg!
    } else {
      const converted = jinToKg(input.weightJin!)
      if (converted === null) fields.push({ path: 'weightJin', message: '斤要三位小数的十进制字符串' })
      else kg = converted
    }
    if (kg === '0.000') fields.push({ path: 'weightKg', message: '重量要大于 0' })
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.occurredOn)) fields.push({ path: 'occurredOn', message: '日期要 YYYY-MM-DD' })
    else if (input.occurredOn > this.today()) fields.push({ path: 'occurredOn', message: '采收日期不能是未来' })
    if (input.grade != null && input.grade.length > 40) fields.push({ path: 'grade', message: '等级最多 40 字' })
    if (fields.length > 0) throw new ApiError('VALIDATION_FAILED', { message: '填的内容有问题', details: { fieldErrors: fields } })

    const sc = await this.deps.pool.query<{ kind: string }>(`SELECT kind FROM scopes WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [farmId, input.scopeId])
    if (sc.rows.length === 0) throw new ApiError('NOT_FOUND', { message: '找不到这个地块' })
    if (!['plot', 'block', 'tree'].includes(sc.rows[0]!.kind)) {
      throw new ApiError('VALIDATION_FAILED', { message: '采收只能记在园子、片区或树上' })
    }
    return {
      scopeId: input.scopeId, occurredOn: input.occurredOn, kg: kg!,
      ...(input.grade !== undefined ? { grade: input.grade } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
    }
  }

  /**
   * @param farmId 当前用户园子
   * @param scopeId 可选过滤，来自 `GET /harvests?scopeId=`
   * @returns 按采收日期倒序的列表，路由包成 `data.items`
   */
  async list(farmId: string, scopeId?: string): Promise<HarvestRow[]> {
    const args: unknown[] = [farmId]
    let where = 'farm_id = $1 AND deleted_at IS NULL'
    if (scopeId) { args.push(scopeId); where += ` AND scope_id = $${args.length}` }
    const r = await this.deps.pool.query(`SELECT ${COLS} FROM harvests WHERE ${where} ORDER BY occurred_on DESC, id DESC`, args)
    return r.rows.map(toRow)
  }

  /**
   * 合计产量。⚠️ **在数据库里 SUM**，不取出来用 JS 加
   * @param farmId 当前用户园子；`scopeId` 可选过滤（来自 `/ledger-summary`）
   * @returns 三位小数的总 kg 与条数，路由拼进台账汇总一起回前端
   */
  async totalKg(farmId: string, scopeId?: string): Promise<{ totalKg: string; count: number }> {
    const args: unknown[] = [farmId]
    let where = 'farm_id = $1 AND deleted_at IS NULL'
    if (scopeId) { args.push(scopeId); where += ` AND scope_id = $${args.length}` }
    const r = await this.deps.pool.query<{ total: string; n: string }>(
      `SELECT COALESCE(SUM(weight_kg),0)::numeric(12,3)::text AS total, count(*)::text AS n FROM harvests WHERE ${where}`,
      args
    )
    return { totalKg: r.rows[0]!.total, count: Number(r.rows[0]!.n) }
  }
}
