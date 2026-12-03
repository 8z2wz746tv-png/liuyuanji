/**
 * 【演示功能③ · 一键发布与签名】 发布的 HTTP 接口。**这里不签名** —— 只排任务、看结果。
 *
 * ⚠️ 签名在 worker 里（它才有私钥）。所以 `POST /publish` 返回的是
 *    "任务已排队"，不是"已发布"。界面必须按这个语义显示，
 *    否则就是"接口返回 200 冒充功能完成"。
 */
import { Type, type Static } from '@sinclair/typebox'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'

import { QUEUES, type Queue } from '../../queue/index.ts'
import { ApiError } from '../../plugins/errors.ts'
import { withTx } from '../../shared/tx.ts'
import type { Actor, AuditService } from './audit.ts'
import type { PublishKind, PublishService } from './publish.ts'
import { makeRequireAdmin, type AdminRoutesDeps } from './routes.ts'

/**
 * ⚠️ 发布包的类别**只剩 `kb` 一种**（见 030 迁移与 contracts 的说明）——
 *    这里忘改过：schema 还认 advice，于是界面用 `?kind=kb` 请求会被 400 挡掉，
 *    而**发布页只是悄悄显示一句错误**（实测：那一页看着"就是没有发布记录"）。
 */
const KindQuery = Type.Object({ kind: Type.Literal('kb') })

const PublishBody = Type.Object({
  kind: Type.Literal('kb'),
  note: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
})

/** 发布路由的依赖：发布服务 + 队列（可能为 null）+ 审计 + 连接池 */
export interface PublishRoutesDeps extends AdminRoutesDeps {
  publish: PublishService
  /** ⚠️ 队列没接时**不能假装发布成功** —— 见下面 503 那段 */
  queue: Queue | null
  audit: AuditService
  pool: Pool
}

/**
 * 挂发布相关 4 条路由。由 `app.ts` 调用；`queue` 可能为 null（没接队列时发布路由照样注册，
 * 只是 `POST /publish` 明确回 503）。
 *
 * @param app Fastify 实例
 * @param deps.publish `PublishService`（排任务、读记录、算"有没有未发布的改动"）
 * @param deps.queue 队列；非 null 时才真的能投 `QUEUES.kbPublish`
 * @param deps.audit 审计（发布请求成功/被拒都记）
 * @param deps.pool 起事务用
 * @returns 无
 * @sideEffect 注册 `/api/v1/admin/{releases,publish-jobs,publish-status,publish}`
 */
