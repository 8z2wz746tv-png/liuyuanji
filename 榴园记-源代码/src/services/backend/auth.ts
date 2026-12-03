/**
 * 登录：发码 → 验码 → 换 token。
 *
 * ⚠️ **开发环境怎么拿到验证码**：后端有个 `GET /api/v1/dev/otp-inbox?phone=`，
 *    但**三重限制**（生产不注册 / 要显式开关 / 只认本机）。
 *    前端这里**不假设它一定在** —— 取不到就让用户自己输。
 *
 * ⚠️ **access token 只在内存**（`client.setAccessToken`），
 *    refresh 走 HttpOnly cookie。所以：
 *    · **刷新页面要重新换一次**（用 cookie 里的 refresh）
 *    · 换失败就是"要重新登录"，**不是"数据丢了"** —— 界面话术要分清
 */
import { getAccessToken, newIdempotencyKey, request, setAccessToken, setRefreshToken } from './client'
import { API_PREFIX } from './config'
import { apiBase } from './endpoint'

export interface VerifyOk {
  accessToken: string
  /** **只有 App 有**：H5 的 refresh 走 HttpOnly cookie */
  refreshToken?: string
  userId: string
  sessionId: string
  /** ⚠️ 登录时后端**顺手开好的园子**。新用户第一次登录就有，不用再点"新建果园" */
  farmId: string | null
  /** ⚠️ 这次是不是**新建**的园子。界面据此决定要不要显示引导 */
  farmCreated: boolean
  /** ⚠️ 开园失败的原因。**登录是成功的**，这只是园子没开好 */
  farmError: string | null
}

/** 发送验证码。返回的 `reallySent` 如实说"真发了没" */
/**
 * @param phone 手机号（页面已校验格式）；来自登录页输入框
 * @returns 成功 { ok:true, reallySent, expiresInSeconds }，reallySent 如实说真发了没；
 *   失败 { ok:false, message, hint, retryAfterSeconds }，限流时 retryAfterSeconds 非 null
 */
export async function sendOtp(
  phone: string
): Promise<{ ok: true; reallySent: boolean; expiresInSeconds: number } | { ok: false; message: string; hint: string; retryAfterSeconds: number | null }> {
  const r = await request<{ sent: boolean; reallySent: boolean; expiresInSeconds: number }>('/auth/otp', {
    method: 'POST',
    body: { phone },
    anonymous: true,
  })
  if (!r.ok) {
    // ⚠️ 限流要单独说 —— "点太快了"和"手机号不对"是两件事，
    //    界面一个该显示倒计时、一个该标红输入框
    const retry = extractRetryAfter(r.hint)
    return { ok: false, message: r.message, hint: r.hint, retryAfterSeconds: retry }
  }
  return { ok: true, reallySent: r.data.reallySent, expiresInSeconds: r.data.expiresInSeconds }
}

/** 从后端的 hint 里抠出"等几秒"。抠不出来给 null，**不编一个数** */
function extractRetryAfter(hint: string): number | null {
  const m = /等\s*(\d+)\s*秒/.exec(hint)
  return m ? Number(m[1]) : null
}

/** 验证码换 token。成功后 access 落在内存里 */
/**
 * @param input 手机号、验证码、协议版本号两项（登录页带过来）、可选设备名
 * @returns 成功带 userId / sessionId / farmId / farmCreated / farmError；失败 { message, hint }
 * @sideEffect 写内存里的 access token，App 端另存 refresh token
 */
export async function verifyOtp(input: {
  phone: string
  code: string
  termsVersion: string
  privacyVersion: string
  deviceLabel?: string
}): Promise<
  | { ok: true; userId: string; sessionId: string; farmId: string | null; farmCreated: boolean; farmError: string | null }
  | { ok: false; message: string; hint: string }
