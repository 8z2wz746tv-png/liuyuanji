/**
 * 验证码的**纯逻辑**：生成、摘要、限额判定。
 *
 * ⚠️ 这里**不碰数据库** —— 所以能单测。落库与行锁事务在 service 层。
 *    规格 01 §4 的规则逐条落在这里，且每条都有对应测试。
 *
 * ⚠️ 三条不许破的：
 *  ① 验证码**只存 HMAC 摘要**，明文只在生成那一刻存在于内存
 *  ② 用 `crypto.randomInt`（CSPRNG），**不用 `Math.random`**
 *  ③ 错误次数上限是**每个 challenge** 的，消耗是**一次性**的
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'

/** 验证码位数。规格 01 §4：6 位 */
export const OTP_DIGITS = 6
/** 有效期。规格 01 §4：5 分钟 */
export const OTP_TTL_SECONDS = 300
/** 每个 challenge 最多错几次 */
export const OTP_MAX_ATTEMPTS = 5

/** 每号码的发送限额。规格 01 §4 */
export const OTP_LIMITS_PER_PHONE = {
  perMinute: { windowSeconds: 60, max: 1 },
  perHour: { windowSeconds: 3600, max: 5 },
  perDay: { windowSeconds: 86400, max: 10 },
} as const

/** 每 IP 的发送限额 */
export const OTP_LIMITS_PER_IP = { windowSeconds: 3600, max: 20 } as const

/**
 * 生成 6 位验证码。
 *
 * ⚠️ 用 `randomInt` 不用 `Math.random`：后者是可预测的 PRNG，
 *    验证码是可预测的等于没有验证码（规格 01 §4 要求"加密随机"）。
 * ⚠️ 补零到 6 位 —— `randomInt(0, 1e6)` 会返回 42 这种，短信里得是 `000042`。
 */
/**
 * @returns 6 位数字串（含前导零），交给 AuthService 发短信，库里只留它的 HMAC
 */
export function generateOtp(): string {
  return String(randomInt(0, 10 ** OTP_DIGITS)).padStart(OTP_DIGITS, '0')
}

/**
 * 手机号 → HMAC。**数据库里只存这个，不存明文**（规格 02 otp_challenges.phone_hmac）。
 *
 * ⚠️ 用 HMAC 不用裸 SHA256：手机号空间只有 ~10^11，裸哈希可枚举。
 */
/**
 * @param phone `normalizePhone` 规范后的 E.164，来自各登录路由的 body.phone
 * @param key `config.phoneIndexKey`，进程密钥
 * @returns 十六进制 HMAC；调用方包成 Buffer 写 `users.phone_hmac`/`otp_challenges.phone_hmac`
 */
export function phoneHmac(phone: string, key: string): string {
  return createHmac('sha256', key).update(phone, 'utf8').digest('hex')
}

/** 验证码 → HMAC。规格 02：`otp_hmac` */
/**
 * @param code 明文验证码（生成时或用户提交时）
 * @param pepper `config.otpHmacKey`
 * @returns 十六进制 HMAC；落 `otp_challenges.otp_hmac`，验证时与它常量时间比对
 */
export function otpHmac(code: string, pepper: string): string {
  return createHmac('sha256', pepper).update(code, 'utf8').digest('hex')
}

/**
 * 常量时间比对。
 *
 * ⚠️ **不能用 `===`** —— 字符串比较会在第一个不同的字节就返回，
 *    攻击者能靠响应时间逐位试出摘要（时序攻击）。
 */
/**
 * @param a 用户提交的码算出来的摘要（十六进制）
 * @param b 库里存的那条摘要（十六进制）
 * @returns 相等给 true；长度不同直接 false，否则走 `timingSafeEqual`
 */
export function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex')
  const bb = Buffer.from(b, 'hex')
  // 长度不同直接 false。长度本身不是秘密（HMAC-SHA256 固定 32 字节）
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

export interface OtpRow {
  /** 已错误尝试次数 */
  attempts: number
  /** 已消费时间戳（毫秒）。非 null = 用过了 */
  consumedAt: number | null
  /** 过期时间戳 */
  expiresAt: number
}

export type VerifyReason =
  | 'ok'
  | 'EXPIRED'
  | 'ALREADY_CONSUMED'
  | 'TOO_MANY_ATTEMPTS'
  | 'WRONG_CODE'