export async function registerPublishRoutes(app: FastifyInstance, deps: PublishRoutesDeps): Promise<void> {
  const requireAdmin = makeRequireAdmin(deps)

  function adminOf(req: FastifyRequest): Actor {
    const a = (req as FastifyRequest & { admin?: Actor }).admin
    if (a === undefined) throw new ApiError('INTERNAL', { message: '服务端状态不对', hint: '这是我们程序的问题' })
    return a
  }

  /* ── 发布记录 ── */
  /**
   * `GET /api/v1/admin/releases?kind=kb` —— 发布记录列表（只读）。
   *
   * 谁调：后台「发布」页的历史表。
   * 参数：`kind` 必填且**只能是 `kb`**（schema 用 `Type.Literal('kb')`）。
   * 往下流：`publish.listReleases('kb')` → 查 `content_releases` join `admin_users`
   *   → 每行从 payload 里数出四段合计的 `entry_count`。
   * 返回：HTTP 200 `{ok:true,data:{items:[ReleaseRow]}}`，按版本倒序，默认 20 条。
   */
  app.get<{ Querystring: Static<typeof KindQuery> }>(
    '/api/v1/admin/releases',
    { schema: { querystring: KindQuery }, preHandler: requireAdmin },
    async (req: FastifyRequest<{ Querystring: Static<typeof KindQuery> }>, reply: FastifyReply) => {
      const items = await deps.publish.listReleases(req.query.kind as PublishKind)
      return reply.send({ ok: true, data: { items } })
    }
  )

  /* ── 最近的发布请求（含失败原因） ── */
  /**
   * `GET /api/v1/admin/publish-jobs?kind=kb` —— 最近的发布请求（只读）。
   *
   * 谁调：后台「发布」页的任务表，用来显示"排队中 / 成功 / 失败+原因"。
   * 参数：`kind` 必填，只能是 `kb`。
   * 往下流：`publish.listJobs('kb')` → 查 `content_publish_jobs` join `admin_users`
   *   （要 `requested_by_email`），按 `requested_at` 倒序，默认 10 条。
   * 返回：HTTP 200 `{ok:true,data:{items:[PublishJob]}}`，`error` 里有失败原文。
   */
  app.get<{ Querystring: Static<typeof KindQuery> }>(
    '/api/v1/admin/publish-jobs',
    { schema: { querystring: KindQuery }, preHandler: requireAdmin },
    async (req: FastifyRequest<{ Querystring: Static<typeof KindQuery> }>, reply: FastifyReply) => {
      const items = await deps.publish.listJobs(req.query.kind as PublishKind)
      return reply.send({ ok: true, data: { items } })
    }
  )

  /* ── 有没有"改了但还没发布"的内容 ── */
  /**
   * ⚠️ 录完内容 ≠ 农户能看到：端上只读最新那份签名包，中间必须点「发布」。
   *    这个接口让前台能提示"还有 N 项改动没发出去"，避免"我上传了但 App 没变"的困惑。
   */
  /**
   * `GET /api/v1/admin/publish-status?kind=kb` —— 有没有"改了但没发布"的内容。
   *
   * 谁调：后台发布页顶部的提示条（"还有 N 项改动没发出去"）。
   * 参数：`kind` 必填，只能是 `kb`。
   * 往下流：`publish.hasUnpublishedChanges('kb')` → 现拼一份当前内容、
   *   跟 `content_releases` 最新一版的 payload 比**内容形状**（不比字节，包里带版本和时间）。
   * 返回：HTTP 200 `{ok:true,data:{changed, latestVersion, current:{entries,notices,market,observations}}}`。
   */
  app.get<{ Querystring: Static<typeof KindQuery> }>(
    '/api/v1/admin/publish-status',
    { schema: { querystring: KindQuery }, preHandler: requireAdmin },
    async (req: FastifyRequest<{ Querystring: Static<typeof KindQuery> }>, reply: FastifyReply) => {
      const status = await deps.publish.hasUnpublishedChanges(req.query.kind as PublishKind)
      return reply.send({ ok: true, data: status })
    }
  )

  /* ── 排一次发布 ── */
  /**
   * `POST /api/v1/admin/publish` —— 排一次发布任务（**不在这里签名**）。
   *
   * 谁调：后台发布页的「发布」按钮。
   * 请求体（`PublishBody`）：`kind` 只能是 `kb`；`note`≤200 可选（trim 后为空存 null）。
   * 往下流：`queue===null` → 503；否则事务里 `publish.enqueue('kb',adminId,note,tx)`
   *   → 插 `content_publish_jobs`(pending) + 写审计（action=`publish.request`）
   *   → **事务提交后**才 `queue.send(QUEUES.kbPublish,{jobId})` 交给 worker 签名。
   * 返回：HTTP **202** `{ok:true,data:{jobId,targetVersion}}` —— 只是"排上了"，不是"已发布"。
   * 失败：空包 → 422 BUSINESS_RULE_VIOLATION（并补记审计）；投递失败 → 503 并把 job 标 failed。
   */
  app.post<{ Body: Static<typeof PublishBody> }>(
    '/api/v1/admin/publish',
    { schema: { body: PublishBody }, preHandler: requireAdmin },
    async (req: FastifyRequest<{ Body: Static<typeof PublishBody> }>, reply: FastifyReply) => {
      /**
       * ⚠️ **队列没接就明确 503，不许返回"已排队"**。
       *    没有队列的话任务永远不会有人取走，而接口返回 200 ——
       *    界面显示"发布中…"转到天荒地老，谁都查不出为什么。
       */
      if (deps.queue === null) {
        throw new ApiError('SERVICE_UNAVAILABLE', {
          message: '发布服务没接上',
          hint: 'API 启动时没连上队列（没有队列就没有 worker 去签名），先看后端日志',
        })
      }
      const admin = adminOf(req)
      const note = req.body.note?.trim() ?? ''
      /**
       * ⚠️ **"谁排了一次发布"也要留痕**：发布是这套系统里影响面最大的动作
       *    （一次推到所有农户手机）。它自己那张 `content_publish_jobs` 记了发起人，
       *    但操作日志要能看到"这次发布之前他还干了什么"。
       * ⚠️ 入队**放在事务外**：pg-boss 的 `send` 走它自己的连接，不在我们的事务里。
       *    反过来（先入队后提交）更糟 —— 事务回滚时任务已经排进去了，
       *    worker 取出来会发现"发布任务不存在"。
       */
      const r = await withTx(deps.pool, async (tx) => {
        // ⚠️ 走到这里的都是登录成功的管理员，id 一定非空（类型上可空是因为登录失败那条路）
        const actorId = admin.id
        if (actorId === null) {
          throw new ApiError('INTERNAL', { message: '服务端状态不对', hint: '这是我们程序的问题' })
        }
        const enq = await deps.publish.enqueue('kb', actorId, note === '' ? null : note, tx)
        await deps.audit.record(tx, admin, {
          action: 'publish.request',
          entity: 'content_publish_jobs',
          entityId: enq.jobId,
          after: { target_version: enq.targetVersion, note: note === '' ? null : note },
        })
        return enq
      }).catch(async (e: unknown) => {
        /**
         * ⚠️ 空包被拒**也要留痕**：backoffice 的 `audited()` 对被拒操作有 recordRejected，
         *    发布这条影响面最大的路径反而没有 —— 出了事查不到"有人想发空包被拦了"。
         */
        if (e instanceof ApiError && e.code === 'BUSINESS_RULE_VIOLATION' && admin.id !== null) {
          await deps.audit
            .recordRejected(deps.pool, { id: admin.id, email: admin.email }, {
              action: 'publish.request',
              entity: 'content_publish_jobs',
              entityId: null,
              reasons: [e.message_, e.hint].filter((x) => x !== ''),
            })
            .catch(() => {})
        }
        throw e
      })
      /**
       * ⚠️ **投递失败必须补偿**：job 行在事务里已经落库并提交，
       *    send 一抛，任务就永远停在 pending —— 没人再投、发布页永远"排队中"、
       *    审计里却记着"成功排了一次"（实测路径推演 + 代理审查都点名）。
       *    补偿：独立连接把任务标成 failed 并写明原因，让界面能看出来、能重试。
       */
      try {
        await deps.queue.send(QUEUES.kbPublish, { jobId: r.jobId })
      } catch (sendErr) {
        const msg = `任务已记录但投递到队列失败：${sendErr instanceof Error ? sendErr.message : String(sendErr)}；在发布页重试即可`
        await deps.pool
          .query(`UPDATE content_publish_jobs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1 AND status = 'pending'`, [r.jobId, msg])
          .catch(() => {})
        throw new ApiError('SERVICE_UNAVAILABLE', { message: '发布任务记录了，但投递失败', hint: msg })
      }
      req.log.info({ adminId: admin.id, jobId: r.jobId, targetVersion: r.targetVersion }, '后台排了一次发布')
      // ⚠️ 202 不是 200：**它还没发出去**，只是排上了
      return reply.status(202).send({ ok: true, data: { jobId: r.jobId, targetVersion: r.targetVersion } })
    }
  )
}
