/**
 * `GET /api/v1/me` —— 当前登录者是谁、园子在哪。
 *
 * ⚠️ 必需：刷新页面后 access 没了，refresh 能换回新 token 但**响应里没有 farmId**，
 *    前端会知道会话有效却不知道该读哪个园子，结果是会话恢复了界面还是空的。
 *    （`/auth/verify` 有 farmId，但只在登录时返回一次。）
 * ⚠️ 不返回手机号：前端不需要，而且它是受控字段。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { Type, type Static } from '@sinclair/typebox'

import { authOf } from '../../plugins/auth-guard.ts'
import { ApiError } from '../../plugins/errors.ts'

export interface MeRoutesDeps {
  farmOf: (userId: string) => Promise<string | null>
  /** 读展示信息。⚠️ 两项都可能为 null（老账号没填过）—— 缺就是不缺，不编 */
  profileOf: (userId: string) => Promise<{ nickname: string | null; avatarMediaId: string | null }>
  /** 写昵称。`null` 表示清空。返回写进去的值 */
  setNicknameOf: (userId: string, nickname: string | null) => Promise<string | null>
  /** 绑头像。media 必须属于本账号的 farm 且 state='ready'（IDOR 防护在实现里） */
  setAvatarOf: (userId: string, mediaId: string) => Promise<string>
  /**
   * 这个账号有没有设过密码。
   *
   * ⚠️ **前端要它来决定"改密码"还是"设密码"** ——
   *    有密码的必须验旧密码，没密码的直接设。
   *    不返回它的话，界面只能一律要求"旧密码"，
   *    而验证码登录进来的老账号**没有旧密码可填**，会卡死。
   */
  hasPasswordOf: (userId: string) => Promise<boolean>
}

/** 昵称的库级口径跟迁移 016 一致：1..20 个字符，可空 */
const NICKNAME_RE = /^[\s\S]{1,20}$/

/**
 * 注册 `/api/v1/me` 系列路由（读身份 + 改资料），两个都挂 `requireAuth`。
 * @param app Fastify 实例
 * @param deps.farmOf 查用户当前农场，实现在 `buildApp()` 里（排除 archived）
 * @param deps.profileOf 读昵称/头像，实现里查 `users`
 * @param deps.setNicknameOf 写 `users.nickname`
 * @param deps.setAvatarOf 写 `users.avatar_media_id`（先验 media 属于本账号的 farm）
 * @param deps.hasPasswordOf 读 `users.password_hash IS NOT NULL`
 * @returns 无返回值
 * @sideEffect 注册两个 HTTP 路由；PUT 那个会写 `users`
 */
export async function registerMeRoutes(app: FastifyInstance, deps: MeRoutesDeps): Promise<void> {

  /**
   * `PUT /api/v1/me/profile` —— 改昵称 / 绑头像。
   *
   * ⚠️ **两个字段都可选**，传哪个改哪个 —— 一次只改名字或只换头像是常规操作，
   *    强制一起传的话客户端每次都得先读再写（还会互相覆盖）。
   * ⚠️ **传 `nickname: null` 是"清空"**，不是"不改" —— 要表达"不改"就别传这个键。
   */
  /** ⚠️ TypeBox 定义（跟 auth/routes.ts 同一模式）：Body 类型从它推导，不手写 */
  const UpdateProfileBody = Type.Object({
    /**
     * ⚠️ **必须 Type.Optional** —— 语义是"传哪个改哪个"。
     *    TypeBox 的 Type.Object 默认全 required，不套 Optional 的话
     *    只改昵称不传头像会 400（实测就是这条，单跑测试立刻抓到）。
     *    ⚠️ `nickname: null` 是"清空"，跟"不传"是两回事 —— 所以 Union 里要留 Type.Null()。
     */
    nickname: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 20 }), Type.Null()])),
    avatarMediaId: Type.Optional(Type.String({ format: 'uuid' })),
  })

  /**
   * 调用方：`src/services/backend/entities.ts` 的 `updateProfile()`，"我的"页改资料。
   * 参数：`nickname` 可选 1–20 字或 null（null = 清空）；`avatarMediaId` 可选，
   *   走 TypeBox `format: 'uuid'`，不合规直接 400。
   * 去向：`setNicknameOf` 写 `users.nickname`；`setAvatarOf` 先查 media 属本账号且
   *   state='ready'，再写 `users.avatar_media_id`。
   * 成功：`{ok:true,data:{profile:{nickname,avatarMediaId}}}`。
   * 失败：昵称超 20 字 → 400 `VALIDATION_FAILED`；media 不是自己的或没上传完 →
   *   404 `NOT_FOUND`；账号还没开园 → 403 `FORBIDDEN`。
   */
  app.put<{ Body: Static<typeof UpdateProfileBody> }>('/api/v1/me/profile', {
    preHandler: app.requireAuth,
    schema: { body: UpdateProfileBody },
  }, async (req, reply: FastifyReply) => {
    const auth = authOf(req)
    // ⚠️ TypeBox 的 required 语义：客户端不传这个键时 `req.body.nickname` 是 undefined
    if (req.body.nickname !== undefined) {
      // ⚠️ 空串/纯空格按"清空"算，不是存进去一个" "
      const trimmed = req.body.nickname?.trim() ?? null
      const value = trimmed === null || trimmed.length === 0 ? null : trimmed
      if (value !== null && !NICKNAME_RE.test(value)) {
        throw new ApiError('VALIDATION_FAILED', { message: '昵称要 1 到 20 个字' })
      }
      await deps.setNicknameOf(auth.userId, value)
    }
    if (req.body.avatarMediaId !== undefined) {
      await deps.setAvatarOf(auth.userId, req.body.avatarMediaId)
    }
    return reply.send({
      ok: true,
      data: { profile: await deps.profileOf(auth.userId) },
      requestId: String(req.id),
    })
  })
  /**
   * GET /api/v1/me —— 当前登录者是谁、园区在哪、有没有设过密码。
   * 调用方：`src/services/backend/entities.ts` 的 `me()`，前端冷启动/刷新页面后调它
   *   把 farmId 拿回来（`/auth/refresh` 的响应里没有 farmId）。
   * 参数：无 —— 用户身份来自 `Authorization: Bearer <access>` 的载荷。
   * 去向：`deps.farmOf` 查 `farms`、`profileOf` 与 `hasPasswordOf` 查 `users`。
   * 成功：`{ok:true,data:{userId,sessionId,farmId,hasPassword,profile}}`，
   *   `farmId` 可能是 null（开园失败过），前端要显示"果园没建好"而不是空台账。
   * 失败：没带 token 或会话已吊销 → 401 `UNAUTHENTICATED`（守卫抛）。
   */
  app.get('/api/v1/me', { preHandler: app.requireAuth }, async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = authOf(req)
    const farmId = await deps.farmOf(auth.userId)
    return reply.send({
      ok: true,
      data: {
        userId: auth.userId,
        sessionId: auth.sessionId,
        /**
         * ⚠️ **可能是 null** —— 账号还没开园（理论上登录时会自动开，
         *    但如果那一步失败了就是这个状态）。前端要能处理：
         *    显示"果园没建好，点这里重试"，**不是**显示一份空台账。
         */
        farmId,
        hasPassword: await deps.hasPasswordOf(auth.userId),
        profile: await deps.profileOf(auth.userId),
      },
      requestId: String(req.id),
    })
  })
}
