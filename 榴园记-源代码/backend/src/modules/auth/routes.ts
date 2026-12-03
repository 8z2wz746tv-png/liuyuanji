/**
 * 认证 HTTP 路由。四条硬要求，每条都是具体的攻击面：
 * ① 请求体严格 Schema、unknown key 拒绝（宽松解析会让多塞 `role:"admin"` 的请求悄悄通过）；
 * ② H5 的 refresh 只走 Secure/HttpOnly/SameSite=Strict cookie、Path=/api/v1/auth，
 *    access 只在内存，不放 localStorage；
 * ③ cookie 驱动的 refresh/logout 必须带 `X-Client-Platform: h5` 且 Origin 在白名单；
 * ④ **平台字段不是授权依据** —— 它只决定从哪拿 refresh，不影响能访问什么。
 */
import { Type, type Static } from '@sinclair/typebox'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { authOf } from '../../plugins/auth-guard.ts'
import { ApiError } from '../../plugins/errors.ts'
import type { AuthService } from './service.ts'
import type { RefreshService } from './refresh.ts'
import type { AppConfig } from '../../config.ts'
import { isPrivateLanOrigin } from '../../shared/lan.ts'

/* ── TypeBox Schema。**additionalProperties: false 是安全要求，不是洁癖** ── */
const PhoneBody = Type.Object(
  { phone: Type.String({ minLength: 6, maxLength: 20 }) },
  { additionalProperties: false }
)
/** 注册：手机号 + 密码 */
const RegisterBody = Type.Object(
  {
    phone: Type.String({ minLength: 6, maxLength: 20 }),
    /**
     * ⚠️ **验证码是必填的**。
     *    它证明"这个手机号是他的" —— 去掉的话，任何人都能拿别人的号注册，
     *    而号的主人再想注册会看到"已被注册"，且永远拿不回来。
     */
    code: Type.String({ minLength: 6, maxLength: 6, pattern: '^[0-9]{6}$' }),
    // ⚠️ 长度上限 64 跟 `PASSWORD_MAX` 一致 —— 两处不一致的话，
    //    schema 放过去的请求会在服务层被拒，用户看到的话术还不一样
    password: Type.String({ minLength: 8, maxLength: 64 }),
    termsVersion: Type.String({ minLength: 1, maxLength: 20 }),
    privacyVersion: Type.String({ minLength: 1, maxLength: 20 }),
    deviceLabel: Type.Optional(Type.String({ maxLength: 80 })),
  },
  { additionalProperties: false }
)

/** 密码登录 */
const LoginBody = Type.Object(
  {
    phone: Type.String({ minLength: 6, maxLength: 20 }),
    password: Type.String({ minLength: 1, maxLength: 64 }),
    deviceLabel: Type.Optional(Type.String({ maxLength: 80 })),
  },
  { additionalProperties: false }
)

const VerifyBody = Type.Object(
  {
    phone: Type.String({ minLength: 6, maxLength: 20 }),
    code: Type.String({ minLength: 6, maxLength: 6, pattern: '^[0-9]{6}$' }),
    termsVersion: Type.String({ minLength: 1, maxLength: 20 }),
    privacyVersion: Type.String({ minLength: 1, maxLength: 20 }),
    deviceLabel: Type.Optional(Type.String({ maxLength: 80 })),
  },
  { additionalProperties: false }
)

/**
 * 注册认证路由所需的依赖。全部由 `buildApp()` 组装后传进来，路由自己不建连接。
 */
export interface AuthRoutesDeps {
  auth: AuthService
  refresh: RefreshService
  config: AppConfig
  /**
   * ⚠️ 开园挂在登录上：新用户第一次登录后没有园子，而 6 处业务接口都报
   *    「还没有果园」—— 走进去是死胡同。登录成功时顺手开好（幂等）。
   * ⚠️ 开园逻辑本身在 `modules/farms/provision.ts` ——
   *    认证流程不该知道"园子要建 plot"这种事。
   */
  ensureFarm?: ((userId: string) => Promise<{ farmId: string; created: boolean }>) | null
}

/**
 * 从 `X-Client-Platform` 头判断客户端平台。
 * @param req Fastify 请求，头由前端 `services/backend/client.ts` 统一带上
 * @returns 'h5' 表示 refresh 走 cookie；其它（含缺头）一律当 'app'，走 body
 */
