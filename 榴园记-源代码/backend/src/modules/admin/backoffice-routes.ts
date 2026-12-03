/**
 * 后台其余几张表的接口：操作日志 / 来源库 / 行情 / 区域观测 / 管理员 / 台账。
 *
 * ⚠️ 跟内容那几个接口同一套规矩：
 *    · 全部挂 `requireAdmin`（农户 token 必须 401）
 *    · 写操作 **业务数据 + 操作日志同事务**（`shared/tx.ts`）
 *    · 被业务规则拒掉的那次在**事务外**补记（同事务里记会跟着回滚）
 * ⚠️ 台账那几页是**只读**的 —— 后台不该能替农户改他园子里的东西（见 farmers.ts）。
 */
import { Type, type Static } from '@sinclair/typebox'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'

import { SOURCE_TYPES, STAGE_IDS } from '@shiliu/contracts'

import { ApiError } from '../../plugins/errors.ts'
import { withTx } from '../../shared/tx.ts'
import type { Actor, AuditService } from './audit.ts'
import type { AdminAccountService } from './admins.ts'
import type { FarmLedgerService } from './farmers.ts'
import type { MarketService } from './market.ts'
import type { ObservationService, ObservationStatus } from './observations.ts'
import type { PublishService } from './publish.ts'
import { makeRequireAdmin, type AdminRoutesDeps } from './routes.ts'
import type { SourceService } from './sources.ts'

const IdParam = Type.Object({ id: Type.String({ minLength: 8, maxLength: 64 }) })

const SourceBody = Type.Object({
  ref: Type.String({ minLength: 1, maxLength: 300 }),
  sourceType: Type.Union(SOURCE_TYPES.map((t) => Type.Literal(t))),
  /** 资料本身的日期。⚠️ 用药类超过 5 年不得放开剂量，靠它判 */
  refDate: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
  org: Type.Optional(Type.Union([Type.String({ maxLength: 80 }), Type.Null()])),
  note: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
})

const PriceBody = Type.Object({
  variety: Type.String({ minLength: 1, maxLength: 40 }),
  grade: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
  /** ⚠️ 十进制字符串、两位小数。schema 这层也挡一道，别等数据库 CHECK（那是 500） */
  /**
   * ⚠️ 与 `@shiliu/contracts` 的 `MONEY_RE` **同一份口径**（整数 0–8 位、两位小数）。
   *    以前这里抄的是迁移 028 的 0–5 位 —— 同一件事写两份规则，迟早漂。
   *    另外 `0.00` 在 `isValidMoney` 里是不合法的（金额必须 > 0）。
   */
  price: Type.String({ pattern: '^(?:0|[1-9]\\d{0,8})\\.\\d{2}$' }),
  unit: Type.String({ minLength: 1, maxLength: 16 }),
  quotedOn: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
  sourceRef: Type.String({ minLength: 1, maxLength: 200 }),
  sourceDate: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
  note: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
})

const ObservationBody = Type.Object({
  region: Type.String({ minLength: 1, maxLength: 40 }),
  kind: Type.Union([
    Type.Literal('pest'), Type.Literal('disease'), Type.Literal('phenology'), Type.Literal('weather_damage'),
  ]),
  subject: Type.String({ minLength: 1, maxLength: 60 }),
  level: Type.Union([Type.Literal('low'), Type.Literal('medium'), Type.Literal('high')]),
  observedOn: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
  stages: Type.Optional(Type.Union([Type.Array(Type.Union(STAGE_IDS.map((id) => Type.Literal(id))), { maxItems: 9 }), Type.Null()])),
  detail: Type.String({ minLength: 1, maxLength: 2000 }),
  sourceRef: Type.String({ minLength: 1, maxLength: 200 }),
  sourceDate: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
})