> {
  const r = await request<VerifyOk>('/auth/verify', {
    method: 'POST',
    anonymous: true,
    body: {
      phone: input.phone,
      code: input.code,
      termsVersion: input.termsVersion,
      privacyVersion: input.privacyVersion,
      ...(input.deviceLabel !== undefined ? { deviceLabel: input.deviceLabel } : {}),
    },
  })
  if (!r.ok) return { ok: false, message: r.message, hint: r.hint }
  setAccessToken(r.data.accessToken)
  // App 必须自己存：它没有 cookie，不存就只能等 15 分钟后被踢下线
  if (r.data.refreshToken) setRefreshToken(r.data.refreshToken)
  return {
    ok: true,
    userId: r.data.userId,
    sessionId: r.data.sessionId,
    farmId: r.data.farmId ?? null,
    farmCreated: r.data.farmCreated === true,
    farmError: r.data.farmError ?? null,
  }
}

/**
 * 用 refresh cookie 换一个新的 access。
 *
 * ⚠️ **刷新页面后调它** —— access 在内存里，刷新就没了。
 *    ⚠️ **必须带 `Idempotency-Key`**（后端要求）：
 *    没有它的话，后端分不清"响应丢了在重试"和"token 被偷了"，
 *    而分不清的后果是**把整个 session 撤销**（AC04）。
 */
/**
 * 注册（手机号 + 密码）。
 *
 * ⚠️ **注册即登录** —— 后端建号的同时把 session 签发了，
 *    所以这里不需要"注册完再去登录一次"。
 *    （用户最初的流程里写着"注册完成后就登录界面再登录一次"，
 *      那一步会撞"每号码 60 秒只能发 1 条"的限额，实测验证过。）
 *
 * @param input 手机号、短信验证码、密码、协议版本号两项、可选设备名
 * @returns 成功带 userId 与园子信息；失败带后端 code（ACCOUNT_LOCKED 之类要单独处理）
 * @sideEffect 写内存 access token，App 端另存 refresh token
 */
export async function registerWithPassword(input: {
  phone: string
  /**
   * ⚠️ **短信验证码**。
   *    它证明"这个手机号是他的" —— 去掉的话任何人都能拿别人的号注册，
   *    而号的主人再想注册会看到"已被注册"，且**永远拿不回来**。
   */
  code: string
  password: string
  termsVersion: string
  privacyVersion: string
  deviceLabel?: string
}): Promise<
  | { ok: true; userId: string; farmId: string | null; farmCreated: boolean; farmError: string | null }
  | { ok: false; code: string; message: string; hint: string }
> {
  const r = await request<{
    accessToken: string
    /** **只有 App 有**：H5 的 refresh 走 HttpOnly cookie，响应体里不回 */
    refreshToken?: string
    userId: string
    farmId: string | null
    farmCreated: boolean
    farmError: string | null
  }>('/auth/register', { method: 'POST', body: { ...input } })
  if (!r.ok) return { ok: false, code: r.code, message: r.message, hint: r.hint }
  setAccessToken(r.data.accessToken)
  // App 必须自己存：它没有 cookie，不存就只能等 15 分钟后被踢下线
  if (r.data.refreshToken) setRefreshToken(r.data.refreshToken)
  return {
    ok: true,
    userId: r.data.userId,
    farmId: r.data.farmId,
    farmCreated: r.data.farmCreated,
    farmError: r.data.farmError,
  }
}

/**
 * 密码登录。
 *
 * ⚠️ **`ACCOUNT_LOCKED`（429）要单独处理** —— 它不是"密码错"，
 *    是"现在不许试"。界面该显示"等 N 分钟"而不是"密码不对"，
 *    否则用户会以为密码记错了，继续试（每试一次锁得更久）。
 *
 * @param input 手机号、密码、可选设备名；来自密码登录页
 * @returns 成功带 userId 与园子信息；失败额外带 retryAfterSeconds（账号锁定时有值）
 * @sideEffect 写内存 access token，App 端另存 refresh token
 */
export async function loginWithPassword(input: {
  phone: string
  password: string
  deviceLabel?: string
}): Promise<
  | { ok: true; userId: string; farmId: string | null; farmCreated: boolean; farmError: string | null }
  | { ok: false; code: string; message: string; hint: string; retryAfterSeconds: number | null }
