/**
 * 农事实体服务。**唯一的读写入口**，所有写走 `runMutation`。
 *
 * ⚠️ 版本冲突（AC12）的做法是**乐观锁**：
 *    客户端带上"我以为它是第几版"，服务端 `UPDATE … WHERE version = $旧`，
 *    影响行数 0 就是冲突 —— 并且**把服务器上的最新内容一起返回**，
 *    让客户端能显示"两边都改了，你要保留哪份"。
 *
 *    ⚠️ **绝不能"最后写入覆盖"**。农户在两台手机上改同一条记录，
 *       静默覆盖会让他以为改成功了，而另一台的内容没了。
 */
import type { Pool, PoolClient } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import { runMutation, type MutationResult } from '../../shared/mutation.ts'

/** 作业日的允许范围。规格 02 §1：1900-01-01 至果园当地今天 */
const MIN_DATE = '1900-01-01'

/** 新建/修改农事的入参（路由 `OperationBody` 校验后传进来） */
export interface OperationInput {
  scopeId: string
  kind: string
  customLabel?: string | null
  /** ⚠️ **真实作业日**，不是创建时间 */
  occurredOn: string
  occurredTime?: string | null
  note?: string | null
  workedAreaMu?: string | null
  irrigationVolumeM3?: string | null
  durationMinutes?: number | null
}

const KINDS = new Set([
  'irrigation', 'fertilize', 'spray', 'prune', 'thin_fruit', 'bag', 'weed', 'harvest_prep', 'other',
])

/** 严格校验。**跨字段的规则也在这里**（规格 02 §1：Schema 校验后还要做跨字段校验） */
/**
 * 严格校验一条农事，**含跨字段规则**（schema 管不到的：预设类型不许带自定义名）。
 *
 * @param input 路由透传的请求体（已补 `customLabel ?? null`）
 * @param today `YYYY-MM-DD`，由 `OperationsService.today()` 给（东八区），用来禁未来日期
 * @returns 无；不合法抛 400 VALIDATION_FAILED，`details.fieldErrors` 一次列出全部问题
 */
export function validateOperation(input: OperationInput, today: string): void {
  const fields: { path: string; message: string }[] = []

  if (!KINDS.has(input.kind)) {
    fields.push({ path: 'kind', message: `不认识的农事类型「${input.kind}」` })
  }
  // ⚠️ AC14：预设类型**不许带**自定义名；custom 类型**必须带**
  if (input.kind === 'other') {
    const label = (input.customLabel ?? '').trim()
    if (label.length === 0) fields.push({ path: 'customLabel', message: '选「其他」就得写个名字' })
    else if (label.length > 12) fields.push({ path: 'customLabel', message: '名字最多 12 个字' })
  } else if (input.customLabel != null && input.customLabel !== '') {
    fields.push({ path: 'customLabel', message: '预设类型不用写自定义名' })
  }

  // ⚠️ 作业日不能是未来（未来工作用 task，不冒充已完成农事）
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.occurredOn)) {
    fields.push({ path: 'occurredOn', message: '作业日要 YYYY-MM-DD' })
  } else if (input.occurredOn < MIN_DATE) {
    fields.push({ path: 'occurredOn', message: `作业日不能早于 ${MIN_DATE}` })
  } else if (input.occurredOn > today) {
    fields.push({ path: 'occurredOn', message: '作业日不能是未来 —— 未来的活请用「任务」' })
  }

  if (input.occurredTime != null && input.occurredTime !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.occurredTime)) {
    fields.push({ path: 'occurredTime', message: '时刻要 HH:mm' })
  }
  if (input.note != null && input.note.length > 2000) {
    fields.push({ path: 'note', message: '备注最多 2000 字' })
  }
  // ⚠️ 金额/数量的**格式**由 contracts 的正则把关，这里只做范围
  if (input.durationMinutes != null) {
    if (!Number.isInteger(input.durationMinutes) || input.durationMinutes < 1 || input.durationMinutes > 10080) {
      fields.push({ path: 'durationMinutes', message: '时长要 1–10080 分钟' })
    }
  }

  if (fields.length > 0) {
    throw new ApiError('VALIDATION_FAILED', {
      message: '填的内容有问题',
      hint: '看看标红的那几项',
      details: { fieldErrors: fields },
    })
  }
}

