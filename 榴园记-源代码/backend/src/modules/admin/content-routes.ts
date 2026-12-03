/**
 * 内容管理的 HTTP 路由。**后台的核心**。
 *
 * ⚠️ 全部挂 `requireAdmin` —— 农户 token 打这些接口必须 401，有自动化测试。
 * ⚠️ 业务校验**不在这里重复实现**（归 `ContentService`，用的是 contracts 那份唯一规则）；
 *    这里只做形状校验。但形状校验不能省：不校验的话一个超长 body 能拿去喂正则。
 * ⚠️ **每次写都连带记一条操作日志，且同事务**（见 `shared/tx.ts`）：
 *    业务写成功但日志没写 = 审计形同虚设。
 * ⚠️ **被守门拒掉的那次写要在事务外记**：同事务里记的话，一 rethrow 就跟着回滚，
 *    记录当场消失（这是整套里最容易写错的一处）。
 */
import { Type, type Static } from '@sinclair/typebox'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'

import { ADVICE_KINDS, ADVICE_RISK_IDS, DISEASE_CLASSES, SOURCE_TYPES, STAGE_IDS } from '@shiliu/contracts'

import { ApiError } from '../../plugins/errors.ts'
import { withTx } from '../../shared/tx.ts'
import type { AuditService, Actor } from './audit.ts'
import { diffFields } from './audit.ts'
import { ContentService, type ContentKind } from './content.ts'
import { makeRequireAdmin, type AdminRoutesDeps } from './routes.ts'

/** ⚠️ 长度上限都要给：不设的话一个 10MB 的 body 能拿去跑正则 */
const ContentBody = Type.Object({
  kind: Type.Union([Type.Literal('advice'), Type.Literal('policy'), Type.Literal('article')]),
  title: Type.String({ minLength: 1, maxLength: 120 }),
  body: Type.String({ minLength: 1, maxLength: 20000 }),
  /**
   * ⚠️ **用词表的 id，不是自由字符串**，而且是**数组**（一条建议会跨期）。
   *    手抄词表把"萌芽"写成 `bud_break` 的坑踩过一次：那条建议挂在词表里
   *    没有的 id 上，在任何期别都不显示，而且不报错。
   */
  stages: Type.Optional(
    Type.Union([Type.Array(Type.Union(STAGE_IDS.map((id) => Type.Literal(id))), { minItems: 1, maxItems: 9 }), Type.Null()])
  ),
  region: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()])),
  dosage: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
  // ⚠️ 来源两个都必填（守门规则⑤）。这里挡住，别等 service 判
  sourceRef: Type.String({ minLength: 1, maxLength: 300 }),
  // ⚠️ 之前只有长度限制：`sourceDate: '—'` 能过接口校验、落库撞 DATE 列变 500
  sourceDate: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
  /** 端上 `Advice.source.type` */
  sourceType: Type.Optional(Type.Union([Type.Union(SOURCE_TYPES.map((t) => Type.Literal(t))), Type.Null()])),
  /** 对症病害（迁移 033）。⚠️ 只有建议用；空数组 = 按期别 */
  diseaseClasses: Type.Optional(
    Type.Union([
      Type.Array(Type.Union(DISEASE_CLASSES.map((d) => Type.Literal(d))), { maxItems: 5 }),
      Type.Null(),
    ])
  ),
  /** 天气风险对策（迁移 035）。空数组 = 按期别 */
  riskIds: Type.Optional(
    Type.Union([
      Type.Array(Type.Union(ADVICE_RISK_IDS.map((r) => Type.Literal(r))), { maxItems: 8 }),
      Type.Null(),
    ])
  ),
  /** 端上 `Advice.kind`（operation/warning/input）。端上**靠它选图标** */
  adviceKind: Type.Optional(Type.Union([Type.Union(ADVICE_KINDS.map((k) => Type.Literal(k))), Type.Null()])),
  /** 从来源库挑的那一条（可选） */
  sourceId: Type.Optional(Type.Union([Type.String({ maxLength: 64 }), Type.Null()])),
  /* ── 政策 / 资讯专用 ── */
  summary: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
  tag: Type.Optional(Type.Union([Type.String({ maxLength: 20 }), Type.Null()])),
  /** 文件日期 / 发布日。格式跟守门那条正则一个口径：YYYY-MM-DD */
  publishedOn: Type.Optional(Type.Union([Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }), Type.Null()])),
})