> {
  const r = await request<{
    accessToken: string
    /** **只有 App 有**：H5 的 refresh 走 HttpOnly cookie，响应体里不回 */
    refreshToken?: string
    userId: string
    farmId: string | null
    farmCreated: boolean
    farmError: string | null
  }>('/auth/login', { method: 'POST', body: { ...input } })
  if (!r.ok) {
    // ⚠️ `details` 的类型是 `unknown`（错误详情的形状每种错误都不一样），
    //    所以这里要**收窄**再看 —— 直接 `.retryAfterSeconds` 会报
    //    `Property does not exist on type '{}'`
    const det = r.details as { retryAfterSeconds?: unknown } | undefined
    const retry = typeof det?.retryAfterSeconds === 'number' ? det.retryAfterSeconds : null
    return { ok: false, code: r.code, message: r.message, hint: r.hint, retryAfterSeconds: retry }
  }
  setAccessToken(r.data.accessToken)
  // App 必须自己存：它没有 cookie，不存就只能等 15 分钟后被踢下线
  if (r.data.refreshToken) setRefreshToken(r.data.refreshToken)
  return {
    ok: true,
    userId: r.data.userId,
    farmId: r.data.farmId,
    farmCreated: r.data.farmCreated,
    farmError: r.data.farmError,
  }
}

/**
 * @returns { ok:true } 成功；{ ok:false, message } 失败 —— 失败就是"要重新登录"
 * @sideEffect 写内存 access token；App 端 refresh 走请求体，H5 走 HttpOnly cookie
 */
export async function refreshSession(): Promise<{ ok: true } | { ok: false; message: string }> {
  const r = await request<{ accessToken: string; replayed: boolean }>('/auth/refresh', {
    method: 'POST',
    anonymous: true,
    idempotencyKey: newIdempotencyKey(),
  })
  if (!r.ok) return { ok: false, message: r.message }
  setAccessToken(r.data.accessToken)
  return { ok: true }
}

/**
 * @param sessionId 当前会话 id；null 时发空体，后端按 cookie/token 自己找
 * @sideEffect 通知后端撤销 session，并清掉内存 access 与本机 refresh token
 */
export async function logout(sessionId: string | null): Promise<void> {
  await request('/auth/logout', {
    method: 'POST',
    body: sessionId !== null ? { sessionId } : {},
  })
  setAccessToken(null)
  setRefreshToken(null)
}

/** 当前有没有 access（**不等于"登录有效"** —— 那只在后端知道） */
/**
 * @returns 内存里有没有 access token。**不等于"登录有效"** —— 那只在后端知道
 */
export function hasSession(): boolean {
  return getAccessToken() !== null
}

/**
 * **开发专用**：从后端的开发出口取验证码。
 *
 * ⚠️ 生产环境这个接口**根本不存在**（后端不注册），所以这里返回 null，
 *    界面要能退化成"请自己看短信"。
 * ⚠️ 前端**不判断环境** —— 判了就是"构建时决定行为"，
 *    而同一个产物可能既跑在开发机上也跑在真机上。
 *    做法是**问后端**：拿不到就当它没有。
 */
/**
 * @param phone 手机号，来自登录页当前输入
 * @returns 后端开发出口给的验证码；拿不到返回 null（界面退化成"自己看短信"）
 */
export async function devPeekOtp(phone: string): Promise<string | null> {
  if (apiBase() === '') return null
  try {
    const res = await new Promise<UniApp.RequestSuccessCallbackResult>((resolve, reject) => {
      uni.request({
        url: `${apiBase()}${API_PREFIX}/dev/otp-inbox?phone=${encodeURIComponent(phone)}`,
        method: 'GET',
        timeout: 5000,
        success: resolve,
        fail: reject,
      })
    })
    if (res.statusCode !== 200) return null
    const body = res.data as { ok?: boolean; data?: { code?: string } } | undefined
    return body?.ok === true ? (body.data?.code ?? null) : null
  } catch {
    // ⚠️ 拿不到就是拿不到，**不编一个码**（编了会让人以为登录成功了）
    return null
  }
}