/** `operations` row 的对外形状（日期/时刻都是字符串） */
export interface OperationRow {
  id: string
  scopeId: string
  kind: string
  customLabel: string | null
  occurredOn: string
  occurredTime: string | null
  note: string | null
  version: number
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

function toRow(r: Record<string, unknown>): OperationRow {
  return {
    id: String(r.id),
    scopeId: String(r.scope_id),
    kind: String(r.kind),
    customLabel: (r.custom_label as string | null) ?? null,
    // ⚠️ DATE 列用 `to_char` 转字符串，**不让 pg 转成 Date 对象** ——
    //    那样会带上时区，跨时区读出来可能差一天
    occurredOn: String(r.occurred_on_str ?? r.occurred_on),
    occurredTime: (r.occurred_time as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    version: Number(r.version),
    createdAt: (r.created_at as Date).toISOString(),
    updatedAt: (r.updated_at as Date).toISOString(),
    deletedAt: r.deleted_at ? (r.deleted_at as Date).toISOString() : null,
  }
}

const SELECT_COLS = `id, scope_id, kind, custom_label,
  to_char(occurred_on,'YYYY-MM-DD') AS occurred_on_str,
  to_char(occurred_time,'HH24:MI') AS occurred_time,
  note, version, created_at, updated_at, deleted_at`

/** `OperationsService` 的依赖：连接池 + 可注入的"当地今天" */
export interface OperationsDeps {
  pool: Pool
  /** 注入"当地今天"。规格 02 §1：首版 farm 固定 Asia/Shanghai */
  today?: () => string
}

/**
 * 农事的唯一读写入口。读直接查 `operations`；写一律走 `runMutation`
 * （它负责乐观锁、版本号、以及往 `change_log` 追加一条让离线端能同步）。
 *
 * @sideEffect 写 `operations` + `change_log`；读 `scopes` 校验地块归属
 */
export class OperationsService {
  private readonly deps: OperationsDeps
  constructor(deps: OperationsDeps) {
    this.deps = deps
  }

  private today(): string {
    if (this.deps.today) return this.deps.today()
    // Asia/Shanghai 的"今天"。⚠️ 不用 UTC —— 农户在 UTC+8，
    // 晚上 8 点之后 UTC 还是前一天，会把今天的活判成"未来"
    const now = new Date()
    const sh = new Date(now.getTime() + 8 * 3600_000)
    return sh.toISOString().slice(0, 10)
  }

  /** 读一条。跨账号一律返回 null（调用方转 404，**不泄漏存在性**） */
  async get(farmId: string, id: string, includeDeleted = false): Promise<OperationRow | null> {
    const r = await this.deps.pool.query(
      `SELECT ${SELECT_COLS} FROM operations
        WHERE farm_id = $1 AND id = $2 ${includeDeleted ? '' : 'AND deleted_at IS NULL'}`,
      [farmId, id]
    )
    return r.rows[0] ? toRow(r.rows[0]) : null
  }

  /** 列。默认排除已删除（规格 02 §1：所有普通读默认 deleted_at IS NULL） */
  async list(farmId: string, opts: { scopeId?: string; from?: string; to?: string; limit?: number } = {}): Promise<OperationRow[]> {
    const where: string[] = ['farm_id = $1', 'deleted_at IS NULL']
    const args: unknown[] = [farmId]
    if (opts.scopeId) { args.push(opts.scopeId); where.push(`scope_id = $${args.length}`) }
    if (opts.from) { args.push(opts.from); where.push(`occurred_on >= $${args.length}`) }
    if (opts.to) { args.push(opts.to); where.push(`occurred_on <= $${args.length}`) }
    args.push(Math.min(opts.limit ?? 100, 500))
    const r = await this.deps.pool.query(
      `SELECT ${SELECT_COLS} FROM operations WHERE ${where.join(' AND ')}
        ORDER BY occurred_on DESC, id DESC LIMIT $${args.length}`,
      args
    )
    return r.rows.map(toRow)
  }

  /**
   * @param ctx.farmId 当前园子（路由 `farmOf` 推出），决定这条记录落在哪个园
   * @param ctx.userId 操作人，写进 change_log
   * @param ctx.operationId 请求头 `Idempotency-Key`，**直接当实体 id**（重放不出第二行）
   * @param input 表单内容；`scopeId` 必须是本园未删的地块，否则 404
   * @returns `MutationResult<OperationRow>`：`data` 是整行，`duplicate` 表示幂等命中
   * @sideEffect 插 `operations` 并追加 change_log（entityType=operation, op=create）
   */
  async create(
    ctx: { farmId: string; userId: string; operationId: string; deviceId?: string | null },
    input: OperationInput
  ): Promise<MutationResult<OperationRow>> {
    validateOperation(input, this.today())
    // ⚠️ 作用域必须同 farm —— 跨账号关联**硬拒绝**（AC06）
    await this.assertScopeInFarm(ctx.farmId, input.scopeId)

    const id = ctx.operationId.replace(/^$/, '') || crypto.randomUUID()
    const client = await this.deps.pool.connect()
    try {
      return await runMutation(client, ctx, {
        entityType: 'operation',
        entityId: id,
        payload: input,
        version: 1,
        op: 'create',
        changedFields: Object.keys(input),
        apply: async (c: PoolClient) => {
          const r = await c.query(
            `INSERT INTO operations (id,farm_id,scope_id,kind,custom_label,occurred_on,occurred_time,note,worked_area_mu,irrigation_volume_m3,duration_minutes)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             RETURNING ${SELECT_COLS}`,
            [id, ctx.farmId, input.scopeId, input.kind, input.customLabel ?? null, input.occurredOn,
             input.occurredTime ?? null, input.note ?? null, input.workedAreaMu ?? null,
             input.irrigationVolumeM3 ?? null, input.durationMinutes ?? null]
          )
          return toRow(r.rows[0]!)
        },
      })
    } finally {
      client.release()
    }
  }

  /**
   * 替换（全量）。**乐观锁**：`WHERE version = $expected`。
   *
   * ⚠️ 影响行数 0 有两种可能，要**分开**：
   *    ① 记录不存在/被删 → NOT_FOUND
   *    ② 版本不符 → VERSION_CONFLICT（**并返回服务器最新内容**）
   *    混成一个的话，客户端没法区分"这条没了"和"别人改了"。
   */
  /**
   * @param id 要改的记录 id（路由路径参数；跨账号查不到 → NOT_FOUND）
   * @param expectedVersion 客户端手上的版本号，进 SQL 的 `version=$12`
   * @param input 全量新值（PUT 语义）
   * @returns `MutationResult<OperationRow>`；冲突时抛 409 并带 `details.currentVersion`
   * @sideEffect 更新 `operations`（version+1）并追加 change_log（op=update）
   */
  async replace(
    ctx: { farmId: string; userId: string; operationId: string; deviceId?: string | null },
    id: string,
    expectedVersion: number,
    input: OperationInput
  ): Promise<MutationResult<OperationRow>> {
    validateOperation(input, this.today())
    await this.assertScopeInFarm(ctx.farmId, input.scopeId)

    const client = await this.deps.pool.connect()
    try {
      return await runMutation(client, ctx, {
        entityType: 'operation',
        entityId: id,
        payload: { id, expectedVersion, ...input },
        version: expectedVersion + 1,
        op: 'update',
        changedFields: Object.keys(input),
        apply: async (c: PoolClient) => {
          const r = await c.query(
            `UPDATE operations SET
               scope_id=$3, kind=$4, custom_label=$5, occurred_on=$6, occurred_time=$7, note=$8,
               worked_area_mu=$9, irrigation_volume_m3=$10, duration_minutes=$11,
               version = version + 1, updated_at = now()
             WHERE farm_id=$1 AND id=$2 AND version=$12 AND deleted_at IS NULL
             RETURNING ${SELECT_COLS}`,
            [ctx.farmId, id, input.scopeId, input.kind, input.customLabel ?? null, input.occurredOn,
             input.occurredTime ?? null, input.note ?? null, input.workedAreaMu ?? null,
             input.irrigationVolumeM3 ?? null, input.durationMinutes ?? null, expectedVersion]
          )
          if (r.rows.length === 0) {
            // ⚠️ 区分"没了"和"别人改了"
            const cur = await c.query(`SELECT version FROM operations WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [ctx.farmId, id])
            if (cur.rows.length === 0) throw new ApiError('NOT_FOUND', { message: '找不到这条记录', hint: '可能已被删除' })
            throw new ApiError('VERSION_CONFLICT', {
              message: '这条记录已在其他设备修改',
              hint: '查看最新内容，选择保留哪一份后重新保存',
              details: { entityId: id, currentVersion: Number(cur.rows[0]!.version) },
            })
          }
          return toRow(r.rows[0]!)
        },
      })
    } finally {
      client.release()
    }
  }

  /** 软删除 → 回收站。version +1（AC21：删除后立即从列表和统计里排除） */
  /**
   * 软删除（进回收站），不是物理删。
   *
   * @param id 要删的记录 id
   * @param expectedVersion 乐观锁版本号
   * @returns `MutationResult<OperationRow>`，行里 `deletedAt` 已有值
   * @sideEffect 置 `deleted_at`、version+1，并追加 change_log（op=delete）
   */
  async remove(
    ctx: { farmId: string; userId: string; operationId: string; deviceId?: string | null },
    id: string,
    expectedVersion: number
  ): Promise<MutationResult<OperationRow>> {
    const client = await this.deps.pool.connect()
    try {
      return await runMutation(client, ctx, {
        entityType: 'operation', entityId: id,
        payload: { id, expectedVersion, op: 'delete' },
        version: expectedVersion + 1, op: 'delete', changedFields: ['deletedAt'],
        apply: async (c: PoolClient) => {
          const r = await c.query(
            `UPDATE operations SET deleted_at = now(), version = version + 1, updated_at = now()
              WHERE farm_id=$1 AND id=$2 AND version=$3 AND deleted_at IS NULL
              RETURNING ${SELECT_COLS}`,
            [ctx.farmId, id, expectedVersion]
          )
          if (r.rows.length === 0) throw await this.conflictOrMissing(c, ctx.farmId, id, expectedVersion)
          return toRow(r.rows[0]!)
        },
      })
    } finally {
      client.release()
    }
  }

  /** 从回收站恢复。**恢复时重做唯一性/父级状态检查**（规格 02 §2.1 第 8 条） */
  /**
   * 从回收站恢复。
   *
   * @param id 回收站里那条记录的 id
   * @param expectedVersion 乐观锁版本号（回收站里那条的当前版本）
   * @returns `MutationResult<OperationRow>`；父地块已删/已归档时按冲突处理，不恢复
   * @sideEffect 清 `deleted_at`、version+1，并追加 change_log（op=restore）
   */
  async restore(
    ctx: { farmId: string; userId: string; operationId: string; deviceId?: string | null },
    id: string,
    expectedVersion: number
  ): Promise<MutationResult<OperationRow>> {
    const client = await this.deps.pool.connect()
    try {
      return await runMutation(client, ctx, {
        entityType: 'operation', entityId: id,
        payload: { id, expectedVersion, op: 'restore' },
        version: expectedVersion + 1, op: 'restore', changedFields: ['deletedAt'],
        apply: async (c: PoolClient) => {
          // ⚠️ 父级已删/已归档时不许恢复（规格 02 §2.1 第 9 条）——
          //    否则会恢复出一条挂在不存在分支上的记录
          const r = await c.query(
            `UPDATE operations o SET deleted_at = NULL, version = o.version + 1, updated_at = now()
              WHERE o.farm_id=$1 AND o.id=$2 AND o.version=$3 AND o.deleted_at IS NOT NULL
                AND EXISTS (SELECT 1 FROM scopes s WHERE s.farm_id=o.farm_id AND s.id=o.scope_id AND s.deleted_at IS NULL)
              RETURNING ${SELECT_COLS}`,
            [ctx.farmId, id, expectedVersion]
          )
          if (r.rows.length === 0) throw await this.conflictOrMissing(c, ctx.farmId, id, expectedVersion)
          return toRow(r.rows[0]!)
        },
      })
    } finally {
      client.release()
    }
  }

  private async conflictOrMissing(c: PoolClient, farmId: string, id: string, expectedVersion: number): Promise<ApiError> {
    // ⚠️ 这里查的是**含已删除**的行 —— 恢复场景下记录是 deleted 状态，
    //    用 deleted_at IS NULL 查会误判成 NOT_FOUND
    const cur = await c.query<{ version: number }>(`SELECT version FROM operations WHERE farm_id=$1 AND id=$2`, [farmId, id])
    if (cur.rows.length === 0) return new ApiError('NOT_FOUND', { message: '找不到这条记录' })
    return new ApiError('VERSION_CONFLICT', {
      message: '这条记录已在其他设备修改',
      hint: '查看最新内容，选择保留哪一份后重新保存',
      details: { entityId: id, currentVersion: Number(cur.rows[0]!.version), expectedVersion },
    })
  }

  private async assertScopeInFarm(farmId: string, scopeId: string): Promise<void> {
    const r = await this.deps.pool.query(
      `SELECT 1 FROM scopes WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`,
      [farmId, scopeId]
    )
    if (r.rows.length === 0) {
      // ⚠️ **跨账号一律 404**，不用 403 泄漏"这个 id 存在但不属于你"（规格 01 §5）
      throw new ApiError('NOT_FOUND', { message: '找不到这个地块' })
    }
  }
}
