/**
 * 后台管理接口。
 *
 * ⚠️ **整个 `/api/v1/admin/*` 都挂 `requireAdmin`**，一处不漏。
 *    而且**有自动化测试**：拿农户 token 打管理接口必须 401
 *    （`test/integration/admin-auth.test.ts`）—— 那种"记得配"的约定迟早会漏。
 *
 * ⚠️ **不提供"创建管理员"的 HTTP 接口**。
 *    那是个**引导问题**：第一个管理员怎么来？只能靠"有一个能创建管理员的人" ——
 *    而那个人就是第一个管理员。HTTP 提供这个接口的话，
 *    **任何拿到有效管理员 token 的人都能再开一个**，等于权限无法回收。
 *    改成 CLI：`node scripts/admin-add.ts <邮箱> <密码> "名字"`（要有服务器访问权才能建）。
 */
import { Type, type Static } from '@sinclair/typebox'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import type { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import type { AuditService } from './audit.ts'
import type { AdminService } from './service.ts'
import type { AdminTokenService } from './token.ts'

/** ⚠️ 邮箱和密码都设长度上限：不设的话一个超长串能拿去喂 scrypt，白烧 CPU */
const LoginBody = Type.Object({
  email: Type.String({ minLength: 3, maxLength: 254 }),
  password: Type.String({ minLength: 1, maxLength: 128 }),
})

/** 管理员路由组的依赖；四组 admin 路由**共用同一份**，免得 iss/aud 或审计实例出现两种口径 */
export interface AdminRoutesDeps {
  service: AdminService
  tokens: AdminTokenService
  /** 登录也要留痕（成功 + 失败）—— 见登录处理函数里那段说明 */
  audit: AuditService
  pool: Pool
}

/**
 * 从 `Authorization: Bearer <token>` 取管理员身份。
 *
 * ⚠️ **两道都要过**：
 *    ① token 验得过（签名 + 没过期 + `iss`/`aud` 是**管理员那对**）
 *       —— 农户的 token 会在这里因 iss 不匹配被拒
 *    ② 查库确认这个人**现在还是 active 管理员**
 *       —— 光看 token 的话，停用一个管理员之后他手里的 token
 *          还能用到过期为止（2 小时）。查库让"停用"立刻生效。
 */
export function makeRequireAdmin(deps: AdminRoutesDeps) {
  return async function requireAdmin(req: FastifyRequest): Promise<void> {
    const raw = req.headers.authorization
    if (typeof raw !== 'string' || !raw.startsWith('Bearer ')) {
      throw new ApiError('UNAUTHENTICATED', { message: '没有登录', hint: '先登录后台' })
    }
    const claims = await deps.tokens.verify(raw.slice('Bearer '.length))
    if (claims === null) {
      // ⚠️ **不说为什么被拒**（过期？签名不对？iss 不对？）——
      //    分开报等于告诉攻击者"你这个 token 是合法的、只是发给了农户"。
      throw new ApiError('UNAUTHENTICATED', { message: '登录状态无效', hint: '重新登录' })
    }
    const admin = await deps.service.byId(claims.sub)
    if (admin === null || admin.status !== 'active') {
      // ⚠️ **停用要立刻生效**：不查库的话他手里的 token 还能用满 2 小时。
      //    这条跟农户那边"吊销必须立刻生效"是同一个口径。
      throw new ApiError('UNAUTHENTICATED', { message: '登录状态无效', hint: '重新登录' })
    }
    // 挂到请求上，后面的处理函数直接用
    ;(req as FastifyRequest & { admin?: typeof admin }).admin = admin
  }
}

/**
 * 挂管理员认证相关路由（登录 + 我是谁）。由 `app.ts` 在有 `pool` 时最先注册，
 * 之后内容/发布/后台各页的路由**共用同一个 `requireAdmin`** 语义与审计实例。
 *
 * @param app Fastify 实例
 * @param deps.service `AdminService`（查 `admin_users`、验密码）
 * @param deps.tokens `AdminTokenService`（iss/aud 带 `:admin` 后缀）
 * @param deps.audit `AuditService`（登录成功/失败都记 `admin_audit_log`）
 * @param deps.pool 连接池，审计写入用它
 * @returns 无，只挂 `POST /api/v1/admin/login` 与 `GET /api/v1/admin/me`
 * @sideEffect 登录会写 `admin_users` 的失败计数与 `admin_audit_log` 两行
 */
export async function registerAdminRoutes(app: FastifyInstance, deps: AdminRoutesDeps): Promise<void> {
  const requireAdmin = makeRequireAdmin(deps)

  /**
   * ⚠️ **登录接口无鉴权**（当然是 —— 它就是拿登录态的地方）。
   *    但它**必须限流**：不限的话可以无限试密码。
   *    这里靠 `failed_logins` 那套（5 次锁 15 分钟）兜底，
   *    另外挂一层按 IP 的限流（见 app.ts 的 rate-limit 配置）。
   */
  /**
   * `POST /api/v1/admin/login` —— 后台登录，换管理员 token。
   *
   * 谁调：后台登录页（`admin/src/...` 的登录视图），**这是后台唯一的无鉴权接口**。
   * 请求体（`LoginBody`）：`email` 3..254 字符、`password` 1..128 字符，两个都必填。
   * 往下流：`service.login`（查 `admin_users`，验 scrypt，管锁定计数）→ `tokens.sign`
   *   → 审计写 `admin_audit_log`（成功 `admin.login`，失败 `admin.login_failed`）。
   * 返回：HTTP 200 `{ok:true,data:{token,admin:{id,email,displayName,role}}}`。
   * 失败：邮箱或密码不对 → 401 BAD_CREDENTIALS（**不分是哪种错**）；账号停用 → ACCOUNT_LOCKED。
   */
  app.post<{ Body: Static<typeof LoginBody> }>(
    '/api/v1/admin/login',
    { schema: { body: LoginBody } },
    async (req: FastifyRequest<{ Body: Static<typeof LoginBody> }>, reply: FastifyReply) => {
      /**
       * ⚠️ **登录成功和失败都留痕**：这是"谁在什么时候进了后台"以及
       *    "有人在一直试别人账号"的唯一线索。
       *    失败时可能根本没这个邮箱，所以 `actor.id` 给 null（外键只能是 NULL）。
       */
      const email = req.body.email.trim().toLowerCase()
      try {
        const admin = await deps.service.login(req.body.email, req.body.password)
        const token = await deps.tokens.sign(admin.id, Date.now())
        await deps.audit.record(deps.pool, { id: admin.id, email: admin.email }, {
          action: 'admin.login',
          entity: 'admin_users',
          entityId: admin.id,
        })
        req.log.info({ adminId: admin.id, email: admin.email }, '后台登录')
        return reply.send({
          ok: true,
          data: {
            token,
            admin: { id: admin.id, email: admin.email, displayName: admin.displayName, role: admin.role },
          },
        })
      } catch (e) {
        // ⚠️ 记不上只打日志：**不能因为审计失败把 401 变成 500** ——
        //    那会让用户以为服务坏了，而真实原因是密码不对
        await deps.audit
          .record(deps.pool, { id: null, email }, {
            action: 'admin.login_failed',
            entity: 'admin_users',
            note: e instanceof Error ? e.message : String(e),
          })
          .catch((err: unknown) => req.log.warn({ err }, '记登录失败日志时出错（不影响原本的响应）'))
        throw e
      }
    }
  )

  /** 当前登录的管理员是谁。后台前端用它判断"要不要跳登录页" */
  /**
   * `GET /api/v1/admin/me` —— 当前登录的管理员是谁。
   *
   * 谁调：后台前端启动时，用它判断"要不要跳登录页"（401 就跳）。
   * 参数：无；凭 `Authorization: Bearer <token>`，`requireAdmin` 已验签并回查 `admin_users`。
   * 返回：HTTP 200 `{ok:true,data:{id,email,displayName,role}}`；没登录/已停用 → 401 UNAUTHENTICATED。
   */
  app.get('/api/v1/admin/me', { preHandler: requireAdmin }, async (req: FastifyRequest, reply: FastifyReply) => {
    const admin = (req as FastifyRequest & { admin?: { id: string; email: string; display_name: string; role: string } }).admin
    if (admin === undefined) {
      // ⚠️ 走到这里说明 `requireAdmin` 挂了但没抛 —— 那是编码错误，不能静默
      throw new ApiError('INTERNAL', { message: '服务端状态不对', hint: '这是我们程序的问题' })
    }
    return reply.send({
      ok: true,
      data: { id: admin.id, email: admin.email, displayName: admin.display_name, role: admin.role },
    })
  })
}
