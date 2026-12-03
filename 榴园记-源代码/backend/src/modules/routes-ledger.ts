/**
 * 收支 / 采收 / 任务 / 果园 的 HTTP 路由。
 *
 * ⚠️ 全部挂在 `app.requireAuth` 后面 —— 显式列出"哪些接口要登录"，
 *    不做全局 hook（那会把 /health 和 /auth 也拦掉）。
 *
 * ⚠️ 幂等键统一从 `Idempotency-Key` 头取，映射到 `operationId`。
 */
import { Type, type Static } from '@sinclair/typebox'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { authOf } from '../plugins/auth-guard.ts'
import { ApiError } from '../plugins/errors.ts'
import type { HarvestService } from './harvests/service.ts'
import type { LedgerService } from './ledger/service.ts'
import type { ObservationService } from './observations/service.ts'
import type { ScopeService } from './farms/service.ts'
import type { TasksService } from './tasks/service.ts'
import { listTrash, restoreSoftDeleted, softDelete } from '../shared/soft-delete.ts'
import { checkScopeDeletable, checkScopeRestorable } from './farms/service.ts'

/* ── 复用的字段类型。与 contracts 的 format.ts 正则同口径（这里带 ^$ 才是整串匹配） ── */
const DateStr = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })
const Dec2 = Type.String({ pattern: '^(0|[1-9]\\d{0,8})\\.\\d{2}$' })
const Dec3 = Type.String({ pattern: '^(0|[1-9]\\d{0,8})\\.\\d{3}$' })
const Uuid = Type.String({ format: 'uuid' })

/** 收支请求体。`additionalProperties:false` —— 多带一个字段就是 400，不是静默丢弃 */
const LedgerBody = Type.Object(
  {
    scopeId: Uuid,
    direction: Type.Union([Type.Literal('expense'), Type.Literal('income')]),
    category: Type.String(),
    amount: Dec2,
    occurredOn: DateStr,
    occurredTime: Type.Optional(Type.Union([Type.String({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }), Type.Null()])),
    counterparty: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
    relatedOperationId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    relatedHarvestId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    note: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
  },
  { additionalProperties: false }
)

/** 采收请求体。`weightKg` 与 `weightJin` 由 service 二选一校验，路由不做业务判断 */
const HarvestBody = Type.Object(
  {
    scopeId: Uuid,
    occurredOn: DateStr,
    weightKg: Type.Optional(Dec3),
    weightJin: Type.Optional(Dec3),
    grade: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()])),
    note: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
  },
  { additionalProperties: false }
)

/** 任务请求体。**没有 status / completedAt** —— 改状态只能走 `/tasks/:id/status` */
const TaskBody = Type.Object(
  {
    scopeId: Uuid,
    title: Type.String({ minLength: 1, maxLength: 80 }),
    dueOn: DateStr,
    note: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
  },
  { additionalProperties: false }
)

/** 建地块请求体（只建 block/tree；plot 由建园流程自己开） */
const ScopeBody = Type.Object(
  {
    kind: Type.Union([Type.Literal('block'), Type.Literal('tree')]),
    parentId: Uuid,
    label: Type.String({ minLength: 1, maxLength: 80 }),
    // ⚠️ 缺省是 null，**不是**任何默认品种
    cultivar: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
    lat: Type.Optional(Type.Union([Type.Number({ minimum: -90, maximum: 90 }), Type.Null()])),
    lon: Type.Optional(Type.Union([Type.Number({ minimum: -180, maximum: 180 }), Type.Null()])),
    areaMu: Type.Optional(Type.Union([Dec3, Type.Null()])),
    plantedOn: Type.Optional(Type.Union([Type.String({ pattern: '^\\d{4}-\\d{2}(-\\d{2})?$' }), Type.Null()])),
    plantingPrecision: Type.Optional(Type.Union([Type.Union([Type.Literal('day'), Type.Literal('month')]), Type.Null()])),
    traits: Type.Optional(Type.Array(Type.String({ maxLength: 40 }), { maxItems: 12 })),
    reportedHealth: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  },
  { additionalProperties: false }
)

/** 删除/恢复共用的请求体：只带一个版本号，用来做乐观锁 */
const VersionBody = Type.Object({ expectedVersion: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })

export interface ExtraRoutesDeps {
  pool: import('pg').Pool
  ledger: LedgerService
  harvests: HarvestService
  tasks: TasksService
  scopes: ScopeService
  /**
   * ⚠️ **拍照识别记录**。
   *
   *    Service 早就写好了（`modules/observations/service.ts`，含 scope 校验、
   *    媒体校验、supersedes），但**一直没接路由** ——
   *    于是拍照结果只写前端内存，**刷新就没了**，
   *    用户看到的"示例结果挂不到当前区域"就是这个原因。
   */
  observations: ObservationService
  farmOf: (userId: string) => Promise<string | null>
}

/**
 * 取幂等键。
 * @param req 当前请求，值来自 `Idempotency-Key` 头（前端 request 层自动补 uuid）
 * @returns 长度 ≥8 的字符串，当作 `operationId` 传给 service
 * @throws ApiError VALIDATION_FAILED —— 缺头或太短（幂等是硬要求，不能省）
 */
function idem(req: FastifyRequest): string {
  const v = req.headers['idempotency-key']
  if (typeof v !== 'string' || v.length < 8) {
    throw new ApiError('VALIDATION_FAILED', { message: '缺少 Idempotency-Key', hint: '每次变更都要带；重试保持不变' })
  }
  return v
}

/**
 * 注册收支/采收/任务/地块/回收站/识别记录这几组路由（全部挂 `preHandler: app.requireAuth`）。
 * @param app Fastify 实例，由 app.ts 在 `registerAuthGuard` **之后**调用
 * @param deps 五个 service + `farmOf`（userId → 当前园子 id，只在 app.ts 里查一次 `farms`）
 * @sideEffect 注册路由；每个变更类路由都会从 pool 借连接、跑事务、再归还
 */
