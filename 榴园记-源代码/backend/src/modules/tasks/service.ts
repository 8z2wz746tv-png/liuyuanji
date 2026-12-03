/**
 * 任务：未来的活。跟农事的根本区别是 **due_on 是将来、作业日是过去** ——
 * 未来的活不许写成"已完成农事"，否则账本里会出现还没发生的事。
 *
 * ⚠️ `completed_at` 与 `status` 必须一致，**只能由服务端按状态设**，
 *    客户端传要拒（让客户端填等于让农户伪造"什么时候干完的"）。
 * ⚠️ 完成任务**不自动生成农事** —— 会让统计把同一件事算两次；
 *    统计也不把 task 当已完成 operation。
 */
import type { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import { runMutation } from '../../shared/mutation.ts'
import { replaceEntity } from '../../shared/replace.ts'

export type TaskStatus = 'open' | 'done' | 'cancelled'
const STATUSES = new Set<TaskStatus>(['open', 'done', 'cancelled'])

/**
 * 新建任务的入参，字段对应 `POST /api/v1/tasks` 的请求体（见 `routes-ledger.ts`）。
 */
export interface TaskInput {
  scopeId: string
  title: string
  dueOn: string
  note?: string | null
}

/** 任务的对外形状，路由原样回给前端（`GET /tasks` 的 `data.items[]`）。 */
export interface TaskRow {
  id: string
  scopeId: string
  title: string
  dueOn: string
  status: TaskStatus
  completedAt: string | null
  version: number
}

const COLS = `id, scope_id, title,
  to_char(due_on,'YYYY-MM-DD') AS due_on,
  status, completed_at, version`

function toRow(r: Record<string, unknown>): TaskRow {
  return {
    id: String(r.id), scopeId: String(r.scope_id), title: String(r.title),
    dueOn: String(r.due_on), status: r.status as TaskStatus,
    completedAt: r.completed_at ? (r.completed_at as Date).toISOString() : null,
    version: Number(r.version),
  }
}

/**
 * @param deps.pool 数据库连接池，由 `buildApp()` 传
 * @param deps.today 注入"今天"（YYYY-MM-DD，默认按东八区算），测试钉日期用
 */
export interface TasksDeps {
  pool: Pool
  today?: () => string
}

/**
 * 任务的增改查。路由在 `routes-ledger.ts`（`/tasks`），前端走
 * `src/services/backend/entities.ts` 的 `createTask`/`setTaskStatus`/`listTasks`。
 */
export class TasksService {
  private readonly deps: TasksDeps
  constructor(deps: TasksDeps) {
    this.deps = deps
  }

  private today(): string {
    if (this.deps.today) return this.deps.today()
    return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  }

  /**
   * @param ctx.farmId 当前用户园子，来自路由 `farmOf`
   * @param ctx.userId 登录者，写变更日志
   * @param ctx.operationId 幂等键算出的 id，落 `tasks.id`
   * @param input 请求体的 scopeId/title/dueOn/note
   * @returns id + 版本 + 是否幂等重放，路由包成 `data`
   * @sideEffect 写 `tasks`（status 固定 'open'）与 `runMutation` 的变更日志
   */
  async create(
    ctx: { farmId: string; userId: string; operationId: string },
    input: TaskInput
  ): Promise<{ id: string; version: number; duplicate: boolean }> {
    const fields: { path: string; message: string }[] = []
    if (input.title.trim().length === 0) fields.push({ path: 'title', message: '任务要写个名字' })
    else if (input.title.length > 80) fields.push({ path: 'title', message: '名字最多 80 字' })
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dueOn)) fields.push({ path: 'dueOn', message: '截止日要 YYYY-MM-DD' })
    // ⚠️ 任务的 due_on **可以是将来**（这正是任务跟农事的区别）——
    //    但也不能是离谱的过去
    else if (input.dueOn < '1900-01-01') fields.push({ path: 'dueOn', message: '截止日不能早于 1900-01-01' })
    if (fields.length > 0) {
      throw new ApiError('VALIDATION_FAILED', { message: '填的内容有问题', details: { fieldErrors: fields } })
    }

    const sc = await this.deps.pool.query(`SELECT 1 FROM scopes WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [ctx.farmId, input.scopeId])
    if (sc.rows.length === 0) throw new ApiError('NOT_FOUND', { message: '找不到这个地块' })

    const id = ctx.operationId
    const client = await this.deps.pool.connect()
    try {
      const r = await runMutation(client, ctx, {
        entityType: 'task', entityId: id, payload: input, version: 1, op: 'create',
        changedFields: ['title', 'dueOn', 'status'],
        apply: async (c) => {
          await c.query(
            `INSERT INTO tasks (id,farm_id,scope_id,title,due_on,status,note)
             VALUES ($1,$2,$3,$4,$5,'open',$6)`,
            [id, ctx.farmId, input.scopeId, input.title.trim(), input.dueOn, input.note ?? null]
          )
          return { id }
        },
      })
      return { id, version: r.version, duplicate: r.duplicate }
    } finally {
      client.release()
    }
  }

  /**
   * 改状态。`completed_at` 由服务端按目标状态设（done → now()，其余 → NULL），
   * 不接客户端的值。不在这里自动生成农事 —— 会让统计双算。
   */
  /**
   * @param ctx.farmId 当前用户园子
   * @param id 任务 id，来自路径 `/tasks/:id/status`
   * @param expectedVersion 客户端带来的版本，冲突时回 `VERSION_CONFLICT`
   * @param status 目标状态，只认 `open`/`done`/`cancelled`
   * @returns id + 新版本；`completed_at` 由 SQL 按状态算，不接客户端值
   * @sideEffect 写 `tasks.status/completed_at/version` 与变更日志
   */
  async setStatus(
    ctx: { farmId: string; userId: string; operationId: string },
    id: string,
    expectedVersion: number,
    status: TaskStatus
  ): Promise<{ id: string; version: number; duplicate: boolean }> {
    if (!STATUSES.has(status)) {
      throw new ApiError('VALIDATION_FAILED', { message: `不认识的状态「${status}」` })
    }
    const client = await this.deps.pool.connect()
    try {
      const r = await runMutation(client, ctx, {
        entityType: 'task', entityId: id, payload: { id, expectedVersion, status }, version: expectedVersion + 1,
        op: 'update', changedFields: ['status', 'completedAt'],
        apply: async (c) => {
          const upd = await c.query(
            `UPDATE tasks SET
               status = $4,
               completed_at = CASE WHEN $4 = 'done' THEN now() ELSE NULL END,
               version = version + 1, updated_at = now()
             WHERE farm_id=$1 AND id=$2 AND version=$3 AND deleted_at IS NULL
             RETURNING ${COLS}`,
            [ctx.farmId, id, expectedVersion, status]
          )
          if (upd.rows.length === 0) {
            const cur = await c.query<{ version: number }>(`SELECT version FROM tasks WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [ctx.farmId, id])
            if (cur.rows.length === 0) throw new ApiError('NOT_FOUND', { message: '找不到这个任务' })
            throw new ApiError('VERSION_CONFLICT', {
              message: '这个任务已在其他设备修改',
              details: { entityId: id, currentVersion: Number(cur.rows[0]!.version) },
            })
          }
          return { id }
        },
      })
      return { id, version: r.version, duplicate: r.duplicate }
    } finally {
      client.release()
    }
  }

  /**
   * 改标题/截止日/备注。
   *
   * ⚠️ **不接 `status` 和 `completedAt`** —— 状态走 `setStatus`，
   *    那里才按目标状态设 `completed_at`（AC22）。
   *    在这里顺手改状态会绕过那个规则。
   */
  /**
   * @param ctx.farmId 当前用户园子
   * @param id 任务 id
   * @param expectedVersion 乐观锁版本
   * @param input 只能改 scopeId/title/dueOn/note —— 状态走 `setStatus()`
   * @returns id + 新版本，路由包成 `data`
   * @sideEffect 写 `tasks` 对应列并记变更日志
   */
  async replace(
    ctx: { farmId: string; userId: string; operationId: string },
    id: string,
    expectedVersion: number,
    input: { scopeId: string; title: string; dueOn: string; note?: string | null }
  ): Promise<{ id: string; version: number; duplicate: boolean }> {
    const fields: { path: string; message: string }[] = []
    if (input.title.trim().length === 0) fields.push({ path: 'title', message: '任务要写个名字' })
    else if (input.title.length > 80) fields.push({ path: 'title', message: '名字最多 80 字' })
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dueOn)) fields.push({ path: 'dueOn', message: '截止日要 YYYY-MM-DD' })
    if (fields.length > 0) throw new ApiError('VALIDATION_FAILED', { message: '填的内容有问题', details: { fieldErrors: fields } })

    const sc = await this.deps.pool.query(`SELECT 1 FROM scopes WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [ctx.farmId, input.scopeId])
    if (sc.rows.length === 0) throw new ApiError('NOT_FOUND', { message: '找不到这个地块' })

    const client = await this.deps.pool.connect()
    try {
      const r = await replaceEntity(
        client, ctx,
        {
          table: 'tasks', entityType: 'task', id, expectedVersion,
          sets: { scope_id: input.scopeId, title: input.title.trim(), due_on: input.dueOn, note: input.note ?? null },
          payload: { id, expectedVersion, ...input }, changedFields: ['title', 'dueOn', 'note'],
        },
        (row) => toRow(row),
        COLS
      )
      return { id, version: r.version, duplicate: r.duplicate }
    } finally {
      client.release()
    }
  }

  /**
   * @param farmId 当前用户园子（跨账号查不到）
   * @param id 任务 id
   * @returns 任务行，没有就是 null
   */
  async get(farmId: string, id: string): Promise<TaskRow | null> {
    const r = await this.deps.pool.query(`SELECT ${COLS} FROM tasks WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [farmId, id])
    return r.rows[0] ? toRow(r.rows[0]) : null
  }

  /**
   * @param farmId 当前用户园子
   * @param status 可选过滤，来自 `GET /tasks?status=`
   * @returns 按截止日升序的任务列表，路由包成 `data.items`
   */
  async list(farmId: string, status?: TaskStatus): Promise<TaskRow[]> {
    const args: unknown[] = [farmId]
    let where = 'farm_id = $1 AND deleted_at IS NULL'
    if (status) { args.push(status); where += ` AND status = $${args.length}` }
    const r = await this.deps.pool.query(`SELECT ${COLS} FROM tasks WHERE ${where} ORDER BY due_on, id`, args)
    return r.rows.map(toRow)
  }
}