const ObsStatusBody = Type.Object({
  status: Type.Union([Type.Literal('draft'), Type.Literal('published'), Type.Literal('archived')]),
})
const AdminStatusBody = Type.Object({
  status: Type.Union([Type.Literal('active'), Type.Literal('disabled')]),
})
const AdminNameBody = Type.Object({ displayName: Type.String({ minLength: 1, maxLength: 40 }) })
const PasswordBody = Type.Object({
  current: Type.String({ minLength: 1, maxLength: 128 }),
  next: Type.String({ minLength: 8, maxLength: 64 }),
})
const AuditQuery = Type.Object({
  entity: Type.Optional(Type.String({ maxLength: 40 })),
  entityId: Type.Optional(Type.String({ maxLength: 64 })),
  actorEmail: Type.Optional(Type.String({ maxLength: 254 })),
  limit: Type.Optional(Type.String({ maxLength: 6 })),
})

/** 后台其余几张表的路由依赖：各自的 service + 审计 + 连接池 */
export interface BackofficeRoutesDeps extends AdminRoutesDeps {
  audit: AuditService
  sources: SourceService
  market: MarketService
  observations: ObservationService
  admins: AdminAccountService
  ledger: FarmLedgerService
  publish: PublishService
  pool: Pool
}

/**
 * 挂后台其余几张表的 17 条路由。由 `app.ts` 在 admin 段调用，与内容/发布那几组
 * **共用同一个 `adminTokens` 与 `audit`**。
 *
 * @param app Fastify 实例
 * @param deps.audit 审计写入（同事务）与被拒补记（事务外）
 * @param deps.sources/`market`/`observations`/`admins`/`ledger`/`publish` 各表服务
 * @param deps.pool 连接池，`audited()` 用它起事务
 * @returns 无
 * @sideEffect 注册 `/api/v1/admin/{audit,sources,prices,observations,admins,farmers}`；
 *   写接口会改对应表并往 `admin_audit_log` 记一条
 */