const IdParam = Type.Object({ id: Type.String({ minLength: 8, maxLength: 64 }) })
const KindQuery = Type.Object({
  kind: Type.Union([Type.Literal('advice'), Type.Literal('policy'), Type.Literal('article')]),
})

/**
 * 审定要写谁签的字。
 * ⚠️ `dosage` 也在这里 —— 剂量只能由审定人签字时带进来（见 service 的 `review`）
 */
const ReviewBody = Type.Object({
  reviewer: Type.String({ minLength: 1, maxLength: 60 }),
  /** 审定人单位。⚠️ 必填 —— 发布包里要带它，而且"追到人"光有名字常常追不到 */
  reviewOrg: Type.String({ minLength: 1, maxLength: 80 }),
  dosage: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
})
/** 作废要指路 */
const DeprecateBody = Type.Object({ supersededBy: Type.String({ minLength: 8, maxLength: 64 }) })

/** 内容路由的依赖：内容服务 + 审计 + 连接池 */
export interface ContentRoutesDeps extends AdminRoutesDeps {
  content: ContentService
  audit: AuditService
  pool: Pool
}

/**
 * 挂内容管理 6 条路由。由 `app.ts` 在 admin 段调用，跟 `registerAdminRoutes` **共用**
 * 同一个 `AdminTokenService` 与 `AuditService`（各建一份会出现"有的接口记了有的没记"）。
 *
 * @param app Fastify 实例
 * @param deps.content `ContentService`（守门、状态机、写 `content_items`）
 * @param deps.audit `AuditService`（每次写都记一条，成功同事务、被拒在事务外补记）
 * @param deps.pool 连接池，`withTx` 起事务用
 * @returns 无，只挂 `/api/v1/admin/content*` 6 条
 * @sideEffect 写 `content_items` 与 `admin_audit_log`
 */
