/**
 * 认证守卫。每个业务请求都要过这一关。
 *
 * ⚠️ 吊销必须**立刻**生效：只验 JWT 签名和过期不够 —— access 有效 15 分钟，
 *    在 A 手机退出登录后，B 手机上偷来的 access 还能再用 15 分钟。
 *    所以每次都验 JWT + **查 session 是否被吊销**（这步不能省）+ 查有没有 farm。
 * ⚠️ 跨账号一律 **404**：403 会泄漏"这个 id 存在但不属于你"。
 *    这里只管"你是谁"，"你能不能看这条"在各服务的查询里做。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'

import { ApiError } from './errors.ts'
import type { TokenService } from '../modules/auth/token.ts'
import type { RefreshService } from '../modules/auth/refresh.ts'

export interface AuthContext {
  userId: string
  sessionId: string
}

declare module 'fastify' {
  interface FastifyRequest {
    /** 由 authGuard 填。**没经过守卫的路由读它应该报错**，所以用 optional */
    auth?: AuthContext
  }
}

export interface AuthGuardDeps {
  tokens: TokenService
  refresh: RefreshService
}

/**
 * 注册 `app.requireAuth` 并给 request 挂 `auth` 字段。
 * @param app Fastify 实例（app.ts 在注册业务路由**之前**调用）
 * @param deps.tokens TokenService —— 验 access 的签名/过期/iss/aud
 * @param deps.refresh RefreshService —— `isSessionLive` 查 session 有没有被吊销
 * @returns 无；成功时路由里可以写 `preHandler: app.requireAuth`
 * @sideEffect 改 Fastify 实例（decorate / decorateRequest），之后所有请求都多一个可选 `auth`
 */
export async function registerAuthGuard(app: FastifyInstance, deps: AuthGuardDeps): Promise<void> {
  app.decorateRequest('auth', undefined)

  /**
   * 在需要的路由上 `preHandler: app.requireAuth`。
   *
   * ⚠️ **不做成全局 hook** —— 那样 `/health/*` 和 `/auth/*` 也会被拦。
   *    显式挂在业务路由上，"哪些接口需要登录"一眼看得出来。
   */
  app.decorate('requireAuth', async (req: FastifyRequest) => {
    const header = req.headers.authorization
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw new ApiError('UNAUTHENTICATED', { message: '还没登录', hint: '重新登录一次' })
    }
    const claims = await deps.tokens.verifyAccess(header.slice(7))
    if (!claims) {
      // ⚠️ 过期和签名不对**对外同一句话** —— 区分开会帮攻击者判断 token 状态
      throw new ApiError('UNAUTHENTICATED', { message: '登录状态已失效', hint: '重新登录一次' })
    }
    // ⚠️ **这一步是 AC05 的关键**：验签过了不等于还有效
    const live = await deps.refresh.isSessionLive(claims.sid)
    if (!live) {
      throw new ApiError('UNAUTHENTICATED', {
        message: '登录状态已失效',
        hint: '这个设备已被退出登录，重新登录一次',
      })
    }
    req.auth = { userId: claims.sub, sessionId: claims.sid }
  })
}

declare module 'fastify' {
  interface FastifyInstance {
    requireAuth: (req: FastifyRequest) => Promise<void>
  }
}

/** 取当前用户。**没经过守卫就抛**，不给"悄悄当匿名"的机会 */
/**
 * 取当前登录用户（userId + sessionId）。
 * @param req 当前请求；必须是挂过 `requireAuth` 的那条路由
 * @returns `{ userId, sessionId }` —— 服务层用它做 farm 归属判断与审计
 * @throws Error 路由忘了挂 `requireAuth`（编码错误，不是运行时问题）
 */
export function authOf(req: FastifyRequest): AuthContext {
  if (!req.auth) throw new Error('这个路由没挂 requireAuth —— 是编码错误，不是运行时问题')
  return req.auth
}