export async function registerBackofficeRoutes(app: FastifyInstance, deps: BackofficeRoutesDeps): Promise<void> {
  const requireAdmin = makeRequireAdmin(deps)
  const guard = { preHandler: requireAdmin }

  function actorOf(req: FastifyRequest): Actor {
    const a = (req as FastifyRequest & { admin?: Actor }).admin
    if (a === undefined) throw new ApiError('INTERNAL', { message: '服务端状态不对', hint: '这是我们程序的问题' })
    return a
  }

  /**
   * 已登录管理员的 id。
   * ⚠️ `Actor.id` 是可空的（登录失败时不知道是谁），但**走到业务处理函数的
   *    一定是登录成功的**，所以这里能确定非空 —— 拿不到就是编码错误，明确抛。
   */
  function actorIdOf(req: FastifyRequest): string {
    const id = actorOf(req).id
    if (id === null) throw new ApiError('INTERNAL', { message: '服务端状态不对', hint: '这是我们程序的问题' })
    return id
  }

  /**
   * 统一包一层：事务里跑 `fn`，同时记一条操作日志。
   *
   * ⚠️ `before`/`after` 由调用方给 —— 服务层不知道"这次改动在审计上要看哪几个字段"，
   *    而把整行塞进去会让 `updated_at` 每次都变、日志长得没意义。
   */
  async function audited<T>(
    req: FastifyRequest,
    meta: { action: string; entity: string; entityId?: string | null; before?: unknown; note?: string },
    fn: (tx: Parameters<Parameters<typeof withTx>[1]>[0]) => Promise<{ out: T; after?: unknown }>
  ): Promise<T> {
    const actor = actorOf(req)
    try {
      return await withTx(deps.pool, async (tx) => {
        const r = await fn(tx)
        await deps.audit.record(tx, actor, {
          action: meta.action,
          entity: meta.entity,
          entityId: meta.entityId ?? null,
          ...(meta.before === undefined ? {} : { before: meta.before }),
          ...(r.after === undefined ? {} : { after: r.after }),
          ...(meta.note === undefined ? {} : { note: meta.note }),
        })
        return r.out
      })
    } catch (e) {
      /**
       * ⚠️ 被业务规则/格式校验拒掉的那次，**在事务外**补记 —— 同事务里记会跟着回滚。
       *    只记 `VALIDATION_FAILED` / `BUSINESS_RULE_VIOLATION`：
       *    那是"有人试图做一件规则不允许的事"。`INVALID_STATE`（重复操作）只是手滑。
       */
      if (e instanceof ApiError && (e.code === 'VALIDATION_FAILED' || e.code === 'BUSINESS_RULE_VIOLATION')) {
        await deps.audit
          .recordRejected(deps.pool, actor, {
            action: meta.action,
            entity: meta.entity,
            entityId: meta.entityId ?? null,
            reasons: [e.message_, e.hint].filter((x) => x !== ''),
          })
          .catch((err: unknown) => app.log.warn({ err }, '补记被拒的操作失败（不影响原本的响应）'))
      }
      throw e
    }
  }

  /* ───────── 操作日志（只读） ───────── */

  /**
   * `GET /api/v1/admin/audit` —— 操作日志列表（只读）。
   *
   * 谁调：后台「操作日志」页，需管理员 token。
   * 参数（query，全是字符串）：`entity`≤40（表名）、`entityId`≤64（等值匹配）、
   *   `actorEmail`≤254、`limit`≤6 位数字（服务端再夹到 1..500，默认 100）。
   * 往下流：`audit.list(pool, {...})` → 查 `admin_audit_log`，按 `at` 倒序。
   * 返回：HTTP 200 `{ok:true,data:{items:[AuditRow]}}`，每行带 `before`/`after` JSON。
   */
  app.get<{ Querystring: Static<typeof AuditQuery> }>(
    '/api/v1/admin/audit',
    { schema: { querystring: AuditQuery }, ...guard },
    async (req: FastifyRequest<{ Querystring: Static<typeof AuditQuery> }>, reply: FastifyReply) => {
      const n = req.query.limit === undefined ? undefined : Number(req.query.limit)
      const items = await deps.audit.list(deps.pool, {
        ...(req.query.entity === undefined ? {} : { entity: req.query.entity }),
        ...(req.query.entityId === undefined ? {} : { entityId: req.query.entityId }),
        ...(req.query.actorEmail === undefined ? {} : { actorEmail: req.query.actorEmail }),
        ...(n === undefined || !Number.isFinite(n) ? {} : { limit: n }),
      })
      return reply.send({ ok: true, data: { items } })
    }
  )

  /* ───────── 来源库 ───────── */

  /**
   * `GET /api/v1/admin/sources` —— 来源库列表（只读）。
   *
   * 谁调：后台「来源库」页 + 内容编辑页的来源下拉。
   * 往下流：`sources.list()` → 查 `sources`，带 `used_by`（被几条内容引用，子查询算出来）。
   * 返回：HTTP 200 `{ok:true,data:{items:[SourceRow]}}`，按引用数倒序。
   */
  app.get('/api/v1/admin/sources', guard, async (_req: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ ok: true, data: { items: await deps.sources.list() } })
  })

  /**
   * `POST /api/v1/admin/sources` —— 新建一条来源。
   *
   * 谁调：后台「来源库」页的新增表单。
   * 请求体（`SourceBody`）：`ref` 1..300、`sourceType` 枚举（`SOURCE_TYPES`）、
   *   `refDate` 必须 YYYY-MM-DD、`org`≤80、`note`≤500（后两个可空）。
   * 往下流：`audited(...)` → `sources.create(body, adminId, tx)` → `INSERT INTO sources`
   *   → 同事务写 `admin_audit_log`（action=`source.create`）。
   * 返回：HTTP 201 `{ok:true,data:{id}}`；同名同日期重复 → 409 DUPLICATE_LABEL。
   */
  app.post<{ Body: Static<typeof SourceBody> }>(
    '/api/v1/admin/sources',
    { schema: { body: SourceBody }, ...guard },
    async (req: FastifyRequest<{ Body: Static<typeof SourceBody> }>, reply: FastifyReply) => {
      const id = await audited(req, { action: 'source.create', entity: 'sources' }, async (tx) => {
        const newId = await deps.sources.create(req.body, actorIdOf(req), tx)
        const row = await deps.sources.get(newId, tx)
        return { out: newId, after: row }
      })
      return reply.status(201).send({ ok: true, data: { id } })
    }
  )

  /**
   * `PUT /api/v1/admin/sources/:id` —— 改一条来源。
   *
   * 参数：`id`（8..64 字符）+ 同新建的 `SourceBody`。
   * 往下流：事务里 `sources.get` 取 before（null → 404）→ `sources.update` → 再 `get` 取 after
   *   → 写审计（action=`source.update`）→ 更新 `sources`。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；**已发布内容的来源快照不受影响**（有意为之）。
   */
  app.put<{ Params: Static<typeof IdParam>; Body: Static<typeof SourceBody> }>(
    '/api/v1/admin/sources/:id',
    { schema: { params: IdParam, body: SourceBody }, ...guard },
    async (req: FastifyRequest<{ Params: Static<typeof IdParam>; Body: Static<typeof SourceBody> }>, reply: FastifyReply) => {
      const id = req.params.id
      await audited(req, { action: 'source.update', entity: 'sources', entityId: id }, async (tx) => {
        const before = await deps.sources.get(id, tx)
        if (before === null) throw new ApiError('NOT_FOUND', { message: '找不到这条来源', hint: '刷新看看' })
        await deps.sources.update(id, req.body, tx)
        return { out: null, after: await deps.sources.get(id, tx), before: undefined }
      })
      return reply.send({ ok: true, data: { id } })
    }
  )

  /**
   * `DELETE /api/v1/admin/sources/:id` —— 删一条来源。
   *
   * 参数：只有 `id`。往下流：先 `sources.get` 取 before → `audited` 里 `sources.remove`
   *   → `DELETE FROM sources`（引用数 >0 时抛 409 HAS_DEPENDENTS，不删）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；被引用的删不掉，审计里留一条 before 快照。
   */
  app.delete<{ Params: Static<typeof IdParam> }>(
    '/api/v1/admin/sources/:id',
    { schema: { params: IdParam }, ...guard },
    async (req: FastifyRequest<{ Params: Static<typeof IdParam> }>, reply: FastifyReply) => {
      const id = req.params.id
      const before = await deps.sources.get(id)
      await audited(req, { action: 'source.delete', entity: 'sources', entityId: id, before }, async (tx) => {
        await deps.sources.remove(id, tx)
        return { out: null }
      })
      return reply.send({ ok: true, data: { id } })
    }
  )

  /* ───────── 行情 ───────── */

  /**
   * `GET /api/v1/admin/prices` —— 行情列表（只读）。
   *
   * 谁调：后台「行情」页（录收购价）。
   * 往下流：`market.list()` → 查 `market_prices`，用窗口函数 `lag()` 带出同品种/等级/单位的
   *   上一条报价（`prev_price`/`prev_on`），供界面显示涨跌。
   * 返回：HTTP 200 `{ok:true,data:{items:[PriceRow]}}`，按报价日倒序。
   */
  app.get('/api/v1/admin/prices', guard, async (_req: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ ok: true, data: { items: await deps.market.list() } })
  })

  /**
   * `POST /api/v1/admin/prices` —— 录一条收购价。
   *
   * 谁调：后台「行情」页的新增表单。
   * 请求体（`PriceBody`）：`variety` 1..40、`grade`≤20、`price` **两位小数字符串**
   *   （正则与 contracts 的 `MONEY_RE` 同口径）、`unit` 1..16、`quotedOn` 与
   *   `sourceRef` 1..200、`sourceDate` 都必须 YYYY-MM-DD。
   * 往下流：`market.create(body, adminId, tx)` → `INSERT INTO market_prices` → 写审计
   *   （action=`price.create`，after 是该行）。
   * 返回：HTTP 201 `{ok:true,data:{id}}`；价格格式 → 400 VALIDATION_FAILED、
   *   同日重复 → 409 DUPLICATE_LABEL（两种都由 `mapPriceError` 翻成人话）。
   */
  app.post<{ Body: Static<typeof PriceBody> }>(
    '/api/v1/admin/prices',
    { schema: { body: PriceBody }, ...guard },
    async (req: FastifyRequest<{ Body: Static<typeof PriceBody> }>, reply: FastifyReply) => {
      const id = await audited(req, { action: 'price.create', entity: 'market_prices' }, async (tx) => {
        const newId = await deps.market.create(req.body, actorIdOf(req), tx)
        return { out: newId, after: await deps.market.get(newId, tx) }
      })
      return reply.status(201).send({ ok: true, data: { id } })
    }
  )

  /**
   * `PUT /api/v1/admin/prices/:id` —— 改一条报价。
   *
   * 参数：`id` + 同新建的 `PriceBody`。
   * 往下流：先 `market.get` 取 before（null → 404）→ `market.update` → 审计只记
   *   `variety/grade/price/unit/quoted_on` 这几个业务列（action=`price.update`）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；格式/重复问题同样翻成 400。
   */
  app.put<{ Params: Static<typeof IdParam>; Body: Static<typeof PriceBody> }>(
    '/api/v1/admin/prices/:id',
    { schema: { params: IdParam, body: PriceBody }, ...guard },
    async (req: FastifyRequest<{ Params: Static<typeof IdParam>; Body: Static<typeof PriceBody> }>, reply: FastifyReply) => {
      const id = req.params.id
      const before = await deps.market.get(id)
      if (before === null) throw new ApiError('NOT_FOUND', { message: '找不到这条报价', hint: '刷新看看' })
      await audited(
        req,
        {
          action: 'price.update',
          entity: 'market_prices',
          entityId: id,
          before: { variety: before.variety, grade: before.grade, price: before.price, unit: before.unit, quoted_on: before.quoted_on },
        },
        async (tx) => {
          await deps.market.update(id, req.body, tx)
          return { out: null, after: { variety: req.body.variety, price: req.body.price, unit: req.body.unit, quoted_on: req.body.quotedOn } }
        }
      )
      return reply.send({ ok: true, data: { id } })
    }
  )

  /**
   * `DELETE /api/v1/admin/prices/:id` —— 删一条报价。
   *
   * 参数：只有 `id`。往下流：先 `market.get` 取 before → `market.remove` →
   *   `DELETE FROM market_prices` → 写审计（action=`price.delete`，before 是整行快照）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；不存在 → 404 NOT_FOUND。
   */
  app.delete<{ Params: Static<typeof IdParam> }>(
    '/api/v1/admin/prices/:id',
    { schema: { params: IdParam }, ...guard },
    async (req: FastifyRequest<{ Params: Static<typeof IdParam> }>, reply: FastifyReply) => {
      const id = req.params.id
      const before = await deps.market.get(id)
      await audited(req, { action: 'price.delete', entity: 'market_prices', entityId: id, before }, async (tx) => {
        await deps.market.remove(id, tx)
        return { out: null }
      })
      return reply.send({ ok: true, data: { id } })
    }
  )

  /* ───────── 区域观测 ───────── */

  /**
   * `GET /api/v1/admin/observations` —— 区域观测列表（只读）。
   *
   * 谁调：后台「区域观测」页。
   * 往下流：`observations.list()` → 查 `region_observations`，**draft/published/archived 都给**，
   *   按 `observed_on` 倒序（上限 200）。
   * 返回：HTTP 200 `{ok:true,data:{items:[ObservationRow]}}`。
   */
  app.get('/api/v1/admin/observations', guard, async (_req: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ ok: true, data: { items: await deps.observations.list() } })
  })

  /**
   * `POST /api/v1/admin/observations` —— 录一条区域观测。
   *
   * 谁调：后台「区域观测」页的新增表单（农技站录入）。
   * 请求体（`ObservationBody`）：`region` 1..40、`kind` 四值枚举、`subject` 1..60、
   *   `level` 三值枚举、`observedOn` YYYY-MM-DD、`stages`（期别 id 数组，≤9，可空）、
   *   `detail` 1..2000、`sourceRef` 1..200、`sourceDate` YYYY-MM-DD。
   * 往下流：`observations.create(body, adminId, tx)` → `INSERT INTO region_observations`
   *   （状态固定 `draft`，**发布要走 /status**）→ 同事务写审计（action=`observation.create`）。
   * 返回：HTTP 201 `{ok:true,data:{id}}`；同日同区同对象重复 → 409 DUPLICATE_LABEL。
   */
  app.post<{ Body: Static<typeof ObservationBody> }>(
    '/api/v1/admin/observations',
    { schema: { body: ObservationBody }, ...guard },
    async (req: FastifyRequest<{ Body: Static<typeof ObservationBody> }>, reply: FastifyReply) => {
      const id = await audited(req, { action: 'observation.create', entity: 'region_observations' }, async (tx) => {
        const newId = await deps.observations.create(req.body, actorIdOf(req), tx)
        return { out: newId, after: await deps.observations.get(newId, tx) }
      })
      return reply.status(201).send({ ok: true, data: { id } })
    }
  )

  /**
   * `PUT /api/v1/admin/observations/:id` —— 改一条观测（已发布的会被拒）。
   *
   * 参数：`id` + 同新建的 `ObservationBody`。
   * 往下流：`observations.get` 取 before（null → 404）→ `observations.update`
   *   → 审计只记 `level/detail/status`（action=`observation.update`）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；已 `published` → 400 INVALID_STATE（先退回草稿）。
   */
  app.put<{ Params: Static<typeof IdParam>; Body: Static<typeof ObservationBody> }>(
    '/api/v1/admin/observations/:id',
    { schema: { params: IdParam, body: ObservationBody }, ...guard },
    async (req: FastifyRequest<{ Params: Static<typeof IdParam>; Body: Static<typeof ObservationBody> }>, reply: FastifyReply) => {
      const id = req.params.id
      const before = await deps.observations.get(id)
      if (before === null) throw new ApiError('NOT_FOUND', { message: '找不到这条观测', hint: '刷新看看' })
      await audited(
        req,
        { action: 'observation.update', entity: 'region_observations', entityId: id, before: { level: before.level, detail: before.detail, status: before.status } },
        async (tx) => {
          await deps.observations.update(id, req.body, tx)
          return { out: null, after: { level: req.body.level, detail: req.body.detail } }
        }
      )
      return reply.send({ ok: true, data: { id } })
    }
  )

  /**
   * `POST /api/v1/admin/observations/:id/status` —— 改观测状态（发布/退回/归档）。
   *
   * 谁调：后台观测列表行上的「发布 / 退回草稿 / 归档」按钮。
   * 参数：`id` + body `{status}`，枚举 `draft`/`published`/`archived`。
   * 往下流：`observations.get` 取 before → `observations.setStatus(before, status, tx)`
   *   → `UPDATE region_observations SET status=$2` → 审计（before/after 各记 status）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；与当前状态相同 → 400 INVALID_STATE。
   *   **只有 published 会进签名发布包**，农户手机才看得到。
   */
  app.post<{ Params: Static<typeof IdParam>; Body: Static<typeof ObsStatusBody> }>(
    '/api/v1/admin/observations/:id/status',
    { schema: { params: IdParam, body: ObsStatusBody }, ...guard },
    async (req: FastifyRequest<{ Params: Static<typeof IdParam>; Body: Static<typeof ObsStatusBody> }>, reply: FastifyReply) => {
      const id = req.params.id
      const before = await deps.observations.get(id)
      if (before === null) throw new ApiError('NOT_FOUND', { message: '找不到这条观测', hint: '刷新看看' })
      await audited(
        req,
        { action: 'observation.status', entity: 'region_observations', entityId: id, before: { status: before.status } },
        async (tx) => {
          await deps.observations.setStatus(before, req.body.status as ObservationStatus, tx)
          return { out: null, after: { status: req.body.status } }
        }
      )
      return reply.send({ ok: true, data: { id } })
    }
  )

  /**
   * `DELETE /api/v1/admin/observations/:id` —— 删一条观测。
   *
   * 参数：只有 `id`。往下流：先 `observations.get` 取 before → `observations.remove`
   *   → `DELETE FROM region_observations` → 审计（action=`observation.delete`）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；已 `published` → 400 INVALID_STATE
   *   （先在包里撤下来再删），这样发布包会如实少一条。
   */
  app.delete<{ Params: Static<typeof IdParam> }>(
    '/api/v1/admin/observations/:id',
    { schema: { params: IdParam }, ...guard },
    async (req: FastifyRequest<{ Params: Static<typeof IdParam> }>, reply: FastifyReply) => {
      const id = req.params.id
      const before = await deps.observations.get(id)
      await audited(req, { action: 'observation.delete', entity: 'region_observations', entityId: id, before }, async (tx) => {
        await deps.observations.remove(id, tx)
        return { out: null }
      })
      return reply.send({ ok: true, data: { id } })
    }
  )

  /* ───────── 管理员账号 ───────── */
  /* ⚠️ **没有"新建管理员"** —— 见 admins.ts 与 routes.ts 文件头 */

  /**
   * `GET /api/v1/admin/admins` —— 管理员列表（只读）。
   *
   * 谁调：后台「管理员」页。
   * 往下流：`admins.list()` → 查 `admin_users`，每行带 `actions`（`admin_audit_log` 里数出来的
   *   写操作次数），按 `status`、`created_at` 排序。
   * 返回：HTTP 200 `{ok:true,data:{items:[AdminAccountRow]}}`。**没有"新建管理员"接口**。
   */
  app.get('/api/v1/admin/admins', guard, async (_req: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ ok: true, data: { items: await deps.admins.list() } })
  })

  /**
   * `POST /api/v1/admin/admins/:id/status` —— 停用 / 启用一个管理员。
   *
   * 参数：`id` + body `{status}`（`active`/`disabled`）。
   * 往下流：`admins.get` 取 before（null → 404）→ `admins.setStatus(before, status, actorId, tx)`
   *   → `UPDATE admin_users SET status` → 审计（action=`admin.status`）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`。
   * 失败：停用自己 / 停用最后一个 active → 422 BUSINESS_RULE_VIOLATION；
   *   状态没变 → 400 INVALID_STATE。停用**立刻生效**（requireAdmin 每请求回查库）。
   */
  app.post<{ Params: Static<typeof IdParam>; Body: Static<typeof AdminStatusBody> }>(
    '/api/v1/admin/admins/:id/status',
    { schema: { params: IdParam, body: AdminStatusBody }, ...guard },
    async (req: FastifyRequest<{ Params: Static<typeof IdParam>; Body: Static<typeof AdminStatusBody> }>, reply: FastifyReply) => {
      const id = req.params.id
      const before = await deps.admins.get(id)
      if (before === null) throw new ApiError('NOT_FOUND', { message: '找不到这个账号', hint: '刷新看看' })
      await audited(
        req,
        { action: 'admin.status', entity: 'admin_users', entityId: id, before: { status: before.status, email: before.email } },
        async (tx) => {
          await deps.admins.setStatus(before, req.body.status, actorIdOf(req), tx)
          return { out: null, after: { status: req.body.status } }
        }
      )
      return reply.send({ ok: true, data: { id } })
    }
  )

  /**
   * `PUT /api/v1/admin/admins/:id/name` —— 改某个管理员的显示名。
   *
   * 参数：`id` + body `{displayName}`（1..40，service 还会 trim 并拒空/超长）。
   * 往下流：`admins.get` 取 before → `admins.rename(before, displayName, tx)`
   *   → `UPDATE admin_users SET display_name` → 审计（action=`admin.rename`）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；**邮箱不给改**（它是登录名）。
   */
  app.put<{ Params: Static<typeof IdParam>; Body: Static<typeof AdminNameBody> }>(
    '/api/v1/admin/admins/:id/name',
    { schema: { params: IdParam, body: AdminNameBody }, ...guard },
    async (req: FastifyRequest<{ Params: Static<typeof IdParam>; Body: Static<typeof AdminNameBody> }>, reply: FastifyReply) => {
      const id = req.params.id
      const before = await deps.admins.get(id)
      if (before === null) throw new ApiError('NOT_FOUND', { message: '找不到这个账号', hint: '刷新看看' })
      await audited(
        req,
        { action: 'admin.rename', entity: 'admin_users', entityId: id, before: { display_name: before.display_name } },
        async (tx) => {
          await deps.admins.rename(before, req.body.displayName, tx)
          return { out: null, after: { display_name: req.body.displayName.trim() } }
        }
      )
      return reply.send({ ok: true, data: { id } })
    }
  )

  /** 改自己的密码。⚠️ 路径里没有 id —— **只能改自己的**（见 admins.ts） */
  /**
   * `POST /api/v1/admin/me/password` —— 改**自己**的密码。
   *
   * 参数：body `{current, next}`，`current` 1..128、`next` 8..64；**路径里没有 id**，
   *   操作对象固定是 token 里的那个管理员（管理员之间不能互相改密码）。
   * 往下流：`admins.changeOwnPassword(actorId, current, next, tx)` →
   *   `UPDATE admin_users SET password_hash, password_algo, password_updated_at` → 审计
   *   （只记 `password_changed: true`，**绝不记密码本身**）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；当前密码不对 → 401 BAD_CREDENTIALS；
   *   新旧相同 → 400 PASSWORD_UNCHANGED。
   */
  app.post<{ Body: Static<typeof PasswordBody> }>(
    '/api/v1/admin/me/password',
    { schema: { body: PasswordBody }, ...guard },
    async (req: FastifyRequest<{ Body: Static<typeof PasswordBody> }>, reply: FastifyReply) => {
      await audited(req, { action: 'admin.password', entity: 'admin_users', entityId: actorIdOf(req) }, async (tx) => {
        await deps.admins.changeOwnPassword(actorIdOf(req), req.body.current, req.body.next, tx)
        // ⚠️ 只记"改了密码"，**绝不记密码本身**（密钥/口令永不进日志）
        return { out: null, after: { password_changed: true } }
      })
      return reply.send({ ok: true, data: { id: actorIdOf(req) } })
    }
  )

  /* ───────── 农户与园区台账（只读） ───────── */

  /**
   * `GET /api/v1/admin/farmers` —— 农户/园区台账总览（**只读**）。
   *
   * 谁调：后台「农户与园区」页，一次请求拿三块数据。
   * 往下流：并行跑 `ledger.summary()`、`ledger.farmers()`、`ledger.farms()`
   *   → 分别查 `users`/`farms`/`scopes`/`operations`/`harvests`/`ledger_entries`/`media`。
   * 返回：HTTP 200 `{ok:true,data:{summary,farmers,farms}}`；手机号只以 HMAC 前 8 位出现。
   *   **后台不能改农户的数据** —— 这三条都是 SELECT。
   */
  app.get('/api/v1/admin/farmers', guard, async (_req: FastifyRequest, reply: FastifyReply) => {
    const [summary, farmers, farms] = await Promise.all([
      deps.ledger.summary(),
      deps.ledger.farmers(),
      deps.ledger.farms(),
    ])
    return reply.send({ ok: true, data: { summary, farmers, farms } })
  })
}