export type VerifyResult =
  | { ok: true; reason: 'ok'; /** 消费成功后应写回数据库 */ consumedAt: number }
  | { ok: false; reason: Exclude<VerifyReason, 'ok'>; /** 失败时要不要 +1 尝试次数 */ bumpAttempts: boolean }

/**
 * 判定一次 verify。
 *
 * ⚠️ **顺序有讲究**，每条都对应一个攻击场景：
 *    ① 先看**过期**：过期码不该泄露"这个码对不对"
 *    ② 再看**已消费**：成功过就不许再用（一次性）
 *    ③ 再看**错误次数**：超了直接拒，不给继续试的机会
 *    ④ 最后才**比对**码，且用常量时间
 *
 * ⚠️ 返回 `bumpAttempts` 而不是直接改数 —— 这个函数是纯的，写库由调用方在事务里做。
 *    已经消费/过期的 challenge 不再累加次数（没意义，还会让审计数字失真）。
 */
/**
 * @param params.row 库里那条 challenge 的状态，AuthService 在 `FOR UPDATE` 锁住后读出
 * @param params.submitted 用户填的 6 位明文码，来自 body.code
 * @param params.storedHmac `otp_challenges.otp_hmac` 转成的十六进制串
 * @param params.pepper `config.otpHmacKey`
 * @param params.now 当前毫秒时间，由注入的 Clock 给
 * @returns 成功给 `consumedAt`（调用方写回库）；失败给 `reason` + `bumpAttempts`，
 *   调用方按前者映射 `AuthError`、按后者决定要不要 `attempts+1`
 */
export function verifyOtp(params: {
  row: OtpRow
  /** 用户提交的明文码 */
  submitted: string
  /** 库里存的 HMAC */
  storedHmac: string
  pepper: string
  now: number
}): VerifyResult {
  const { row, submitted, storedHmac, pepper, now } = params

  if (now > row.expiresAt) return { ok: false, reason: 'EXPIRED', bumpAttempts: false }
  if (row.consumedAt !== null) return { ok: false, reason: 'ALREADY_CONSUMED', bumpAttempts: false }
  if (row.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, reason: 'TOO_MANY_ATTEMPTS', bumpAttempts: false }

  const got = otpHmac(submitted, pepper)
  if (!safeEqualHex(got, storedHmac)) return { ok: false, reason: 'WRONG_CODE', bumpAttempts: true }

  return { ok: true, reason: 'ok', consumedAt: now }
}

/** 限额桶。调用方从数据库按窗口查出已发条数再传进来 */
export interface SendQuotaInput {
  /** 该号码最近 1 分钟已发条数 */
  phoneLastMinute: number
  /** 最近 1 小时 */
  phoneLastHour: number
  /** 最近 24 小时 */
  phoneLastDay: number
  /** 该 IP 最近 1 小时 */
  ipLastHour: number
}

export type QuotaResult =
  | { allowed: true }
  | { allowed: false; scope: 'phone' | 'ip'; /** 还要等多少秒 */ retryAfterSeconds: number }

/**
 * 发送前的限额判定。
 *
 * ⚠️ **号码和 IP 两类都要查**（规格 01 §4）。
 *    只查号码 → 换个号码刷；只查 IP → 换 IP 刷。
 * ⚠️ 超限返回 `retryAfterSeconds` —— 429 必须带 `Retry-After`（规格 03 §1）。
 */
/**
 * @param q 四个窗口的已发条数，AuthService 用一条聚合 SQL 从 `otp_challenges` 查出
 * @returns 放行给 `{allowed:true}`；超限给 `scope` 与 `retryAfterSeconds`，
 *   AuthService 据此回 `PHONE_QUOTA`/`IP_QUOTA`，路由再转成 429 + `Retry-After`
 */
export function checkSendQuota(q: SendQuotaInput): QuotaResult {
  if (q.phoneLastMinute >= OTP_LIMITS_PER_PHONE.perMinute.max) {
    return { allowed: false, scope: 'phone', retryAfterSeconds: 60 }
  }
  if (q.phoneLastHour >= OTP_LIMITS_PER_PHONE.perHour.max) {
    return { allowed: false, scope: 'phone', retryAfterSeconds: 3600 }
  }
  if (q.phoneLastDay >= OTP_LIMITS_PER_PHONE.perDay.max) {
    return { allowed: false, scope: 'phone', retryAfterSeconds: 86400 }
  }
  if (q.ipLastHour >= OTP_LIMITS_PER_IP.max) {
    return { allowed: false, scope: 'ip', retryAfterSeconds: 3600 }
  }
  return { allowed: true }
}
