/**
 * 农事 HTTP 路由。
 *
 * ⚠️ 几个约定（规格 03 §1）：
 *   · 幂等靠 `Idempotency-Key` 头，映射到 `operationId`
 *   · 版本冲突 409 + `details.currentVersion`
 *   · 跨账号一律 404
 *   · 批量的**逐条结果**要分开报（AC13）—— 一条失败不带垮其余
 */
import { Type, type Static } from '@sinclair/typebox'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { authOf, type AuthContext } from '../../plugins/auth-guard.ts'
import { ApiError } from '../../plugins/errors.ts'
import type { OperationsService } from './service.ts'

/** 作业日 / 时刻 / 十进制字符串，格式跟 contracts 一致 */
const DateStr = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })
const TimeStr = Type.String({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' })
/** ⚠️ 金额/数量用**十进制字符串**，不用 number（规格 02 §1） */
const Dec3 = Type.String({ pattern: '^(0|[1-9]\\d{0,8})\\.\\d{3}$' })

const OperationBody = Type.Object(
  {
    scopeId: Type.String({ format: 'uuid' }),
    kind: Type.String(),
    customLabel: Type.Optional(Type.Union([Type.String({ maxLength: 12 }), Type.Null()])),
    occurredOn: DateStr,
    occurredTime: Type.Optional(Type.Union([TimeStr, Type.Null()])),
    note: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
    workedAreaMu: Type.Optional(Type.Union([Dec3, Type.Null()])),
    irrigationVolumeM3: Type.Optional(Type.Union([Dec3, Type.Null()])),
    durationMinutes: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 10080 }), Type.Null()])),
  },
  { additionalProperties: false }
)

const ReplaceBody = Type.Composite(
  [OperationBody, Type.Object({ expectedVersion: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })],
  { additionalProperties: false }
)

/** ⚠️ 批量上限 50（规格 01 §4：mutation 每分钟 60 批，最多 50 命令/批） */
const BatchBody = Type.Object(
  {
    commands: Type.Array(
      Type.Object(
        {
          operationId: Type.String({ format: 'uuid' }),
          type: Type.Union([Type.Literal('operation.create'), Type.Literal('operation.replace'), Type.Literal('operation.delete')]),
          entityId: Type.Optional(Type.String({ format: 'uuid' })),
          expectedVersion: Type.Optional(Type.Integer({ minimum: 1 })),
          data: Type.Optional(OperationBody),
        },
        { additionalProperties: false }
      ),
      { maxItems: 50, minItems: 1 }
    ),
  },
  { additionalProperties: false }
)

/** 农事路由的依赖：农事服务 + `farmOf` */
export interface OperationRoutesDeps {
  operations: OperationsService
  /** 从 userId 取他的 farm。⚠️ 一个用户可有多园，v1 先取第一个 */
  farmOf: (userId: string) => Promise<string | null>
}

function idempotencyKey(req: FastifyRequest): string {
  const v = req.headers['idempotency-key']
  if (typeof v !== 'string' || v.length < 8) {
    throw new ApiError('VALIDATION_FAILED', {
      message: '缺少 Idempotency-Key',
      hint: '每次变更都要带一个 UUID 形式的幂等键；重试时**保持不变**',
    })
  }
  return v
}

/**
 * 挂农事 6 条路由。由 `app.ts` 的 `buildApp()` 在「农事路由」段调用。
 *
 * @param app Fastify 实例（`requireAuth` 已装饰好，全部路由都要登录）
 * @param deps.operations 农事服务，见 `./service.ts`（写库走 `runMutation`）
 * @param deps.farmOf app.ts 注入：userId → 当前园子 id（无园子 → 403 FORBIDDEN）
 * @returns 无，只挂路由
 * @sideEffect 注册 `/operations`（POST/GET）、`/operations/:id`（GET/PUT/DELETE）、
 *   `/operations/:id/restore`（POST）、`/mutations`（POST）
 */
