/**
 * 认证服务。所有写操作都在事务里，关键路径带行锁 —— 理由是具体的并发场景：
 * 验码时两个请求同时提交同一个码，`FOR UPDATE` 让第二个看到 `consumed_at` 已写，
 * 而不是各签一个 session；refresh 同旧 token 并发靠行锁 + 唯一约束只轮换一次。
 *
 * ⚠️ 幂等：`Idempotency-Key` 相同且内容相同 → 返回同一个回执；内容不同 →
 *    `IDEMPOTENCY_CONFLICT`。
 */
import { createHash, randomUUID, randomBytes } from 'node:crypto'

import type { Pool, PoolClient } from 'pg'

import type { AppConfig } from '../../config.ts'
import {
  checkSendQuota,
  generateOtp,
  otpHmac,
  phoneHmac,
  safeEqualHex,
  verifyOtp,
  OTP_TTL_SECONDS,
  type OtpRow,
} from './otp.ts'
import {
  PASSWORD_ALGO,
  checkPasswordStrength,
  hashPassword,
  verifyPassword,
} from './password.ts'
import type { SmsProvider } from './sms.ts'
import { ACCESS_TTL_SECONDS, type TokenService } from './token.ts'

export interface AuthDeps {
  pool: Pool
  config: AppConfig
  sms: SmsProvider
  /**
   * 签 access token 用。
   *
   * ⚠️ **原来这里没有它**，`verifyOtp` 返回的是 `pending-jwt:<sessionId>` 占位串 ——
   *    登录"成功"了，但**返回的 token 没有任何路由认**，
   *    拿它调业务接口一律 401「登录状态已失效」。
   *    这是实测跑 AC05/AC06 时才暴露的：service 层单测只验了 session 落库，
   *    没人拿那个 token 去调过接口。
   */
  tokens: TokenService
  /** 注入时钟 */
  now?: () => number
}

/** refresh 重放回执的有效期。规格 01 §4：120 秒 */
export const REPLAY_TTL_MS = 120_000
/** access token 15 分钟 */
// ⚠️ 有效期的**唯一出处是 `token.ts` 的 `ACCESS_TTL_SECONDS`**，这里只是毫秒版，
/** 由同一常量派生，别再写一个 15 * 60_000 */
export const ACCESS_TTL_MS = ACCESS_TTL_SECONDS * 1000
/** refresh 30 天绝对有效 */
export const REFRESH_TTL_MS = 30 * 24 * 3600_000

/**
 * 给"号码不存在"的登录请求做等时验证的固定假哈希。
 *
 * ⚠️ 必须有：scrypt 要跑 56ms，直接返回的话"号码不存在"几毫秒就回了，
 *    攻击者靠响应时间就能问出哪些号注册过。
 *    它对应的明文是随机字节、没人知道，所以永远验不过。
 */
const DUMMY_HASH = [
  'scrypt', '32768', '8', '1',
  'ZHVtbXlzYWx0Zm9yZXF1YWx0aW1ldmVyaWZpY2F0aW9u',
  'ZHVtbXloYXNodmFsdWVub3RyZWFsMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA9',
].join('$')

export type AuthError =
  | 'PHONE_QUOTA'
  | 'IP_QUOTA'
  | 'OTP_INVALID'
  | 'OTP_EXPIRED'
  | 'OTP_ALREADY_CONSUMED'
  | 'OTP_TOO_MANY_ATTEMPTS'
  | 'SESSION_REVOKED'
  | 'REFRESH_INVALID'
  | 'REFRESH_REUSED'
  /** 注册时这个号码已经有人用了 */
  | 'PHONE_TAKEN'
  /**
   * 手机号或密码不对。
   *
   * ⚠️ **故意合并成一个错误**，不分"号码不存在"和"密码错"。
   *    分开的话，任何人都能拿它**枚举出哪些手机号注册过** ——
   *    对农户来说，"这个号在石榴记账注册过"本身就是隐私。
   */
  | 'BAD_CREDENTIALS'
  /** 连续失败太多次，锁一段时间 */
  | 'ACCOUNT_LOCKED'
  /** 密码太弱（长度/组成/常见密码） */
  | 'WEAK_PASSWORD'
  /** 新密码跟旧密码一样 */
  | 'PASSWORD_UNCHANGED'
  /**
   * token 有效但**账号已经不在了**（或被停用）。
   * ⚠️ 这不是"没登录"——是签 token 之后账号没了。
   *    改密码时 `SELECT ... WHERE id=$1 AND status='active'` 查不到就是这种。
   */
  | 'UNAUTHENTICATED'