export async function registerExtraRoutes(app: FastifyInstance, deps: ExtraRoutesDeps): Promise<void> {
  const { ledger, harvests, tasks, scopes, observations, farmOf } = deps

  // 每个变更路由的开场：验登录 → 找园子 → 取幂等键，缺一样就抛对应的 ApiError
  const ctxOf = async (req: FastifyRequest) => {
    const auth = authOf(req)
    const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园', hint: '先建一个果园' })
    return { farmId, userId: auth.userId, operationId: idem(req) }
  }

  /* ── 收支 ── */
  /**
   * POST /api/v1/ledger-entries —— 记一笔收支。
   * 调用方：src/services/backend/entities.ts 的 createLedgerEntry（记一笔 / 账本页）
   * 请求体（`additionalProperties:false`，多一个字段直接 400）：
   *   scopeId 必填 uuid；direction 必填 enum expense|income；
   *   category 必填字符串（服务层按 `LEDGER_CATEGORIES` 白名单校验，库里没有 CHECK）
   *   amount 必填两位小数字符串；occurredOn 必填 YYYY-MM-DD；occurredTime 可选 HH:mm|null
   *   counterparty 可选 ≤120；relatedOperationId / relatedHarvestId 可选 uuid；note 可选 ≤2000
   * 往下走：ctxOf 取 farmId 与 Idempotency-Key → ledger.create → 写 `ledger_entries` + change_log + 回执
   * 成功：{ ok:true, data:{ duplicate, entityId, version, changeSequence, data }, requestId }
   * 失败：统一信封（HTTP 4xx + ok:false + code）。缺幂等键 VALIDATION_FAILED、没园子 FORBIDDEN、
   *   版本不符 VERSION_CONFLICT、同操作号换了内容 IDEMPOTENCY_CONFLICT
   */
  app.post<{ Body: Static<typeof LedgerBody> }>(
    '/api/v1/ledger-entries', { schema: { body: LedgerBody }, preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const r = await ledger.create({ farmId: c.farmId, userId: c.userId, operationId: c.operationId }, req.body)
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )
  /**
   * GET /api/v1/ledger-entries —— 列收支（按发生日倒序）。
   * 调用方：entities.ts 的 listLedgerEntries（账本页）
   * 查询参数：scopeId 可选，不传就是整个园子的
   * 往下走：ledger.list(farmId, scopeId) 读 `ledger_entries`（不含已删行）
   * 成功：{ ok:true, data:{ items }, requestId }；没园子 FORBIDDEN。**读不需要幂等键**
   */
  app.get('/api/v1/ledger-entries', { preHandler: app.requireAuth }, async (req, reply: FastifyReply) => {
    const auth = authOf(req); const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
    const q = req.query as { scopeId?: string }
    return reply.send({ ok: true, data: { items: await ledger.list(farmId, q.scopeId) }, requestId: String(req.id) })
  })
  /**
   * PUT /api/v1/ledger-entries/:id —— 整条替换一笔收支（乐观锁）。
   * 调用方：前端暂时没有对应函数（entities.ts 只接了 create/list/summary）
   * 请求体 = LedgerBody 全部字段 + expectedVersion（必填整数 ≥1），其余同上
   * 往下走：ledger.replace(ctx, :id, expectedVersion, 其余字段) → `ledger_entries` 按 version 条件更新
   * 成功：MutationOk；失败：NOT_FOUND（含已删）/ VERSION_CONFLICT（带 currentVersion）
   */
  app.put<{ Params: { id: string }; Body: Static<typeof LedgerBody> & { expectedVersion: number } }>(
    '/api/v1/ledger-entries/:id',
    {
      schema: {
        body: Type.Composite(
          [LedgerBody, Type.Object({ expectedVersion: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })],
          { additionalProperties: false }
        ),
      },
      preHandler: app.requireAuth,
    },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const { expectedVersion, ...data } = req.body
      const r = await ledger.replace({ farmId: c.farmId, userId: c.userId, operationId: c.operationId }, req.params.id, expectedVersion, data)
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )
  /** ⚠️ 汇总是**读**，不需要幂等键 */
  /**
   * GET /api/v1/ledger-summary —— 收支汇总（总收入/总支出/净额/亩均/斤均）。
   * 调用方：entities.ts 的 ledgerSummary（账本页顶部卡片）
   * 查询参数：scopeId 可选
   * 往下走：ledger.summary(farmId, scopeId) 聚合 `ledger_entries` 与 `harvests`
   * 成功：{ ok:true, data:{ …各分项均为两位/三位小数字符串 }, requestId }
   */
  app.get('/api/v1/ledger-summary', { preHandler: app.requireAuth }, async (req, reply: FastifyReply) => {
    const auth = authOf(req); const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
    const q = req.query as { scopeId?: string }
    return reply.send({ ok: true, data: await ledger.summary(farmId, q.scopeId), requestId: String(req.id) })
  })

  /* ── 采收 ── */
  /**
   * POST /api/v1/harvests —— 记一次采收。
   * 调用方：前端暂无对应函数（entities.ts 没接 harvests，这一组留给采收页/管理端）
   * 请求体：scopeId 必填 uuid；occurredOn 必填 YYYY-MM-DD；
   *   weightKg / weightJin **二选一**（都是三位小数字符串，斤按 1 斤 = 0.5 kg 精确换算）；
   *   grade 可选 ≤40；note 可选 ≤2000
   * 往下走：harvests.create → `harvests.weight_kg`（numeric）+ change_log
   * 成功：MutationOk；失败：两个重量都没给或都给了 → VALIDATION_FAILED（fieldErrors 指到 weightJin）
   */
  app.post<{ Body: Static<typeof HarvestBody> }>(
    '/api/v1/harvests', { schema: { body: HarvestBody }, preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const r = await harvests.create(
        { farmId: c.farmId, userId: c.userId, operationId: c.operationId },
        // ⚠️ `exactOptionalPropertyTypes: true` 下不能把 undefined 塞给可选属性 ——
        //    要么带上这个键，要么整个不带。这里按"有没有值"决定带不带。
        {
          scopeId: req.body.scopeId,
          occurredOn: req.body.occurredOn,
          ...(req.body.weightKg !== undefined ? { weightKg: req.body.weightKg } : {}),
          ...(req.body.weightJin !== undefined ? { weightJin: req.body.weightJin } : {}),
          ...(req.body.grade !== undefined ? { grade: req.body.grade } : {}),
          ...(req.body.note !== undefined ? { note: req.body.note } : {}),
        }
      )
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )
  /**
   * GET /api/v1/harvests —— 列采收记录。
   * 调用方：前端暂无；查询参数 scopeId 可选；读 `harvests` 未删行
   * 成功：{ ok:true, data:{ items }, requestId }
   */
  app.get('/api/v1/harvests', { preHandler: app.requireAuth }, async (req, reply: FastifyReply) => {
    const auth = authOf(req); const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
    const q = req.query as { scopeId?: string }
    return reply.send({ ok: true, data: { items: await harvests.list(farmId, q.scopeId) }, requestId: String(req.id) })
  })

  /**
   * PUT /api/v1/harvests/:id —— 整条替换一次采收（乐观锁）。
   * 请求体 = HarvestBody 全部字段 + expectedVersion（整数 ≥1）；weightKg/weightJin 同样二选一
   * 往下走：harvests.replace → `harvests` 按 version 条件更新；成功返回 MutationOk
   */
  app.put<{ Params: { id: string }; Body: Static<typeof HarvestBody> & { expectedVersion: number } }>(
    '/api/v1/harvests/:id',
    {
      schema: {
        body: Type.Composite(
          [HarvestBody, Type.Object({ expectedVersion: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })],
          { additionalProperties: false }
        ),
      },
      preHandler: app.requireAuth,
    },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const { expectedVersion, ...data } = req.body
      const r = await harvests.replace(
        { farmId: c.farmId, userId: c.userId, operationId: c.operationId },
        req.params.id, expectedVersion,
        {
          scopeId: data.scopeId, occurredOn: data.occurredOn,
          ...(data.weightKg !== undefined ? { weightKg: data.weightKg } : {}),
          ...(data.weightJin !== undefined ? { weightJin: data.weightJin } : {}),
          ...(data.grade !== undefined ? { grade: data.grade } : {}),
          ...(data.note !== undefined ? { note: data.note } : {}),
        }
      )
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )

  /* ── 任务 ── */
  /**
   * POST /api/v1/tasks —— 建一条农事任务。
   * 调用方：entities.ts 的 createTask（任务页"加一条"）
   * 请求体：scopeId 必填 uuid；title 必填 1–80 字；dueOn 必填 YYYY-MM-DD；note 可选 ≤2000
   * 往下走：tasks.create → `tasks`（status 由库默认 open）+ change_log
   * 成功：MutationOk；失败：统一信封（VALIDATION_FAILED / FORBIDDEN / IDEMPOTENCY_CONFLICT）
   */
  app.post<{ Body: Static<typeof TaskBody> }>(
    '/api/v1/tasks', { schema: { body: TaskBody }, preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const r = await tasks.create({ farmId: c.farmId, userId: c.userId, operationId: c.operationId }, req.body)
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )
  /**
   * GET /api/v1/tasks —— 列任务。
   * 调用方：entities.ts 的 listTasks（任务页列表）；查询参数 status 可选（open|done|cancelled）
   * 往下走：tasks.list(farmId, status) 读 `tasks` 未删行
   * 成功：{ ok:true, data:{ items }, requestId }
   */
  app.get('/api/v1/tasks', { preHandler: app.requireAuth }, async (req, reply: FastifyReply) => {
    const auth = authOf(req); const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
    const q = req.query as { status?: string }
    return reply.send({ ok: true, data: { items: await tasks.list(farmId, q.status as never) }, requestId: String(req.id) })
  })
  /**
   * 改标题/截止日/备注。
   * ⚠️ **Schema 里没有 `status` 和 `completedAt`** —— 客户端传会被拒，
   *    状态只能走下面的 `/status`（那里才按目标状态设 completed_at，AC22）。
   */
  /**
   * PUT /api/v1/tasks/:id —— 改任务的标题/截止日/备注（乐观锁）。
   * 调用方：前端暂无；请求体 = TaskBody + expectedVersion（整数 ≥1）
   * 往下走：tasks.replace → `tasks` 按 version 条件更新；成功返回 MutationOk
   */
  app.put<{ Params: { id: string }; Body: Static<typeof TaskBody> & { expectedVersion: number } }>(
    '/api/v1/tasks/:id',
    {
      schema: {
        body: Type.Composite(
          [TaskBody, Type.Object({ expectedVersion: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })],
          { additionalProperties: false }
        ),
      },
      preHandler: app.requireAuth,
    },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const { expectedVersion, ...data } = req.body
      const r = await tasks.replace({ farmId: c.farmId, userId: c.userId, operationId: c.operationId }, req.params.id, expectedVersion, data)
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )

  /** 改状态。⚠️ 请求体**只接 status** —— `completedAt` 由服务端按状态设（AC22） */
  /**
   * POST /api/v1/tasks/:id/status —— 改任务状态（唯一能改 status 的入口）。
   * 调用方：entities.ts 的 setTaskStatus（任务卡片上的"完成/取消"）
   * 请求体：expectedVersion 整数 ≥1；status enum open|done|cancelled（多传 completedAt 会被 400）
   * 往下走：tasks.setStatus → `tasks.status` 与 `tasks.completed_at` **成对**更新（done 才有完成时间）
   * 成功：MutationOk；失败：VERSION_CONFLICT / NOT_FOUND
   */
  app.post<{ Params: { id: string }; Body: { expectedVersion: number; status: string } }>(
    '/api/v1/tasks/:id/status',
    {
      schema: {
        body: Type.Object(
          { expectedVersion: Type.Integer({ minimum: 1 }), status: Type.Union([Type.Literal('open'), Type.Literal('done'), Type.Literal('cancelled')]) },
          { additionalProperties: false } // ⚠️ 客户端传 completedAt 会被这里拒掉
        ),
      },
      preHandler: app.requireAuth,
    },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const r = await tasks.setStatus(
        { farmId: c.farmId, userId: c.userId, operationId: c.operationId },
        req.params.id, req.body.expectedVersion, req.body.status as never
      )
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )

  /* ── 删 / 恢复 / 回收站（四类实体共用一套） ──
     ⚠️ 路径形状统一：`{资源}/:id` + `{资源}/:id/restore`。
        各写一套容易漏掉"删除前查依存""恢复时重做约束"这类规则。 */
  // ⚠️ **operations 不在这个循环里** —— 它在 operations/routes.ts 已经有自己的
  //    DELETE/restore（那套还带作用域校验）。放进来会 `Method 'DELETE' already declared`
  //    —— 实测启动直接失败，5 条测试全红。
  const trashTargets: [string, 'ledger_entry' | 'harvest' | 'task'][] = [
    ['ledger-entries', 'ledger_entry'],
    ['harvests', 'harvest'],
    ['tasks', 'task'],
  ]
  /**
   * 循环生成两族路由（ledger-entries / harvests / tasks 各一对）：
   *   DELETE /api/v1/{资源}/:id —— 软删除，请求体 { expectedVersion }，写 `deleted_at`
   *   POST   /api/v1/{资源}/:id/restore —— 从回收站恢复，请求体同上
   * 调用方：前端暂无（农户端的删除目前只接了 /operations 那套）
   * 往下走：shared/soft-delete.ts 的 softDelete / restoreSoftDeleted，靠 `entity` 选表
   * 成功：{ ok:true, data:{ id, version }, requestId }；失败：HAS_DEPENDENTS / NOT_FOUND / VERSION_CONFLICT
   * ⚠️ 连接从 pool 借出、finally 释放 —— 这两个函数要拿 client 跑事务
   */
  for (const [path, entity] of trashTargets) {
    app.delete<{ Params: { id: string }; Body: Static<typeof VersionBody> }>(
      `/api/v1/${path}/:id`,
      { schema: { body: VersionBody }, preHandler: app.requireAuth },
      async (req, reply: FastifyReply) => {
        const c = await ctxOf(req)
        const client = await deps.pool.connect()
        try {
          const r = await softDelete({ farmId: c.farmId, userId: c.userId, operationId: c.operationId }, entity, req.params.id, req.body.expectedVersion, { client })
          return reply.send({ ok: true, data: r, requestId: String(req.id) })
        } finally { client.release() }
      }
    )
    app.post<{ Params: { id: string }; Body: Static<typeof VersionBody> }>(
      `/api/v1/${path}/:id/restore`,
      { schema: { body: VersionBody }, preHandler: app.requireAuth },
      async (req, reply: FastifyReply) => {
        const c = await ctxOf(req)
        const client = await deps.pool.connect()
        try {
          const r = await restoreSoftDeleted({ farmId: c.farmId, userId: c.userId, operationId: c.operationId }, entity, req.params.id, req.body.expectedVersion, { client })
          return reply.send({ ok: true, data: r, requestId: String(req.id) })
        } finally { client.release() }
      }
    )
  }

  /* ── 片区/树的删与恢复 ──
     ⚠️ 单独挂而不是进上面的通用循环 —— 它要带**规格 02 §2.1 第 7/8/9 条**的检查：
        · 删 block/tree 前：无活跃子节点 + **无任何业务行（含回收站）**
        · 最后一个活 block 不能删
        · 恢复前：父级不能是已删/已归档
     通用循环里那几个实体没有这些依赖。 */
  /**
   * DELETE /api/v1/scopes/:id —— 删片区/树。
   * 调用方：前端暂无；请求体 { expectedVersion }
   * 往下走：softDelete('scope', …) + `checkScopeDeletable`（无活跃子节点、无任何业务行含回收站、
   *   最后一个活片区不能删）→ 写 `scopes.deleted_at`
   * 成功：{ ok:true, data:{ id, version } }；失败：HAS_DEPENDENTS（hint 说明挂在哪）/ VERSION_CONFLICT
   */
  app.delete<{ Params: { id: string }; Body: Static<typeof VersionBody> }>(
    '/api/v1/scopes/:id',
    { schema: { body: VersionBody }, preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const client = await deps.pool.connect()
      try {
        const r = await softDelete({ farmId: c.farmId, userId: c.userId, operationId: c.operationId }, 'scope', req.params.id, req.body.expectedVersion, {
          client,
          checkDependents: (cl, farmId, id) => checkScopeDeletable(cl, farmId, id),
        })
        return reply.send({ ok: true, data: r, requestId: String(req.id) })
      } finally { client.release() }
    }
  )
  /**
   * POST /api/v1/scopes/:id/restore —— 从回收站恢复片区/树。
   * 请求体 { expectedVersion }；先过 `checkScopeRestorable`（父级不能是已删/已归档）
   * 失败：DEPENDENCY_MISSING（hint 说明卡在哪）/ NOT_FOUND / VERSION_CONFLICT
   */
  app.post<{ Params: { id: string }; Body: Static<typeof VersionBody> }>(
    '/api/v1/scopes/:id/restore',
    { schema: { body: VersionBody }, preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const client = await deps.pool.connect()
      try {
        const r = await restoreSoftDeleted({ farmId: c.farmId, userId: c.userId, operationId: c.operationId }, 'scope', req.params.id, req.body.expectedVersion, {
          client,
          checkRestorable: (cl, farmId, id) => checkScopeRestorable(cl, farmId, id),
        })
        return reply.send({ ok: true, data: r, requestId: String(req.id) })
      } finally { client.release() }
    }
  )

  /* ── 统一回收站 ── */
  /**
   * GET /api/v1/trash —— 统一回收站（五张表的已删行合并）。
   * 调用方：entities.ts 的 listTrash（回收站页）
   * 往下走：shared/soft-delete.ts 的 listTrash(client, farmId) —— 只查摘要，不查正文
   * 成功：{ ok:true, data:{ items:[{ entity, id, label, deletedAt, version, daysLeft }] } }
   */
  app.get('/api/v1/trash', { preHandler: app.requireAuth }, async (req, reply: FastifyReply) => {
    const auth = authOf(req); const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
    const client = await deps.pool.connect()
    try {
      return reply.send({ ok: true, data: { items: await listTrash(client, farmId) }, requestId: String(req.id) })
    } finally { client.release() }
  })

  /* ── 果园/片区/树 ── */
  /**
   * POST /api/v1/scopes —— 建片区（block）或树（tree）。
   * 调用方：entities.ts 的 createScope；页面里是建园引导、garden-actions、tree-actions
   * 请求体：kind 必填 enum block|tree；parentId 必填 uuid；label 必填 1–80；
   *   cultivar 可选 ≤80；lat/lon 可选数字（±90 / ±180）；areaMu 可选三位小数；
   *   plantedOn 可选 YYYY-MM 或 YYYY-MM-DD；plantingPrecision 可选 day|month；
   *   traits 可选 ≤12 条、每条 ≤40；reportedHealth 可选（字符串，库 CHECK 限定三种）
   * 往下走：scopes.create → `scopes`（kind/parent_id/label…）+ change_log；规划字段打包成 `planted`
   * 成功：MutationOk；失败：NOT_FOUND（上级地块不存在）/ VALIDATION_FAILED（名字超长、半坐标、
   *   种植日在未来、给非树传了树专属字段）—— 都带 details.fieldErrors 指到具体格子
   */
  app.post<{ Body: Static<typeof ScopeBody> }>(
    '/api/v1/scopes', { schema: { body: ScopeBody }, preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const r = await scopes.create(
        { farmId: c.farmId, userId: c.userId, operationId: c.operationId },
        { ...req.body, planted: { plantedOn: req.body.plantedOn ?? null, plantingPrecision: req.body.plantingPrecision ?? null } }
      )
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )
  /**
   * GET /api/v1/scopes —— 列地块（果园页的一棵树）。
   * 调用方：entities.ts 的 listScopes；backend/to-store-shape.ts 拿它拼 store
   * 查询参数：kind 可选（plot|block|tree）、parentId 可选
   * 往下走：scopes.list(farmId, kind, parentId) 读 `scopes` 未删行
   * 成功：{ ok:true, data:{ items }, requestId }
   */
  app.get('/api/v1/scopes', { preHandler: app.requireAuth }, async (req, reply: FastifyReply) => {
    const auth = authOf(req); const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
    const q = req.query as { kind?: string; parentId?: string }
    return reply.send({
      ok: true,
      data: { items: await scopes.list(farmId, q.kind as never, q.parentId) },
      requestId: String(req.id),
    })
  })
  /**
   * 改一个地块。
   * ⚠️ **建园引导用它** —— 用户在新手引导里填的名字/备注/坐标写回根 plot。
   *    没有它的话引导页只能"看起来保存了"。
   */
  /**
   * PUT /api/v1/scopes/:id —— 改一个地块（部分字段，乐观锁）。
   * 调用方：entities.ts 的 updateScope；页面里是建园引导（把名字/坐标写回根 plot）、garden-actions、tree-actions
   * 请求体：expectedVersion 必填整数 ≥1；label 1–80；cultivar ≤80；note ≤500；lat/lon；areaMu（三位小数）；
   *   traits ≤12 条 ≤40 字；reportedHealth enum normal|needs_attention|unknown|null（跟库 CHECK 一致）
   * 往下走：scopes.replace(ctx, :id, expectedVersion, 其余字段) → `scopes` 按 version 条件更新
   * 成功：MutationOk；失败：VERSION_CONFLICT（带 currentVersion）/ NOT_FOUND / VALIDATION_FAILED
   */
  app.put<{ Params: { id: string } }>(
    '/api/v1/scopes/:id',
    {
      schema: {
        body: Type.Object(
          {
            expectedVersion: Type.Integer({ minimum: 1 }),
            label: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
            cultivar: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
            note: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
            lat: Type.Optional(Type.Union([Type.Number({ minimum: -90, maximum: 90 }), Type.Null()])),
            lon: Type.Optional(Type.Union([Type.Number({ minimum: -180, maximum: 180 }), Type.Null()])),
            areaMu: Type.Optional(Type.Union([Dec3, Type.Null()])),
            // ⚠️ 树的属性：词条上限 / 健康状态词表跟 DB 的 CHECK 一致
            traits: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { maxItems: 12 })),
            reportedHealth: Type.Optional(
              Type.Union([Type.Literal('normal'), Type.Literal('needs_attention'), Type.Literal('unknown'), Type.Null()])
            ),
          },
          { additionalProperties: false }
        ),
      },
      preHandler: app.requireAuth,
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const c = await ctxOf(req)
      // ⚠️ 这里用 `FastifyRequest`（不带泛型）而不是 `FastifyRequest<{Params…}>` ——
      //    带泛型时跟 `RouteHandlerMethod` 的签名对不上（TS2345）。
      //    ⚠️ 代价是 `req.body` / `req.params` 要自己断言 —— 但**校验已经由 Schema 做过了**，
      //       这里只是把它取出来，不是第二道校验
      const params = req.params as { id: string }
      const body = req.body as { expectedVersion: number } & Record<string, unknown>
      const { expectedVersion, ...data } = body
      const r = await scopes.replace(
        { farmId: c.farmId, userId: c.userId, operationId: c.operationId },
        params.id,
        expectedVersion,
        data as Parameters<typeof scopes.replace>[3]
      )
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )

  /**
   * GET /api/v1/scopes/:id —— 读单个地块（含已删？不含：service 只查未删行）。
   * 调用方：entities.ts 里按 id 取单条的路径（详情/刷新局部）
   * 成功：{ ok:true, data: ScopeRow, requestId }；没有这条 NOT_FOUND（跨账号也是 404，不泄漏存在性）
   */
  app.get<{ Params: { id: string } }>('/api/v1/scopes/:id', { preHandler: app.requireAuth }, async (req, reply: FastifyReply) => {
    const auth = authOf(req); const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
    const row = await scopes.get(farmId, req.params.id)
    if (!row) throw new ApiError('NOT_FOUND', { message: '找不到这个地块' })
    return reply.send({ ok: true, data: row, requestId: String(req.id) })
  })

  /* ── 拍照识别记录（observations） ──
     ⚠️ **为什么要有这一组**：
        `observations` 表和 `ObservationService` 早就写好了，但**没接路由** ——
        于是拍照/示例的结果只写前端内存，**刷新就没了**，
        现象就是用户说的"示例没法正确挂到当前区域"（其实压根没落库）。
     ⚠️ scope 只能是 block/tree（service 里校验），不能挂果实 ——
        果实是这次识别的**产物**，不是它的上级。
  */

  /** 识别记录请求体。字段语义见各项注释；`fruits` 的 `defects` 用 Nullable(Array) 是为了区分"不判"与"判过没问题" */
  const ObservationBody = Type.Object({
    scopeId: Type.String({ format: 'uuid' }),
    /** ⚠️ 拍摄时间，**不是上传时间**（农户晚上整理白天拍的照片很常见） */
    capturedAt: Type.String({ format: 'date-time' }),
    /** 可为 null —— 人工判断可以没有照片 */
    mediaId: Type.Optional(Type.Union([Type.String({ format: 'uuid' }), Type.Null()])),
    task: Type.Union([
      Type.Literal('phenology_detection'),
      Type.Literal('disease_classification'),
      Type.Literal('manual_stage'),
    ]),
    source: Type.Union([Type.Literal('device_model'), Type.Literal('manual')]),
    modelId: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
    modelVersion: Type.Optional(Type.Union([Type.String({ maxLength: 60 }), Type.Null()])),
    status: Type.Union([Type.Literal('accepted'), Type.Literal('abstained')]),
    stage: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()])),
    confidence: Type.Optional(Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()])),
    diseaseClass: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
    /** ⚠️ abstained 时**必填**（库里有约束）—— 模型答不上来要说清为什么 */
    reason: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
    supersedesObservationId: Type.Optional(Type.Union([Type.String({ format: 'uuid' }), Type.Null()])),
    /**
     * 这次识别检出的果实。
     * ⚠️ **不传 = 这次没检出果**（整树模式常见），不是"没这个功能"。
     * ⚠️ `defects` 的 `null` 和 `[]` 是**两件事**（不判缺陷 / 判过没问题），
     *    所以它是 `Nullable(Array)` 而不是"数组可为空"。
     */
    fruits: Type.Optional(
      Type.Array(
        Type.Object({
          stage: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()])),
          sizeGrade: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
          diameterMm: Type.Optional(Type.Union([Type.Number({ minimum: 0, maximum: 9999 }), Type.Null()])),
          defects: Type.Optional(Type.Union([Type.Array(Type.String({ maxLength: 40 })), Type.Null()])),
          /** ⚠️ 归一化检测框，0~1。越界会被库约束拒（不是静默截断） */
          box: Type.Object({
            x: Type.Number({ minimum: 0, maximum: 1 }),
            y: Type.Number({ minimum: 0, maximum: 1 }),
            w: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
            h: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
          }),
          confidence: Type.Number({ minimum: 0, maximum: 1 }),
        }),
        { maxItems: 200 }
      )
    ),
  })

  /**
   * POST /api/v1/observations —— 落一条拍照识别记录（识别结论 + 检出的果）。
   * 调用方：entities.ts 的 createObservation；上游是 store/vision-actions.ts（拍照/示例结果）
   * 请求体要点（完整逐字段见上方的 ObservationBody 定义）：
   *   scopeId 必填 uuid（只能 block/tree）；capturedAt 必填 date-time（拍摄时间不是上传时间）；
   *   task 必填 enum；source 必填 device_model|manual；status 必填 accepted|abstained；
   *   mediaId / modelId / modelVersion / stage / confidence / diseaseClass / reason / supersedesObservationId 可选或可 null；
   *   fruits 可选（不传 = 这次没检出果；`defects` 的 null 与 [] 是两件事），每项 box 是 0~1 归一化框
   * 往下走：observations.create → `observations` + `observation_fruits`，并校验 scope/媒体归属
   * 成功：{ ok:true, data: MutationOk, requestId }；失败：VALIDATION_FAILED / NOT_FOUND（媒体或地块不归你）
   */
  app.post<{ Body: Static<typeof ObservationBody> }>(
    '/api/v1/observations',
    { schema: { body: ObservationBody }, preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const c = await ctxOf(req)
      const r = await observations.create(
        { farmId: c.farmId, userId: c.userId, operationId: c.operationId },
        req.body as never
      )
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )

  /**
   * 列出识别记录。
   * ⚠️ **`scopeId` 可选**：不传就返回整个园子的（首页/浏览页要按园子看）。
   */
  /**
   * GET /api/v1/observations —— 列识别记录。
   * 调用方：entities.ts 的 listObservations（首页/浏览页）
   * 查询参数 scopeId 可选：不传返回整个园子的
   * 往下走：observations.list(farmId, scopeId) 读 `observations`
   * 成功：{ ok:true, data: 行数组（注意这组不包 items）, requestId }
   */
  app.get<{ Querystring: { scopeId?: string } }>(
    '/api/v1/observations',
    { preHandler: app.requireAuth },
    async (req, reply: FastifyReply) => {
      const auth = authOf(req)
      const farmId = await farmOf(auth.userId)
      if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
      const rows = await observations.list(farmId, req.query.scopeId ?? undefined)
      return reply.send({ ok: true, data: rows, requestId: String(req.id) })
    }
  )

}