export async function registerContentRoutes(app: FastifyInstance, deps: ContentRoutesDeps): Promise<void> {
  const requireAdmin = makeRequireAdmin(deps)

  /** 取当前管理员。⚠️ `requireAdmin` 保证它一定在 */
  function adminOf(req: FastifyRequest): Actor {
    const a = (req as FastifyRequest & { admin?: Actor }).admin
    if (a === undefined) {
      // ⚠️ 走到这里说明 `requireAdmin` 挂了但没抛 —— 那是编码错误，不能静默
      throw new ApiError('INTERNAL', { message: '服务端状态不对', hint: '这是我们程序的问题' })
    }
    return a
  }

  /**
   * 已登录管理员的 id。
   * ⚠️ `Actor.id` 可空（登录失败时不知道是谁），但**走到这里的都是登录成功的**，
   *    所以能确定非空 —— 拿不到就是编码错误，明确抛。
   */
  function actorIdOf(req: FastifyRequest): string {
    const id = adminOf(req).id
    if (id === null) throw new ApiError('INTERNAL', { message: '服务端状态不对', hint: '这是我们程序的问题' })
    return id
  }

  /**
   * 被守门/形状校验拒掉的那次尝试，**在事务外**补记一条。
   *
   * ⚠️ 只在 `VALIDATION_FAILED` 上记：那是"守门拦下了"（有人试图写违规内容），
   *    属于安全事件。`INVALID_STATE`（比如改一条已审定的）是正常操作失误，
   *    记进去只会把日志淹掉。
   */
  async function recordRejection(
    actor: Actor,
    action: string,
    entityId: string | null,
    e: unknown
  ): Promise<void> {
    if (!(e instanceof ApiError) || e.code !== 'VALIDATION_FAILED') return
    // ⚠️ 用 `message_` / `hint` 这两个**公开读法**（`overrideMessage` 是实现细节）
    const reasons = [e.hint, e.message_].filter((x) => x !== '')
    await deps.audit
      .recordRejected(deps.pool, actor, { action, entity: 'content_items', entityId, reasons })
      // ⚠️ 记不上就只打日志：**不能因为"补记失败"把原本的 400 变成 500** ——
      //    那会让前端看到"服务端出错了"，而真实原因是他填错了东西
      .catch((err: unknown) => logAuditFailure(app, err))
  }

  /* ── 列 ── */
  /**
   * `GET /api/v1/admin/content?kind=advice|policy|article` —— 后台内容列表。
   *
   * 谁调：后台「内容管理」页（按 tab 切换 kind），需管理员 token。
   * 参数：`kind` 必填枚举（三值之一），来自 tab 选择。
   * 往下流：`content.list(kind)` → 查 `content_items`（按 kind 过滤，`updated_at` 倒序，上限 500）。
   * 返回：HTTP 200 `{ok:true,data:{items:[ContentRow]}}`；每行带 `superseded_kb_id`（自连接来的）。
   */
  app.get<{ Querystring: Static<typeof KindQuery> }>(
    '/api/v1/admin/content',
    { schema: { querystring: KindQuery }, preHandler: requireAdmin },
    async (req: FastifyRequest<{ Querystring: Static<typeof KindQuery> }>, reply: FastifyReply) => {
      const rows = await deps.content.list(req.query.kind as ContentKind)
      return reply.send({ ok: true, data: { items: rows } })
    }
  )

  /* ── 建。⚠️ 一律建成 `draft` —— 能直接建成已审定的话，"审定"就白设了 ── */
  /**
   * `POST /api/v1/admin/content` —— 新建一条内容。
   *
   * 谁调：后台「新建内容」表单（建议/政策/资讯三种）。
   * 请求体（`ContentBody`）：`kind` 枚举、`title` 1..120、`body` 1..20000、`sourceRef` 1..300、
   *   `sourceDate` 必须 YYYY-MM-DD；`stages` 是**期别词表 id 的数组**（1..9）、`region`≤40、
   *   `dosage`≤200、`sourceType`/`adviceKind`/`diseaseClasses`/`riskIds`/`sourceId`/
   *   `summary`/`tag`/`publishedOn` 都可选。
   * 往下流：`content.create(body, adminId, tx)` → 守门 → `INSERT INTO content_items`（**状态一律 draft**）
   *   → 同事务写 `admin_audit_log`（action=`content.create`）。
   * 返回：HTTP **201** `{ok:true,data:{id}}`。被守门拒 → 400 VALIDATION_FAILED
   *   （`details.fieldErrors`），并在事务外补记一条 `recordRejected`。
   */
  app.post<{ Body: Static<typeof ContentBody> }>(
    '/api/v1/admin/content',
    { schema: { body: ContentBody }, preHandler: requireAdmin },
    async (req: FastifyRequest<{ Body: Static<typeof ContentBody> }>, reply: FastifyReply) => {
      const admin = adminOf(req)
      const id = await withTx(deps.pool, async (tx) => {
        const newId = await deps.content.create(req.body, actorIdOf(req), tx)
        const row = await deps.content.get(newId, tx)
        await deps.audit.record(tx, admin, {
          action: 'content.create',
          entity: 'content_items',
          entityId: newId,
          after: row === null ? undefined : ContentService.snapshot(row),
          note: req.body.kind,
        })
        return newId
      }).catch(async (e: unknown) => {
        await recordRejection(admin, 'content.create', null, e)
        throw e
      })
      req.log.info({ adminId: admin.id, contentId: id, kind: req.body.kind }, '后台新建内容')
      return reply.status(201).send({ ok: true, data: { id } })
    }
  )

  /* ── 改。⚠️ 已审定的不许直接改（改完要重新审定），service 里会拒 ── */
  /**
   * `PUT /api/v1/admin/content/:id` —— 全量改一条（改完退回 draft，要重新审定）。
   *
   * 参数：`id` 路径参数（8..64 字符）；body 同新建那条 `ContentBody`。
   * 往下流：事务里先 `get` 取 before 快照 → `content.update` → 再 `get` 取 after →
   *   `diffFields` 只留有变化的列 → 写 `admin_audit_log`（action=`content.update`）
   *   → 提交时 `UPDATE content_items ... status='draft'`。
   * 返回：HTTP 200 `{ok:true,data:{id}}`。已审定/已作废 → 400 INVALID_STATE（不让你改）。
   */
  app.put<{ Params: Static<typeof IdParam>; Body: Static<typeof ContentBody> }>(
    '/api/v1/admin/content/:id',
    { schema: { params: IdParam, body: ContentBody }, preHandler: requireAdmin },
    async (
      req: FastifyRequest<{ Params: Static<typeof IdParam>; Body: Static<typeof ContentBody> }>,
      reply: FastifyReply
    ) => {
      const admin = adminOf(req)
      const id = req.params.id
      await withTx(deps.pool, async (tx) => {
        const before = await deps.content.get(id, tx)
        if (before === null) throw new ApiError('NOT_FOUND', { message: '找不到这条内容', hint: '刷新看看' })
        await deps.content.update(id, req.body, tx)
        const after = await deps.content.get(id, tx)
        if (after === null) return
        // ⚠️ 只记**真的变了**的字段：整行塞进去的话 `updated_at` 每次都变，
        //    日志会长得没意义，也看不出改了什么
        const d = diffFields(ContentService.snapshot(before), ContentService.snapshot(after))
        if (d !== null) {
          await deps.audit.record(tx, admin, {
            action: 'content.update',
            entity: 'content_items',
            entityId: id,
            before: d.before,
            after: d.after,
          })
        }
      }).catch(async (e: unknown) => {
        await recordRejection(admin, 'content.update', id, e)
        throw e
      })
      return reply.send({ ok: true, data: { id } })
    }
  )

  /* ── 提交审定（draft → unreviewed）── */
  /**
   * `POST /api/v1/admin/content/:id/submit` —— 草稿提交审定（draft → unreviewed）。
   *
   * 参数：只有 `id`。往下流：`content.submit(row, tx)` 先查正文有没有 Markdown 标记、
   *   再按库里的**真实状态**跑守门 → `UPDATE content_items SET status='unreviewed'`
   *   （`WHERE status='draft'`）→ 同一事务写审计（before/after 只记 status）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；不是草稿 → 400 INVALID_STATE。
   */
  app.post<{ Params: Static<typeof IdParam> }>(
    '/api/v1/admin/content/:id/submit',
    { schema: { params: IdParam }, preHandler: requireAdmin },
    async (req: FastifyRequest<{ Params: Static<typeof IdParam> }>, reply: FastifyReply) => {
      const admin = adminOf(req)
      const id = req.params.id
      await withTx(deps.pool, async (tx) => {
        const row = await deps.content.get(id, tx)
        if (row === null) throw new ApiError('NOT_FOUND', { message: '找不到这条内容', hint: '刷新看看' })
        await deps.content.submit(row, tx)
        await deps.audit.record(tx, admin, {
          action: 'content.submit',
          entity: 'content_items',
          entityId: id,
          before: { status: row.status },
          after: { status: 'unreviewed' },
        })
      }).catch(async (e: unknown) => {
        await recordRejection(admin, 'content.submit', id, e)
        throw e
      })
      return reply.send({ ok: true, data: { id } })
    }
  )

  /* ── 审定（unreviewed → expert_approved）。⚠️ 必须写谁签的字 ── */
  /**
   * `POST /api/v1/admin/content/:id/review` —— 审定（unreviewed → expert_approved）。
   *
   * 参数：`id` + body `ReviewBody`：`reviewer` 1..60（谁签的字，必填）、
   *   `reviewOrg` 1..80（审定人单位，必填，发布包里要带）、`dosage`≤200（可选，**剂量只能从这进来**）。
   * 往下流：`content.review(row, reviewer, reviewOrg, dosage, tx)` → 守门 →
   *   `UPDATE content_items SET status='expert_approved', review, review_org, dosage, reviewed_at`
   *   （`WHERE status='unreviewed'`）→ 同事务写审计（action=`content.review`）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；非建议类带剂量 → 400 VALIDATION_FAILED。
   */
  app.post<{ Params: Static<typeof IdParam>; Body: Static<typeof ReviewBody> }>(
    '/api/v1/admin/content/:id/review',
    { schema: { params: IdParam, body: ReviewBody }, preHandler: requireAdmin },
    async (
      req: FastifyRequest<{ Params: Static<typeof IdParam>; Body: Static<typeof ReviewBody> }>,
      reply: FastifyReply
    ) => {
      const admin = adminOf(req)
      const id = req.params.id
      await withTx(deps.pool, async (tx) => {
        const row = await deps.content.get(id, tx)
        if (row === null) throw new ApiError('NOT_FOUND', { message: '找不到这条内容', hint: '刷新看看' })
        await deps.content.review(row, req.body.reviewer, req.body.reviewOrg, req.body.dosage ?? null, tx)
        await deps.audit.record(tx, admin, {
          action: 'content.review',
          entity: 'content_items',
          entityId: id,
          before: { status: row.status, review: row.review, dosage: row.dosage },
          after: {
            status: 'expert_approved',
            review: req.body.reviewer,
            review_org: req.body.reviewOrg,
            dosage: req.body.dosage ?? null,
          },
          ...(req.body.dosage ? { note: '带剂量' } : {}),
        })
      }).catch(async (e: unknown) => {
        await recordRejection(admin, 'content.review', id, e)
        throw e
      })
      req.log.info({ adminId: admin.id, contentId: id, reviewer: req.body.reviewer }, '后台审定了一条')
      return reply.send({ ok: true, data: { id } })
    }
  )

  /* ── 作废。⚠️ 必须指向替代条目 ── */
  /**
   * `POST /api/v1/admin/content/:id/deprecate` —— 作废，必须指向替代条目。
   *
   * 参数：`id` + body `{supersededBy}`（8..64 字符；**是 content_items 的主键 id**，
   *   不是 kb_id）。往下流：`content.deprecate(row, supersededBy, tx)` →
   *   `UPDATE content_items SET status='deprecated', superseded_by=...` → 再取一次跑守门
   *   （规则④：指向的条目必须存在）→ 写审计（action=`content.deprecate`）。
   * 返回：HTTP 200 `{ok:true,data:{id}}`；指向自己 → 400 VALIDATION_FAILED；
   *   已经是 deprecated → 400 INVALID_STATE（作废是终态）。
   */
  app.post<{ Params: Static<typeof IdParam>; Body: Static<typeof DeprecateBody> }>(
    '/api/v1/admin/content/:id/deprecate',
    { schema: { params: IdParam, body: DeprecateBody }, preHandler: requireAdmin },
    async (
      req: FastifyRequest<{ Params: Static<typeof IdParam>; Body: Static<typeof DeprecateBody> }>,
      reply: FastifyReply
    ) => {
      const admin = adminOf(req)
      const id = req.params.id
      await withTx(deps.pool, async (tx) => {
        const row = await deps.content.get(id, tx)
        if (row === null) throw new ApiError('NOT_FOUND', { message: '找不到这条内容', hint: '刷新看看' })
        await deps.content.deprecate(row, req.body.supersededBy, tx)
        const after = await deps.content.get(id, tx)
        await deps.audit.record(tx, admin, {
          action: 'content.deprecate',
          entity: 'content_items',
          entityId: id,
          before: { status: row.status },
          after: { status: 'deprecated', superseded_kb_id: after?.superseded_kb_id ?? null },
        })
      }).catch(async (e: unknown) => {
        await recordRejection(admin, 'content.deprecate', id, e)
        throw e
      })
      return reply.send({ ok: true, data: { id } })
    }
  )
}

/** 补记审计失败时只打日志（见 `recordRejection` 里的说明） */
function logAuditFailure(app: FastifyInstance, err: unknown): void {
  app.log.warn({ err }, '补记"被守门拒掉"的操作日志失败（不影响原本的响应）')
}