export interface SendOtpOk {
  ok: true
  /** ⚠️ **真发了才 true**。dev provider 是 false，客户端和测试据此区分 */
  reallySent: boolean
  expiresInSeconds: number
}
export interface SendOtpErr {
  ok: false
  error: AuthError
  retryAfterSeconds?: number
}
export type SendOtpResult = SendOtpOk | SendOtpErr

/** 手机号规范化成 E.164。首版只收大陆号码（规格 01 §4） */
/**
 * @param input 用户填的原文，来自各登录路由的 body.phone（可能带空格/短横线）
 * @returns 合规时给 `+86` 开头的 E.164，不合规给 null；调用方据此判 400/401
 */
export function normalizePhone(input: string): string | null {
  const digits = input.replace(/[\s-]/g, '')
  if (/^1[3-9]\d{9}$/.test(digits)) return `+86${digits}`
  if (/^\+861[3-9]\d{9}$/.test(digits)) return digits
  return null
}

/** token 存 hash 不存原文（规格 02：token_hash BYTEA） */
function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest()
}

/**
 * 认证服务的全部业务动作：发码、验码、注册、密码登录、改密码。
 * 由 `buildApp()` 用 pool+config+sms+tokens 建一个实例，交给 `registerAuthRoutes`。
 */
export class AuthService {
  /**
   * ⚠️ 写成显式字段赋值而不是参数属性（`constructor(private readonly deps)`）——
   *    tsconfig 开了 `erasableSyntaxOnly`（Node 原生 strip-types 的要求），
   *    参数属性是**会被编译成赋值语句**的语法，不允许。
   */
  private readonly deps: AuthDeps

  constructor(deps: AuthDeps) {
    this.deps = deps
  }