export async function registerOperationRoutes(app: FastifyInstance, deps: OperationRoutesDeps): Promise<void> {
  const { operations, farmOf } = deps

  /** 取当前用户的 farm。没有 farm 是 403（他还没建园），不是 500 */
  const ctxOf = async (req: FastifyRequest): Promise<AuthContext & { farmId: string; operationId: string }> => {
    const auth = authOf(req)
    const farmId = await farmOf(auth.userId)
    if (farmId === null) {
      throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园', hint: '先在「新增果园」里建一个' })
    }
    return { ...auth, farmId, operationId: idempotencyKey(req) }
  }

  /* ── 建 ── */
  /**
   * `POST /api/v1/operations` —— 新建一条农事记录。
   *
   * 谁调：农户端「记一笔」表单（前端 `createOperation` → `services/backend/entities.ts`）。
   * 请求体（`OperationBody`，`additionalProperties:false`）：`scopeId` 必填 uuid、`kind` 必填、
   *   `occurredOn` 必填 YYYY-MM-DD、`customLabel`≤12、`note`≤2000、
   *   `workedAreaMu`/`irrigationVolumeM3` 是三位小数**字符串**、`durationMinutes` 1..10080。
   *   请求头 `Idempotency-Key` 必填（≥8），直接当实体 id 用（重试不会写两条）。
   * 往下流：`operations.create({farmId,userId,operationId}, body)` → `INSERT INTO operations`
   *   → `assertScopeInFarm` 校验地块属于本园 → 追加 `change_log`。
   * 返回：HTTP 200 `{ok:true,data:{...row,duplicate},requestId}`。
   * 失败：字段问题 400 VALIDATION_FAILED（`details.fieldErrors`）；地块不是本园的 404。
   */
  app.post<{ Body: Static<typeof OperationBody> }>(
    '/api/v1/operations',
    { schema: { body: OperationBody }, preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const r = await operations.create(
        { farmId: c.farmId, userId: c.userId, operationId: c.operationId },
        { ...req.body, customLabel: req.body.customLabel ?? null }
      )
      return reply.send({ ok: true, data: { ...r.data, duplicate: r.duplicate }, requestId: String(req.id) })
    }
  )

  /* ── 列 ── */
  /**
   * `GET /api/v1/operations` —— 列农事记录（默认排除已删）。
   *
   * 谁调：农事列表页 / 启动时回填（前端 `listOperations`），需登录态。
   * 参数（都在 query，一律字符串）：`scopeId` 可选（地块过滤）、`from`/`to` 可选
   *   （按 `occurred_on` 闭区间）、`limit` 可选（服务端默认 100、上限 500）。
   * 往下流：`operations.list(farmId,opts)` → 查 `operations`（`deleted_at IS NULL`）。
   * 返回：HTTP 200 `{ok:true,data:{items:[OperationRow]},requestId}`，按作业日倒序。
   */
  app.get<{ Querystring: { scopeId?: string; from?: string; to?: string; limit?: string } }>(
    '/api/v1/operations',
    { preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const auth = authOf(req)
      const farmId = await farmOf(auth.userId)
      if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
      const rows = await operations.list(farmId, {
        ...(req.query.scopeId ? { scopeId: req.query.scopeId } : {}),
        ...(req.query.from ? { from: req.query.from } : {}),
        ...(req.query.to ? { to: req.query.to } : {}),
        ...(req.query.limit ? { limit: Number(req.query.limit) } : {}),
      })
      return reply.send({ ok: true, data: { items: rows }, requestId: String(req.id) })
    }
  )

  /* ── 读一条 ── */
  /**
   * `GET /api/v1/operations/:id` —— 读单条（前端 `getOperation`）。
   *
   * 参数：`id` 路径参数。查询自带 `farm_id` 条件，别人的 id 查出来是空 → 404，
   *   **不泄漏存在性**（AC06）。
   * 返回：HTTP 200 `{ok:true,data:OperationRow,requestId}`；不存在或已删 → 404 NOT_FOUND。
   */
  app.get<{ Params: { id: string } }>(
    '/api/v1/operations/:id',
    { preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const auth = authOf(req)
      const farmId = await farmOf(auth.userId)
      if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
      // ⚠️ 查询自带 farm_id 条件 —— 别人的 id 查出来是 null → 404，**不泄漏存在性**
      const row = await operations.get(farmId, req.params.id)
      if (!row) throw new ApiError('NOT_FOUND', { message: '找不到这条记录' })
      return reply.send({ ok: true, data: row, requestId: String(req.id) })
    }
  )

  /* ── 改（乐观锁） ── */
  /**
   * `PUT /api/v1/operations/:id` —— 全量替换一条，带乐观锁。
   *
   * 谁调：编辑页保存（前端 `replaceOperation`）。
   * 请求体 = `OperationBody` + 必填 `expectedVersion`（≥1，客户端手上那版）；头 `Idempotency-Key` 必填。
   * 往下流：`operations.replace(...)` → `UPDATE operations ... WHERE version=$expectedVersion`
   *   （影响 0 行时再查一次区分 NOT_FOUND 与 VERSION_CONFLICT）。
   * 返回：HTTP 200 `{ok:true,data:{...row,duplicate},requestId}`。
   * 失败：版本冲突 → **409 VERSION_CONFLICT + `details.currentVersion`**；记录没了 → 404。
   */
  app.put<{ Params: { id: string }; Body: Static<typeof ReplaceBody> }>(
    '/api/v1/operations/:id',
    { schema: { body: ReplaceBody }, preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const { expectedVersion, ...data } = req.body
      const r = await operations.replace(
        { farmId: c.farmId, userId: c.userId, operationId: c.operationId },
        req.params.id,
        expectedVersion,
        { ...data, customLabel: data.customLabel ?? null }
      )
      return reply.send({ ok: true, data: { ...r.data, duplicate: r.duplicate }, requestId: String(req.id) })
    }
  )

  /* ── 删（软删/回收站） ── */
  /**
   * `DELETE /api/v1/operations/:id` —— 软删除，进回收站（前端 `deleteOperation`）。
   *
   * 参数：`id` 路径参数；请求体只要 `{expectedVersion}`（≥1）；头 `Idempotency-Key` 必填。
   * 往下流：`operations.remove(...)` → `UPDATE ... SET deleted_at=now(), version=version+1`
   *   → 同一事务里追加 change_log（op=delete，客户端靠它删本地那条）。
   * 返回：HTTP 200 `{ok:true,data:{id,version,duplicate},requestId}`；冲突 409、没了 404。
   */
  app.delete<{ Params: { id: string }; Body: { expectedVersion: number } }>(
    '/api/v1/operations/:id',
    {
      schema: {
        body: Type.Object({ expectedVersion: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
      },
      preHandler: app.requireAuth,
    },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const r = await operations.remove(
        { farmId: c.farmId, userId: c.userId, operationId: c.operationId },
        req.params.id,
        req.body.expectedVersion
      )
      return reply.send({ ok: true, data: { ...r.data, duplicate: r.duplicate }, requestId: String(req.id) })
    }
  )

  /* ── 恢复 ── */
  /**
   * `POST /api/v1/operations/:id/restore` —— 从回收站恢复（前端 `restoreOperation`）。
   *
   * 参数：`id` 路径参数；请求体 `{expectedVersion}`；头 `Idempotency-Key` 必填。
   * 往下流：`operations.restore(...)` → `UPDATE ... SET deleted_at=NULL`，并**要求父地块还在**
   *   （SQL 里的 `EXISTS (scopes ... deleted_at IS NULL)`），否则影响 0 行 → 走冲突判定。
   * 返回：HTTP 200 `{ok:true,data:{...row,duplicate},requestId}`；冲突 409、没了 404。
   */
  app.post<{ Params: { id: string }; Body: { expectedVersion: number } }>(
    '/api/v1/operations/:id/restore',
    {
      schema: {
        body: Type.Object({ expectedVersion: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
      },
      preHandler: app.requireAuth,
    },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const r = await operations.restore(
        { farmId: c.farmId, userId: c.userId, operationId: c.operationId },
        req.params.id,
        req.body.expectedVersion
      )
      return reply.send({ ok: true, data: { ...r.data, duplicate: r.duplicate }, requestId: String(req.id) })
    }
  )

  /**
   * ── 批量 ──
   *
   * ⚠️ **AC13：逐条结果，一条失败不带垮其余**。
   *    业务校验失败的那条报 rejected，**其余照常成功** ——
   *    不能因为第 2 条不合法就把第 1、3 条一起回滚（那是离线同步最怕的行为：
   *    农户离线记的 10 条，有一条写错，全部丢了）。
   *
   * ⚠️ 每条**各自一个事务**（`runMutation` 内部就是），不是整批一个大事务。
   */
  /**
   * `POST /api/v1/mutations` —— 离线队列批量提交（最多 50 条命令/批，schema 卡 `maxItems:50`）。
   *
   * 谁调：前端同步层把离线记的农事一次性回放（`src/services/backend/entities.ts` 的批量通道）。
   * 请求体：`commands[]`，每条 `{operationId(uuid 幂等键), type, entityId?, expectedVersion?, data?}`；
   *   `type` 只能是 `operation.create`/`operation.replace`/`operation.delete` 三值之一。
   * 往下流：逐条调 `operations.create/replace/remove`（**各自一个事务**）。
   * 返回：HTTP 200 `{ok:true,data:{results:[{operationId,status,error?,entityId?,version?}]}}`，
   *   `status` 是 `applied`/`duplicate`/`rejected`；**始终 200**，单条失败只体现在该条的
   *   `rejected` + `error` 错误码上（AC13：一条失败不带垮其余）。
   */
  app.post<{ Body: Static<typeof BatchBody> }>(
    '/api/v1/mutations',
    { schema: { body: BatchBody }, preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const auth = authOf(req)
      const farmId = await farmOf(auth.userId)
      if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })

      const results: { operationId: string; status: 'applied' | 'duplicate' | 'rejected'; error?: string; entityId?: string; version?: number }[] = []
      for (const cmd of req.body.commands) {
        try {
          if (cmd.type === 'operation.create') {
            if (!cmd.data) throw new ApiError('VALIDATION_FAILED', { message: 'create 要带 data' })
            const r = await operations.create(
              { farmId, userId: auth.userId, operationId: cmd.operationId },
              { ...cmd.data, customLabel: cmd.data.customLabel ?? null }
            )
            results.push({ operationId: cmd.operationId, status: r.duplicate ? 'duplicate' : 'applied', entityId: r.entityId, version: r.version })
          } else if (cmd.type === 'operation.replace') {
            if (!cmd.data || !cmd.entityId || !cmd.expectedVersion) throw new ApiError('VALIDATION_FAILED', { message: 'replace 要带 entityId/expectedVersion/data' })
            const r = await operations.replace(
              { farmId, userId: auth.userId, operationId: cmd.operationId },
              cmd.entityId,
              cmd.expectedVersion,
              { ...cmd.data, customLabel: cmd.data.customLabel ?? null }
            )
            results.push({ operationId: cmd.operationId, status: r.duplicate ? 'duplicate' : 'applied', entityId: r.entityId, version: r.version })
          } else {
            if (!cmd.entityId || !cmd.expectedVersion) throw new ApiError('VALIDATION_FAILED', { message: 'delete 要带 entityId/expectedVersion' })
            const r = await operations.remove(
              { farmId, userId: auth.userId, operationId: cmd.operationId },
              cmd.entityId,
              cmd.expectedVersion
            )
            results.push({ operationId: cmd.operationId, status: r.duplicate ? 'duplicate' : 'applied', entityId: r.entityId, version: r.version })
          }
        } catch (e) {
          // ⚠️ **逐条捕获**：这一条失败只影响这一条
          const code = e instanceof ApiError ? e.code : 'INTERNAL'
          results.push({ operationId: cmd.operationId, status: 'rejected', error: code })
        }
      }
      return reply.send({ ok: true, data: { results }, requestId: String(req.id) })
    }
  )
}