function clientPlatform(req: FastifyRequest): 'h5' | 'app' {
  const v = req.headers['x-client-platform']
  return v === 'h5' ? 'h5' : 'app'
}

/**
 * 挂上认证的 7 个路由：otp / verify / register / login / me-password / refresh / logout。
 * @param app Fastify 实例，由 `buildApp()` 组装时传入
 * @param deps.auth 认证服务，`buildApp()` 用 pool+config+sms+tokens 建好
 * @param deps.refresh 刷新服务，refresh 与 logout 两个路由用它
 * @param deps.config 读 `isProduction`/`demoLan`（cookie 的 Secure）与 `allowedOrigins`
 * @param deps.ensureFarm 登录成功后幂等开园，实现在 `modules/farms/provision.ts`
 * @returns 无返回值
 * @sideEffect 注册 HTTP 路由；登录类路由会写库、发短信、种 refresh cookie
 */
export async function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): Promise<void> {
  const { auth, refresh, config } = deps
  const ensureFarm = deps.ensureFarm ?? null

  const refreshCookieOptions = {
    // ⚠️ 三条都要（规格 01 §4）：
    httpOnly: true, // JS 读不到，XSS 偷不走
    /**
     * ⚠️ `Secure` 在 http 下不能设 —— 设了浏览器直接丢掉 cookie。
     *    现场演示走局域网 http，关掉才行，否则症状是"登录正常、刷新就掉登录态"
     *    （登录走 access token 不依赖 cookie，**只有刷新页面才依赖**，极误导）。
     *
     *    ⚠️ 生产（https）仍照旧设 `Secure`，这条没放宽。
     */
    secure: config.isProduction && !config.demoLan,
    sameSite: 'strict' as const, // 跨站请求不带 —— CSRF 的第一道
    path: '/api/v1/auth', // 只在这个前缀下带，别的接口不会顺手带上
    maxAge: 30 * 24 * 3600,
  }

  /* ── 发验证码 ── */
  /**
   * POST /api/v1/auth/otp —— 发登录/注册验证码。
   * 调用方：`src/services/backend/auth.ts` 的 `sendOtp()`，登录页点"获取验证码"。
   * 请求体（schema `PhoneBody`，多传键一律 400）：`phone` 字符串 6–20 位。
   * 去向：`auth.sendOtp()` → 查 `otp_challenges` 判号码/IP 限额 → 调短信 provider →
   *   写一行 `otp_challenges`（phone_hmac/otp_hmac/expires_at/send_state/ip_hmac）。
   * 成功：`{ok:true,data:{sent,reallySent,expiresInSeconds}}`；`reallySent:false`
   *   只说明开发 provider 没真发，不是失败。
   * 失败：号码或 IP 超限 → 429 `RATE_LIMITED` + `Retry-After` 头；
   *   号码格式不对 → 400 `VALIDATION_FAILED`。
   */
  app.post<{ Body: Static<typeof PhoneBody> }>(
    '/api/v1/auth/otp',
    { schema: { body: PhoneBody } },
    async (req, reply: FastifyReply) => {
      const r = await auth.sendOtp(req.body.phone, req.ip)
      if (!r.ok) {
        // AC03：超限必须 429 + Retry-After（规格 03 §1）
        if (r.error === 'PHONE_QUOTA' || r.error === 'IP_QUOTA') {
          void reply.header('Retry-After', String(r.retryAfterSeconds ?? 60))
          return reply.code(429).send({
            ok: false,
            code: 'RATE_LIMITED',
            message: '操作太频繁了',
            hint: `等 ${r.retryAfterSeconds ?? 60} 秒再试`,
            requestId: String(req.id),
          })
        }
        throw new ApiError('VALIDATION_FAILED', { message: '手机号格式不对', hint: '填 11 位大陆手机号' })
      }
      // ⚠️ **不把验证码回给客户端**（生产）。dev 也不回 ——
      //    测试读码走注入的 DevSmsProvider inbox，不开公网后门（规格 01 §4）
      return reply.send({
        ok: true,
        data: { sent: true, reallySent: r.reallySent, expiresInSeconds: r.expiresInSeconds },
        requestId: String(req.id),
      })
    }
  )

  /* ── 验码登录 ── */
  /**
   * POST /api/v1/auth/verify —— 验证码登录，号码没注册过就顺手建号。
   * 调用方：`src/services/backend/auth.ts` 的 `verifyOtp()`，登录页"验证码登录"。
   * 请求体（schema `VerifyBody`）：`phone` 6–20；`code` 6 位纯数字
   *   （pattern `^[0-9]{6}$`）；`termsVersion`/`privacyVersion` 各 1–20 位（协议版本）；
   *   可选 `deviceLabel` ≤80，写进 `auth_sessions.device_label`。
   * 去向：`auth.verifyOtp()` → 锁行消费 `otp_challenges` → 建或取 `users` →
   *   写 `auth_sessions` + `refresh_tokens`；之后钩子 `ensureFarm` 幂等开园。
   * 成功：`{ok:true,data:{accessToken,userId,sessionId,farmId,farmCreated,farmError}}`，
   *   app 平台额外回 `refreshToken`（h5 只走 cookie）。
   * 失败：码错/过期/已用 → 401 `OTP_INVALID`（话术统一，防账号枚举）。
   */
  app.post<{ Body: Static<typeof VerifyBody> }>(
    '/api/v1/auth/verify',
    { schema: { body: VerifyBody } },
    async (req, reply: FastifyReply) => {
      const platform = clientPlatform(req)
      const r = await auth.verifyOtp({
        rawPhone: req.body.phone,
        code: req.body.code,
        platform,
        deviceLabel: req.body.deviceLabel ?? null,
        termsVersion: req.body.termsVersion,
        privacyVersion: req.body.privacyVersion,
      })
      if (!r.ok) {
        // ⚠️ **一致的外部话术**（规格 01 §4：手机号用户枚举防护）。
        //    不管码错、过期、还是手机号没注册过，对外都是同一句 ——
        //    否则能靠错误信息的差异枚举出哪些号在用。
        throw new ApiError('OTP_INVALID', {
          message: '验证码不对或已过期',
          hint: '重新获取一个',
        })
      }
      void reply.setCookie('refresh_token', r.refreshToken, refreshCookieOptions)

      // ⚠️ **登录成功顺手开园**（幂等）。新用户没有园子的话，
      //    后面每个业务接口都会报「这个账号还没有果园」——
      //    那不是"下一步"，那是**死胡同**。
      //
      //    ⚠️ 开园失败**不能让登录失败** —— 用户已经登录成功了
      //       （session 都签发并落库了），园子没建好是另一件事。
      //       所以这里吞掉异常但**如实报在响应里**，
      //       让客户端知道"登录成功但园子没开好"。
      let farm: { farmId: string; created: boolean } | null = null
      let farmError: string | null = null
      if (ensureFarm) {
        try {
          farm = await ensureFarm(r.userId)
        } catch (e) {
          farmError = e instanceof Error ? e.message : String(e)
          req.log.error(`登录成功但开园失败（userId=${r.userId}）：${farmError}`)
        }
      }

      return reply.send({
        ok: true,
        data: {
          // ⚠️ H5 把 access 放**内存**；App 也是内存。
          //    响应里给它是为了这个；**不要**让客户端写 localStorage
          accessToken: r.accessToken,
          // App 走 body 拿 refresh；H5 走 cookie（body 里不回，少一处泄漏面）
          ...(platform === 'app' ? { refreshToken: r.refreshToken } : {}),
          userId: r.userId,
          sessionId: r.sessionId,
          // ⚠️ 客户端拿它决定"直接进首页"还是"先引导新建果园"
          farmId: farm?.farmId ?? null,
          farmCreated: farm?.created ?? false,
          farmError,
        },
        requestId: String(req.id),
      })
    }
  )

  /**
   * 开园 + 拼响应体。**三处（注册/密码登录/验证码登录）共用一处**。
   *
   * ⚠️ **不抽的话**会复制三遍，而里面那条"开园失败不能让登录失败"的
   *    判断一旦漏掉一处，那个路径就会变成"登录成功但进不去"。
   */
  async function finishLogin(
    req: FastifyRequest,
    reply: FastifyReply,
    r: { userId: string; sessionId: string; accessToken: string; refreshToken: string },
    platform: string
  ): Promise<FastifyReply> {
    void reply.setCookie('refresh_token', r.refreshToken, refreshCookieOptions)

    // ⚠️ **登录成功顺手开园**（幂等）。新用户没有园子的话，
    //    后面每个业务接口都会报「这个账号还没有果园」——
    //    那不是"下一步"，那是**死胡同**。
    //
    //    ⚠️ 开园失败**不能让登录失败** —— session 都签发并落库了，
    //       园子没建好是另一件事。所以吞掉异常但**如实报在响应里**。
    let farm: { farmId: string; created: boolean } | null = null
    let farmError: string | null = null
    if (ensureFarm) {
      try {
        farm = await ensureFarm(r.userId)
      } catch (e) {
        farmError = e instanceof Error ? e.message : String(e)
        req.log.error(`登录成功但开园失败（userId=${r.userId}）：${farmError}`)
      }
    }

    return reply.send({
      ok: true,
      data: {
        accessToken: r.accessToken,
        // App 走 body 拿 refresh；H5 走 cookie（body 里不回，少一处泄漏面）
        ...(platform === 'app' ? { refreshToken: r.refreshToken } : {}),
        userId: r.userId,
        sessionId: r.sessionId,
        // ⚠️ 客户端拿它决定"直接进首页"还是"先引导新建果园"
        farmId: farm?.farmId ?? null,
        farmCreated: farm?.created ?? false,
        farmError,
      },
      requestId: String(req.id),
    })
  }

  /* ── 注册（手机号 + 密码）── */
  /**
   * POST /api/v1/auth/register —— 手机号 + 验证码 + 密码注册。
   * 调用方：`src/services/backend/auth.ts` 的 `registerWithPassword()`，注册页。
   * 请求体（schema `RegisterBody`）：`phone` 6–20；`code` 6 位数字（必填）；
   *   `password` 8–64（上限跟 `PASSWORD_MAX` 对齐）；`termsVersion`/`privacyVersion` 1–20；
   *   可选 `deviceLabel` ≤80。
   * 去向：`auth.register()` → 查 `users.phone_hmac` 是否占用 → 消费 `otp_challenges` →
   *   插 `users`(password_hash/password_algo) + `user_settings` + `auth_sessions` + `refresh_tokens`。
   * 成功：交给 `finishLogin()` 拼响应，形状同 verify。
   * 失败：号码已占 → 409 `PHONE_TAKEN`；弱密码 → 400 `WEAK_PASSWORD`；
   *   验证码四种失败统一 401 `OTP_INVALID`；号码格式不对 → 400 `VALIDATION_FAILED`。
   */
  app.post<{ Body: Static<typeof RegisterBody> }>(
    '/api/v1/auth/register',
    { schema: { body: RegisterBody } },
    async (req, reply: FastifyReply) => {
      const platform = clientPlatform(req)
      const r = await auth.register({
        rawPhone: req.body.phone,
        code: req.body.code,
        password: req.body.password,
        platform,
        deviceLabel: req.body.deviceLabel ?? null,
        termsVersion: req.body.termsVersion,
        privacyVersion: req.body.privacyVersion,
      })
      if (!r.ok) {
        if (r.error === 'PHONE_TAKEN') throw new ApiError('PHONE_TAKEN')
        if (r.error === 'WEAK_PASSWORD') throw new ApiError('WEAK_PASSWORD')
        // ⚠️ 验证码那几种失败**共用一个话术**（规格 01 §4：不泄露"这个号有没有发过码"）
        if (
          r.error === 'OTP_INVALID' || r.error === 'OTP_EXPIRED' ||
          r.error === 'OTP_ALREADY_CONSUMED' || r.error === 'OTP_TOO_MANY_ATTEMPTS'
        ) {
          throw new ApiError('OTP_INVALID', {
            message: '验证码不对或已过期',
            hint: '重新获取一个',
          })
        }
        throw new ApiError('VALIDATION_FAILED', {
          message: '手机号填得不对',
          hint: '填 11 位大陆手机号',
        })
      }
      return finishLogin(req, reply, r, platform)
    }
  )

  /* ── 密码登录 ── */
  /**
   * POST /api/v1/auth/login —— 密码登录。
   * 调用方：`src/services/backend/auth.ts` 的 `loginWithPassword()`，登录页"密码登录"。
   * 请求体（schema `LoginBody`）：`phone` 6–20；`password` 1–64（这里不校验强度，
   *   老账号的密码可能是旧规则下的）；可选 `deviceLabel` ≤80。
   * 去向：`auth.loginWithPassword()` → 按 phone_hmac 查 `users`（行锁）→ 验 scrypt →
   *   清失败计数 → 写 `auth_sessions` + `refresh_tokens`。
   * 成功：交给 `finishLogin()` 拼响应，形状同 verify。
   * 失败：锁定期内 → 429 `ACCOUNT_LOCKED` + `retry-after` 头 + `details.retryAfterSeconds`；
   *   号码不存在或密码错 → 401 `BAD_CREDENTIALS`（同一个码，不提供账号枚举）。
   */
  app.post<{ Body: Static<typeof LoginBody> }>(
    '/api/v1/auth/login',
    { schema: { body: LoginBody } },
    async (req, reply: FastifyReply) => {
      const platform = clientPlatform(req)
      const r = await auth.loginWithPassword({
        rawPhone: req.body.phone,
        password: req.body.password,
        platform,
        deviceLabel: req.body.deviceLabel ?? null,
      })
      if (!r.ok) {
        // ⚠️ **锁定时要说清还能等多久**，并带 `Retry-After`（规格 03 §1）。
        //    只说"错误太多"的话，用户会一直试，每试一次锁得更久。
        if (r.error === 'ACCOUNT_LOCKED') {
          const secs =
            r.lockedUntilMs === undefined
              ? 900
              : Math.max(1, Math.ceil((r.lockedUntilMs - Date.now()) / 1000))
          void reply.header('retry-after', String(secs))
          throw new ApiError('ACCOUNT_LOCKED', {
            hint: `等 ${Math.ceil(secs / 60)} 分钟再试，或者用验证码登录`,
            details: { retryAfterSeconds: secs },
          })
        }
        // ⚠️ 其它一律 BAD_CREDENTIALS —— **不区分"号不存在"和"密码错"**
        throw new ApiError('BAD_CREDENTIALS')
      }
      return finishLogin(req, reply, r, platform)
    }
  )

  /**
   * 改密码 / 设密码。
   *
   * ⚠️ **`currentPassword` 是可选的**：
   *    · 记得旧密码 → 传它，必须验过
   *    · 忘了旧密码 → 传 `null`，**但前提是身份已经由验证码证明过**
   *      （即：走"验证码登录"进来，再调这个接口设新密码）
   *
   * ⚠️ 这个接口**必须有登录态**（`requireAuth`）——
   *    "不用旧密码"的正当性完全建立在"你已经登录了"之上。
   */
  /**
   * PUT /api/v1/me/password —— 改密码（记得旧密码）或设密码（验证码登录进来的）。
   * 调用方：`src/services/backend/entities.ts` 的 `changePassword()`，"我的"页。
   * 需要登录态：`preHandler: app.requireAuth`，即 `Authorization: Bearer <access>`。
   * 请求体：`newPassword` 8–64；可选 `currentPassword` 字符串 ≤64 或 null
   *   （null 或不传 = 走"身份已由验证码证明"那条路，靠 `req.auth.userId`）。
   * 去向：`auth.changePassword()` → 写 `users` 的 password_hash/password_algo/
   *   password_updated_at，并把**其它** `auth_sessions` 标 revoked_at（当前这台保留）。
   * 成功：`{ok:true,data:{changed:true,revokedOtherSessions}}`。
   * 失败：弱密码/新旧相同 → 400 `WEAK_PASSWORD`/`PASSWORD_UNCHANGED`；旧密码错 →
   *   401 `BAD_CREDENTIALS`；锁定中 → 429 `ACCOUNT_LOCKED`；账号没了 → 401 `UNAUTHENTICATED`。
   */
  app.put(
    '/api/v1/me/password',
    {
      schema: {
        body: Type.Object(
          {
            newPassword: Type.String({ minLength: 8, maxLength: 64 }),
            currentPassword: Type.Optional(Type.Union([Type.String({ maxLength: 64 }), Type.Null()])),
          },
          { additionalProperties: false }
        ),
      },
      preHandler: app.requireAuth,
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const a = authOf(req)
      const body = req.body as { newPassword: string; currentPassword?: string | null }
      const r = await auth.changePassword({
        userId: a.userId,
        currentSessionId: a.sessionId,
        currentPassword: body.currentPassword ?? null,
        newPassword: body.newPassword,
      })
      if (!r.ok) {
        if (r.error === 'WEAK_PASSWORD') throw new ApiError('WEAK_PASSWORD')
        if (r.error === 'PASSWORD_UNCHANGED') throw new ApiError('PASSWORD_UNCHANGED')
        if (r.error === 'ACCOUNT_LOCKED') {
          throw new ApiError('ACCOUNT_LOCKED', { hint: '等一会儿再试' })
        }
        if (r.error === 'BAD_CREDENTIALS') {
          // ⚠️ 这里是**已登录**状态下验旧密码，说"旧密码不对"不泄露任何东西
          //    （不像登录接口要防账号枚举）
          throw new ApiError('BAD_CREDENTIALS', { message: '旧密码不对', hint: '想不起来了？退出后用验证码登录，再回来设新密码' })
        }
        throw new ApiError('UNAUTHENTICATED')
      }
      return reply.send({
        ok: true,
        data: { changed: true, revokedOtherSessions: r.revokedOtherSessions },
        requestId: String(req.id),
      })
    }
  )

  /* ── 刷新 ── */
  /**
   * POST /api/v1/auth/refresh —— 用 refresh 换新 access，并把 refresh 轮换掉。
   * 调用方：`client.ts` 撞 401 时的自动刷新、`auth.ts` 的 `refreshSession()` 冷启动恢复。
   * 请求头：`Idempotency-Key` 必须是 UUID（落 `refresh_replays.request_key`，那列是 uuid，
   *   只查长度会在 SQL 里炸成 500）；h5 从 cookie `refresh_token` 取并要求 `Origin`
   *   在白名单（与 CORS 同一套规则），其余平台从 body `{refreshToken}` 取。
   * 去向：`refresh.rotate()` → 事务里 `FOR UPDATE` 锁 `refresh_tokens` → 写新 token 行、
   *   `refresh_replays` 回执、刷 `auth_sessions.last_seen_at`。
   * 成功：`{ok:true,data:{accessToken,replayed}}`（app 平台额外回 `refreshToken`）。
   * 失败：key 缺失或非 UUID → 400 `VALIDATION_FAILED`；无凭证/失效/被重用 → 401
   *   `UNAUTHENTICATED`（同时清 cookie）；Origin 不在白名单 → 403 `FORBIDDEN`。
   */
  app.post('/api/v1/auth/refresh', async (req: FastifyRequest, reply: FastifyReply) => {
    const platform = clientPlatform(req)
    const idem = req.headers['idempotency-key']

    // ⚠️ **H5 必须带 Idempotency-Key**（规格 01 §4）。
    //    没有它，"响应丢了重试"和"token 被偷"分不出来。
    //
    //    ⚠️ **必须是 UUID 格式**。它是
    //       `refresh_replays.request_key` 的值，而那一列是 **UUID 类型** ——
    //       只校验长度的话，`"zzzzzzzzzzzz"` 这种能过长度检查、
    //       然后在 SQL 里炸成 `22P02 invalid input syntax for type uuid`，
    //       最终是 **500 INTERNAL**，客户端完全看不出是 key 写错了。
    if (typeof idem !== 'string' || idem.length < 8) {
      throw new ApiError('VALIDATION_FAILED', {
        message: '缺少 Idempotency-Key',
        hint: '刷新必须带一个 UUID 形式的幂等键',
      })
    }
    /**
     * ⚠️ UUID 格式必须**真的**校验：`idem.length < 8` 只挡了"太短"，
     *    而这一列是 UUID 类型，`"zzzzzzzzzzzz"` 会在 SQL 里炸成 500，
     *    客户端完全看不出是 key 写错了。
     * ⚠️ 不是理论风险：前端兜底分支曾返回 `idem-xxx`，在没有 `crypto.randomUUID`
     *    的环境每次刷新都会 500。
     */
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idem)) {
      throw new ApiError('VALIDATION_FAILED', {
        message: 'Idempotency-Key 要是 UUID 格式',
        hint: '例如 3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      })
    }

    let raw: string | undefined
    if (platform === 'h5') {
      // ⚠️ **cookie 驱动必须校验 Origin 和显式平台头**（规格 01 §4）。
      //    缺 Origin 的请求一律拒 —— 跨站表单提交是带 cookie 但不带 Origin 白名单的。
      const origin = req.headers.origin
      /**
       * ⚠️ 这里必须跟 CORS **同一套放行规则**：`DEMO_LAN=1` 只放宽 CORS 插件的话，
       *    局域网来源在 CORS 那关过了、到这关照样 403 ——
       *    后果是**整页数据全空**（刷新页面要靠 cookie 换 access，这步 403 就没会话）。
       * ⚠️ 它只在刷新时暴露（刚登录时 access 还是新的），所以测试全绿、藏了很久。
       * ⚠️ 复用 `isPrivateLanOrigin`，别在这里再写一份差不多的网段判断。
       */
      const originAllowed =
        typeof origin === 'string' &&
        (config.allowedOrigins.includes(origin) ||
          (config.demoLan && isPrivateLanOrigin(origin)))
      if (!originAllowed) {
        throw new ApiError('FORBIDDEN', {
          message: '这个来源不允许',
          hint: 'cookie 刷新只接受白名单 Origin',
        })
      }
      raw = req.cookies['refresh_token']
    } else {
      raw = (req.body as { refreshToken?: string } | undefined)?.refreshToken
    }

    if (typeof raw !== 'string' || raw.length === 0) {
      throw new ApiError('UNAUTHENTICATED', { message: '没有可用的刷新凭证', hint: '重新登录' })
    }

    const r = await refresh.rotate(raw, idem)
    if (!r.ok) {
      void reply.clearCookie('refresh_token', { path: '/api/v1/auth' })
      const map = {
        REFRESH_INVALID: 'UNAUTHENTICATED',
        SESSION_REVOKED: 'UNAUTHENTICATED',
        REFRESH_REUSED: 'UNAUTHENTICATED',
      } as const
      // ⚠️ 三种原因**对外同一句话**（不给攻击者区分"token 不存在"和"token 被重用"）
      throw new ApiError(map[r.error], { message: '登录状态已失效', hint: '重新登录一次' })
    }

    void reply.setCookie('refresh_token', r.refreshToken, refreshCookieOptions)
    return reply.send({
      ok: true,
      data: {
        accessToken: r.accessToken,
        replayed: r.replayed,
        ...(platform === 'app' ? { refreshToken: r.refreshToken } : {}),
      },
      requestId: String(req.id),
    })
  })

  /* ── 退出 ── */
  /**
   * POST /api/v1/auth/logout —— 退出当前会话。
   * 调用方：`src/services/backend/auth.ts` 的 `logout()`，"我的"页退出按钮。
   * 请求体：可选 `{sessionId}` —— 目前从 body 取，没有验签（见下面的内联说明）。
   * 去向：`refresh.logout(sid)` 给 `auth_sessions.revoked_at` 赋值（幂等）；
   *   此后这个 session 的 access 会被守卫的 `isSessionLive` 判死。
   * 成功：`{ok:true,data:{loggedOut:true}}`，并清 `refresh_token` cookie。
   * 失败：不抛业务错 —— 没带 sessionId 就当已退出。
   */
  app.post('/api/v1/auth/logout', async (req: FastifyRequest, reply: FastifyReply) => {
    // ⚠️ 从 access token 拿 sessionId。这里简化成从 cookie/body 拿，
    //    真正的"用 access 里的 sid"要等 auth 中间件（下一步）。
    const sid = (req.body as { sessionId?: string } | undefined)?.sessionId
    if (typeof sid === 'string' && sid.length > 0) await refresh.logout(sid)
    void reply.clearCookie('refresh_token', { path: '/api/v1/auth' })
    return reply.send({ ok: true, data: { loggedOut: true }, requestId: String(req.id) })
  })
}