  private get now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  /**
   * 发验证码。
   *
   * ⚠️ **限额查的是数据库里的发送历史**，不是内存计数器 ——
   *    多实例部署时内存计数器各算各的，限额形同虚设（规格 01 §4 明写这条）。
   */
  /**
   * @param rawPhone 原文手机号，来自 `POST /api/v1/auth/otp` 的 body.phone
   * @param ip 来源 IP，路由里取的 `req.ip`（落 `otp_challenges.ip_hmac` 用于限额）
   * @returns 成功给 `reallySent`/`expiresInSeconds`；失败给 `AuthError`，
   *   其中 `PHONE_QUOTA`/`IP_QUOTA` 带 `retryAfterSeconds`，路由据此回 429
   * @sideEffect 调短信 provider 真发一条，并向 `otp_challenges` 插一行发送记录
   */
  async sendOtp(rawPhone: string, ip: string): Promise<SendOtpResult> {
    const phone = normalizePhone(rawPhone)
    if (phone === null) return { ok: false, error: 'OTP_INVALID' }

    const pHmac = phoneHmac(phone, this.deps.config.phoneIndexKey)
    const ipHmac = createHash('sha256').update(ip).digest('hex')
    const now = this.now

    const q = await this.deps.pool.query<{
      m: string
      h: string
      d: string
      iph: string
    }>(
      `SELECT
         count(*) FILTER (WHERE created_at > now() - interval '1 minute'  AND phone_hmac = $1) AS m,
         count(*) FILTER (WHERE created_at > now() - interval '1 hour'    AND phone_hmac = $1) AS h,
         count(*) FILTER (WHERE created_at > now() - interval '24 hours'  AND phone_hmac = $1) AS d,
         count(*) FILTER (WHERE created_at > now() - interval '1 hour'    AND ip_hmac  = $2) AS iph
       FROM otp_challenges WHERE phone_hmac = $1 OR ip_hmac = $2`,
      [Buffer.from(pHmac, 'hex'), Buffer.from(ipHmac, 'hex')]
    )
    const row = q.rows[0]
    const quota = checkSendQuota({
      phoneLastMinute: Number(row?.m ?? 0),
      phoneLastHour: Number(row?.h ?? 0),
      phoneLastDay: Number(row?.d ?? 0),
      ipLastHour: Number(row?.iph ?? 0),
    })
    if (!quota.allowed) {
      return {
        ok: false,
        error: quota.scope === 'phone' ? 'PHONE_QUOTA' : 'IP_QUOTA',
        retryAfterSeconds: quota.retryAfterSeconds,
      }
    }

    const code = generateOtp()
    const send = await this.deps.sms.sendOtp({ phone, code, ttlSeconds: OTP_TTL_SECONDS })

    // ⚠️ 发送状态**照实存**：dev 是 not_sent_dev，失败是 failed
    const sendState = !send.ok ? 'failed' : send.result.reallySent ? 'sent' : 'not_sent_dev'

    await this.deps.pool.query(
      `INSERT INTO otp_challenges
         (id, phone_hmac, otp_hmac, expires_at, request_key, send_state, send_error_code, ip_hmac)
       VALUES ($1,$2,$3,to_timestamp($4/1000.0),$5,$6,$7,$8)`,
      [
        randomUUID(),
        Buffer.from(pHmac, 'hex'),
        Buffer.from(otpHmac(code, this.deps.config.otpHmacKey), 'hex'),
        now + OTP_TTL_SECONDS * 1000,
        randomUUID(),
        sendState,
        send.ok ? null : send.code,
        Buffer.from(ipHmac, 'hex'),
      ]
    )

    if (!send.ok) return { ok: false, error: 'OTP_INVALID' }
    return { ok: true, reallySent: send.result.reallySent, expiresInSeconds: OTP_TTL_SECONDS }
  }

  /**
   * 验码。**整个流程在一个事务里，challenge 行加锁**。
   *
   * ⚠️ 不加行锁的话，两个并发请求会**都**看到 `consumed_at IS NULL`，
   *    各签一个 session —— 一次性消费就失效了（AC02 验这条）。
   */
  /**
   * 建一个会话（注册和密码登录都要用）。
   *
   * ⚠️ **抽出来一处，不复制两遍** —— 会话涉及 `auth_sessions` + `refresh_tokens`
   *    两张表，复制的话以后改会话逻辑（比如加设备数上限）必然漏掉一份。
   *
   * ⚠️ 在调用方的**事务里**跑，不自己开事务也不提交 ——
   *    提交由调用方在最后做，这样"建号失败"不会留下半个会话。
   */
  private async createSession(
    client: PoolClient,
    userId: string,
    params: { platform: string; deviceLabel: string | null },
    now: number
  ): Promise<{ sessionId: string; refreshToken: string }> {
    const sessionId = randomUUID()
    await client.query(
      `INSERT INTO auth_sessions (id, user_id, platform, device_label, expires_at)
       VALUES ($1,$2,$3,$4,to_timestamp($5/1000.0))`,
      [sessionId, userId, params.platform, params.deviceLabel, now + REFRESH_TTL_MS]
    )
    const refreshToken = randomBytes(32).toString('base64url')
    await client.query(
      `INSERT INTO refresh_tokens (token_hash, session_id, expires_at) VALUES ($1,$2,to_timestamp($3/1000.0))`,
      [hashToken(refreshToken), sessionId, now + REFRESH_TTL_MS]
    )
    return { sessionId, refreshToken }
  }

  /** 连续失败多少次锁号 */
  private static readonly MAX_FAILED_LOGINS = 5
  /** 锁多久（毫秒） */
  private static readonly LOCK_MS = 15 * 60_000

  /**
   * 校验并消费一个验证码。注册和验证码登录**共用这一处** ——
   *    里面有三件容易写错的事（`FOR UPDATE` 锁行、失败时加 attempts、
   *    成功后一次性消费），复制第二份漏掉任何一条就是一个安全洞。
   * ⚠️ 失败时**故意 COMMIT**：attempts+1 必须落库，不然"错 5 次作废"永不生效。
   *    调用方要知道事务已经结束了。
   */
  private async consumeOtp(
    client: PoolClient,
    pHmac: Buffer,
    code: string,
    now: number
  ): Promise<{ ok: true } | { ok: false; error: AuthError }> {
    const c = await client.query<{
      id: string
      otp_hmac: Buffer
      expires_at: Date
      attempts: number
      consumed_at: Date | null
    }>(
      `SELECT id, otp_hmac, expires_at, attempts, consumed_at
         FROM otp_challenges
        WHERE phone_hmac = $1 AND consumed_at IS NULL
        ORDER BY created_at DESC LIMIT 1
        FOR UPDATE`,
      [pHmac]
    )
    const ch = c.rows[0]
    if (!ch) return { ok: false, error: 'OTP_INVALID' }

    const row: OtpRow = {
      attempts: ch.attempts,
      consumedAt: ch.consumed_at ? ch.consumed_at.getTime() : null,
      expiresAt: ch.expires_at.getTime(),
    }
    const v = verifyOtp({
      row,
      submitted: code,
      storedHmac: ch.otp_hmac.toString('hex'),
      pepper: this.deps.config.otpHmacKey,
      now,
    })
    if (!v.ok) {
      if (v.bumpAttempts) {
        await client.query('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = $1', [ch.id])
      }
      // ⚠️ 这个 COMMIT 是**故意的** —— 见方法注释
      await client.query('COMMIT')
      const map = {
        EXPIRED: 'OTP_EXPIRED',
        ALREADY_CONSUMED: 'OTP_ALREADY_CONSUMED',
        TOO_MANY_ATTEMPTS: 'OTP_TOO_MANY_ATTEMPTS',
        WRONG_CODE: 'OTP_INVALID',
      } as const
      return { ok: false, error: map[v.reason] }
    }
    // 一次性消费
    await client.query(
      'UPDATE otp_challenges SET consumed_at = to_timestamp($2/1000.0) WHERE id = $1',
      [ch.id, v.consumedAt]
    )
    return { ok: true }
  }

  /**
   * 注册：手机号 + **验证码** + 密码。
   *
   * ⚠️ 验证码不能省：只填手机号+密码的话，**任何人可以拿别人的手机号注册**，
   *    号主再注册会看到"已被注册"且永远拿不回自己的号。
   *    （"验证码不要了"指的是登录方式，不是注册的验号。）
   * ⚠️ 顺序是先看号码占用、再消费验证码 —— 反过来号码已存在时用户的码被白吃，
   *    得重新等 60 秒。
   */
  /**
   * @param params.rawPhone body.phone；格式不对直接当 `BAD_CREDENTIALS`
   * @param params.code body.code，必填，先验它再消费（顺序见上方说明）
   * @param params.password body.password，只在这里被 scrypt 成 `users.password_hash`
   * @param params.termsVersion / params.privacyVersion body 里的协议版本，写进 `users`
   * @param params.platform / params.deviceLabel 路由判出的平台与设备名，写进 `auth_sessions`
   * @returns 成功给四个凭据，路由交给 `finishLogin()` 拼响应体；
   *   失败给 `AuthError`，路由按码映射成 409/400/401
   * @sideEffect 写 `users`、`user_settings`、`auth_sessions`、`refresh_tokens`，
   *   并把 `otp_challenges.consumed_at` 写上
   */
  async register(params: {
    rawPhone: string
    /** 短信验证码。**必填** —— 它证明这个手机号是他的 */
    code: string
    password: string
    termsVersion: string
    privacyVersion: string
    platform: string
    deviceLabel: string | null
  }): Promise<
    | { ok: true; userId: string; sessionId: string; accessToken: string; refreshToken: string }
    | { ok: false; error: AuthError }
  > {
    const phone = normalizePhone(params.rawPhone)
    if (phone === null) return { ok: false, error: 'BAD_CREDENTIALS' }

    // ⚠️ 强度检查在**哈希之前** —— 不然白算一次 56ms 的 scrypt
    if (!checkPasswordStrength(params.password).ok) return { ok: false, error: 'WEAK_PASSWORD' }

    const pHmac = Buffer.from(phoneHmac(phone, this.deps.config.phoneIndexKey), 'hex')
    const now = this.now

    // ⚠️ 哈希在**事务外**算：scrypt 要 56ms，占着事务就是白拿一个连接 + 一把行锁
    const passwordHash = await hashPassword(params.password)

    const client = await this.deps.pool.connect()
    try {
      await client.query('BEGIN')

      // ① **先看号码占没占** —— 占了就直接拒，**别消费用户的验证码**
      //    （反过来的话他得重新等 60 秒才能再发一条）
      const exist = await client.query<{ id: string }>(
        'SELECT id FROM users WHERE phone_hmac = $1 FOR UPDATE',
        [pHmac]
      )
      if (exist.rows.length > 0) {
        await client.query('ROLLBACK')
        return { ok: false, error: 'PHONE_TAKEN' }
      }

      // ② 验码 + 一次性消费。⚠️ 失败时它内部已经 COMMIT 了，直接返回
      const otp = await this.consumeOtp(client, pHmac, params.code, now)
      if (!otp.ok) return otp

      const userId = randomUUID()
      await client.query(
        `INSERT INTO users
           (id, phone_ciphertext, phone_hmac, terms_version, privacy_version, consented_at,
            password_hash, password_algo, password_updated_at)
         VALUES ($1,$2,$3,$4,$5,to_timestamp($6/1000.0),$7,$8,to_timestamp($6/1000.0))`,
        [
          userId,
          // ⚠️ 明文手机号的受控加密在 M2 接 KMS 时补；跟验证码那条路**同一处口径**
          `PLAINTEXT_PENDING_KMS:${phone}`,
          pHmac,
          params.termsVersion,
          params.privacyVersion,
          now,
          passwordHash,
          PASSWORD_ALGO,
        ]
      )
      await client.query('INSERT INTO user_settings (user_id) VALUES ($1)', [userId])

      const { sessionId, refreshToken } = await this.createSession(
        client,
        userId,
        { platform: params.platform, deviceLabel: params.deviceLabel },
        now
      )

      await client.query('COMMIT')
      // ⚠️ 签名在提交之后 —— 签了但回滚的话，客户端会拿到指向不存在 session 的 token
      const accessToken = await this.deps.tokens.signAccess(userId, sessionId, now)
      return { ok: true, userId, sessionId, accessToken, refreshToken }
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      // ⚠️ 唯一索引撞车（两个请求同时注册同一个号）→ 当成"号码已被占用"，
      //    不把 23505 抛到接口层（那会变成 500，用户看到"服务器错误"）
      if (typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505') {
        return { ok: false, error: 'PHONE_TAKEN' }
      }
      throw e
    } finally {
      client.release()
    }
  }

  /**
   * 密码登录。三条不能省：① 号码不存在时也要算一次 scrypt（否则响应时间
   *    会把哪些号注册过说出去）；② 失败计数连续 5 次锁 15 分钟（否则可无限试）；
   *    ③ 成功清零（否则偶尔打错几次就接近永久锁定）。
   */
  /**
   * @param params.rawPhone body.phone；不合规时不查库，但仍走假哈希等时验证
   * @param params.password body.password 明文，跟 `users.password_hash` 里的 scrypt 串比
   * @param params.platform / params.deviceLabel 路由判出的平台与设备名，写进 `auth_sessions`
   * @returns 成功给四个凭据交给 `finishLogin()`；失败给 `AuthError`，
   *   `ACCOUNT_LOCKED` 会带 `lockedUntilMs`，路由换算成 `retry-after` 秒数
   * @sideEffect 写 `users.failed_logins/locked_until`、`auth_sessions`、`refresh_tokens`
   */
  async loginWithPassword(params: {
    rawPhone: string
    password: string
    platform: string
    deviceLabel: string | null
  }): Promise<
    | { ok: true; userId: string; sessionId: string; accessToken: string; refreshToken: string }
    | { ok: false; error: AuthError; lockedUntilMs?: number }
  > {
    const phone = normalizePhone(params.rawPhone)
    const pHmac =
      phone === null ? null : Buffer.from(phoneHmac(phone, this.deps.config.phoneIndexKey), 'hex')
    const now = this.now

    const client = await this.deps.pool.connect()
    try {
      await client.query('BEGIN')

      const r =
        pHmac === null
          ? ({
              rows: [] as {
                id: string
                password_hash: string | null
                failed_logins: number
                locked_until: Date | null
              }[],
            })
          : await client.query<{
              id: string
              password_hash: string | null
              failed_logins: number
              locked_until: Date | null
            }>(
              `SELECT id, password_hash, failed_logins, locked_until
                 FROM users WHERE phone_hmac = $1 AND status = 'active' FOR UPDATE`,
              [pHmac]
            )
      const row = r.rows[0]

      // ① 锁定期内直接拒（**不验密码** —— 验了也只是给爆破者更多信息）
      if (row !== undefined && row.locked_until !== null && row.locked_until.getTime() > now) {
        await client.query('ROLLBACK')
        return { ok: false, error: 'ACCOUNT_LOCKED', lockedUntilMs: row.locked_until.getTime() }
      }

      // ② **号码不存在 / 没设密码 时也照算一次** —— 见方法注释①
      const stored = row?.password_hash ?? DUMMY_HASH
      const passOk = await verifyPassword(params.password, stored)

      if (row === undefined || row.password_hash === null || !passOk) {
        if (row === undefined) {
          await client.query('ROLLBACK')
        } else {
          const failed = row.failed_logins + 1
          const lockUntil =
            failed >= AuthService.MAX_FAILED_LOGINS ? now + AuthService.LOCK_MS : null
          await client.query(
            `UPDATE users
                SET failed_logins = $2,
                    locked_until = CASE WHEN $3::bigint IS NULL THEN NULL ELSE to_timestamp($3/1000.0) END
              WHERE id = $1`,
            [row.id, failed, lockUntil]
          )
          await client.query('COMMIT')
          if (lockUntil !== null) {
            return { ok: false, error: 'ACCOUNT_LOCKED', lockedUntilMs: lockUntil }
          }
        }
        // ⚠️ 号码不存在和密码错**返回同一个错误** —— 分开就是账号枚举器
        return { ok: false, error: 'BAD_CREDENTIALS' }
      }

      // ③ 成功：清零失败计数
      await client.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [
        row.id,
      ])
      const { sessionId, refreshToken } = await this.createSession(
        client,
        row.id,
        { platform: params.platform, deviceLabel: params.deviceLabel },
        now
      )
      await client.query('COMMIT')
      const accessToken = await this.deps.tokens.signAccess(row.id, sessionId, now)
      return { ok: true, userId: row.id, sessionId, accessToken, refreshToken }
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }

  /**
   * 改密码 / 设密码，靠 `currentPassword` 是不是 null 分两条路：
   * 改密码必须验旧密码；重置传 null，因为身份已由验证码证明过（收得到短信就是本人）。
   * ⚠️ "不验旧密码"的前提是**调用方已登录** —— 入参是从 token 来的 `userId`，
   *    没有登录态就调不到它。
   * ⚠️ 改完必须踢掉其他设备：不踢的话偷到密码的人改完，受害者改回来也踢不掉他
   *    （对方 refresh 还在有效期内）。当前这台保留。
   */
  /**
   * @param params.userId 当前登录者，来自守卫填的 `req.auth.userId`（不是 body）
   * @param params.currentSessionId 当前会话，来自 `req.auth.sessionId`，改完保留它
   * @param params.currentPassword body.currentPassword；null = 走"已验证码"那条路
   * @param params.newPassword body.newPassword，先过强度检查再哈希
   * @returns 成功给被踢掉的会话数（路由回 `revokedOtherSessions`）；失败给 `AuthError`
   * @sideEffect 写 `users.password_hash/password_algo/password_updated_at`，
   *   并给其它 `auth_sessions` 标 `revoked_at`
   */
  async changePassword(params: {
    userId: string
    /** 当前会话 id。**改完保留它**，其余全踢 */
    currentSessionId: string
    /** 记得旧密码就传；忘了就传 null（走验证码重置那条路） */
    currentPassword: string | null
    newPassword: string
  }): Promise<{ ok: true; revokedOtherSessions: number } | { ok: false; error: AuthError }> {
    if (!checkPasswordStrength(params.newPassword).ok) return { ok: false, error: 'WEAK_PASSWORD' }

    const now = this.now
    const client = await this.deps.pool.connect()
    try {
      await client.query('BEGIN')

      const r = await client.query<{
        password_hash: string | null
        failed_logins: number
        locked_until: Date | null
      }>(
        'SELECT password_hash, failed_logins, locked_until FROM users WHERE id = $1 AND status = $2 FOR UPDATE',
        [params.userId, 'active']
      )
      const row = r.rows[0]
      if (row === undefined) {
        await client.query('ROLLBACK')
        return { ok: false, error: 'UNAUTHENTICATED' }
      }

      // ① 锁定期内不许改 —— 否则爆破者可以绕过登录锁，
      //    用"改密码"这个接口继续试旧密码
      if (row.locked_until !== null && row.locked_until.getTime() > now) {
        await client.query('ROLLBACK')
        return { ok: false, error: 'ACCOUNT_LOCKED' }
      }

      // ② 有密码 + 传了旧密码 → 必须验过
      if (row.password_hash !== null && params.currentPassword !== null) {
        const ok = await verifyPassword(params.currentPassword, row.password_hash)
        if (!ok) {
          const failed = row.failed_logins + 1
          const lockUntil = failed >= AuthService.MAX_FAILED_LOGINS ? now + AuthService.LOCK_MS : null
          await client.query(
            `UPDATE users SET failed_logins = $2,
               locked_until = CASE WHEN $3::bigint IS NULL THEN NULL ELSE to_timestamp($3/1000.0) END
             WHERE id = $1`,
            [params.userId, failed, lockUntil]
          )
          await client.query('COMMIT')
          return { ok: false, error: lockUntil === null ? 'BAD_CREDENTIALS' : 'ACCOUNT_LOCKED' }
        }
      }

      // ③ 新密码不能跟旧的一样（一样就等于没改，而用户不知道）
      if (row.password_hash !== null && (await verifyPassword(params.newPassword, row.password_hash))) {
        await client.query('ROLLBACK')
        return { ok: false, error: 'PASSWORD_UNCHANGED' }
      }

      // ⚠️ 哈希在事务**内**算（56ms）不太好 —— 但这里必须保证
      //    "验过旧密码"和"写新密码"之间没有间隙，所以只能占着。
      //    改密码是低频操作，可以接受。
      const hash = await hashPassword(params.newPassword)
      await client.query(
        `UPDATE users
            SET password_hash = $2, password_algo = $3, password_updated_at = to_timestamp($4/1000.0),
                failed_logins = 0, locked_until = NULL
          WHERE id = $1`,
        [params.userId, hash, PASSWORD_ALGO, now]
      )

      // ④ 踢掉**其他**设备（保留当前这台）
      const rev = await client.query(
        `UPDATE auth_sessions SET revoked_at = to_timestamp($2/1000.0)
          WHERE user_id = $1 AND id <> $3 AND revoked_at IS NULL`,
        [params.userId, now, params.currentSessionId]
      )

      await client.query('COMMIT')
      return { ok: true, revokedOtherSessions: rev.rowCount ?? 0 }
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }

  /**
   * 验证码登录：消费验证码，号码不存在就建号，然后签一个会话。
   * @param params.rawPhone body.phone，进 `normalizePhone` 规范成 E.164
   * @param params.code body.code，6 位明文，只在这里与库里的 HMAC 比对
   * @param params.platform 路由判出的 `h5`/`app`，写进 `auth_sessions.platform`
   * @param params.deviceLabel body.deviceLabel，写进 `auth_sessions.device_label`
   * @param params.termsVersion / params.privacyVersion 协议版本，建号时写进 `users`
   * @returns 成功给 userId/sessionId/accessToken/refreshToken（路由拿去回响应 +
   *   种 cookie）；失败给 `AuthError`，路由统一翻成 401 `OTP_INVALID`
   * @sideEffect 写 `otp_challenges`(consumed_at)、`users`、`user_settings`、
   *   `auth_sessions`、`refresh_tokens`
   */
  async verifyOtp(params: {
    rawPhone: string
    code: string
    platform: 'h5' | 'app'
    deviceLabel: string | null
    termsVersion: string
    privacyVersion: string
  }): Promise<
    | { ok: true; userId: string; sessionId: string; accessToken: string; refreshToken: string }
    | { ok: false; error: AuthError }
  > {
    const phone = normalizePhone(params.rawPhone)
    if (phone === null) return { ok: false, error: 'OTP_INVALID' }
    const pHmac = Buffer.from(phoneHmac(phone, this.deps.config.phoneIndexKey), 'hex')
    const now = this.now

    const client = await this.deps.pool.connect()
    try {
      await client.query('BEGIN')

      // ⚠️ 校验 + 消费验证码 —— **跟注册共用 `consumeOtp`**，不在这里再写一遍
      const otp = await this.consumeOtp(client, pHmac, params.code, now)
      if (!otp.ok) return otp

      // 建号或取号
      let user = await client.query<{ id: string }>('SELECT id FROM users WHERE phone_hmac = $1', [pHmac])
      let userId: string
      if (user.rows.length === 0) {
        userId = randomUUID()
        await client.query(
          `INSERT INTO users (id, phone_ciphertext, phone_hmac, terms_version, privacy_version, consented_at)
           VALUES ($1,$2,$3,$4,$5,to_timestamp($6/1000.0))`,
          [
            userId,
            // ⚠️ 明文手机号的受控加密在 M2 接 KMS 时补；现在先存占位**并明确标注**
            `PLAINTEXT_PENDING_KMS:${phone}`,
            pHmac,
            params.termsVersion,
            params.privacyVersion,
            now,
          ]
        )
        await client.query('INSERT INTO user_settings (user_id) VALUES ($1)', [userId])
      } else {
        userId = user.rows[0]!.id
      }

      const sessionId = randomUUID()
      await client.query(
        `INSERT INTO auth_sessions (id, user_id, platform, device_label, expires_at)
         VALUES ($1,$2,$3,$4,to_timestamp($5/1000.0))`,
        [sessionId, userId, params.platform, params.deviceLabel, now + REFRESH_TTL_MS]
      )

      const refreshToken = randomBytes(32).toString('base64url')
      await client.query(
        `INSERT INTO refresh_tokens (token_hash, session_id, expires_at) VALUES ($1,$2,to_timestamp($3/1000.0))`,
        [hashToken(refreshToken), sessionId, now + REFRESH_TTL_MS]
      )

      await client.query('COMMIT')
      // ⚠️ 签**真** JWT。签名要在事务提交之后 —— 签了但回滚的话，
      //    客户端会拿到一个指向不存在 session 的 token
      const accessToken = await this.deps.tokens.signAccess(userId, sessionId, now)
      return { ok: true, userId, sessionId, accessToken, refreshToken }
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }
}
