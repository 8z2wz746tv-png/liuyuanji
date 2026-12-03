import { reactive } from 'vue'
/**
 * 台账后端的 HTTP 客户端。
 *
 * 四条约定，跟前端现有代码对齐：
 * ① 失败返回 `{ ok: false, code, message, hint }`，**不抛异常** ——
 *  调用方不需要 try/catch，漏一个 catch 就是一次白屏。
 * ② `ok=false` 时的话术后端已经给了，**原样透传不重编**（编了就跟后端漂了）。
 * ③ **没网**（offline）和**服务没起**（unreachable）要分清 ——
 *  混成一个的话界面只能说"出错了"，农户会一直点重试。
 * ④ access token 只在内存（不许写 localStorage），刷新靠 HttpOnly cookie。
 */
import { API_PREFIX, HAS_BACKEND } from './config'
import { apiBase } from './endpoint'

/**
 * 最近一次请求能不能连上后端。
 *
 * 放在请求层的原因：页面拿不到"现在连不上"这个事实 —— 数据是启动时进 store 的，
 * `loadState` 还停在 `ready`，于是停掉后端时页面显示「0 株树」，看着像"你没有树"。
 * ⚠️ 只有**网络层失败**才算连不上；HTTP 400/401 不算 —— 后端明明答了话。
 */
export const backendHealth = reactive({
  reachable: true,
  /** `null` = 没出过问题。`OFFLINE` / `UNREACHABLE` 来自 networkReason() */
  reason: null as string | null,
})

/** 后端错误码。**跟 `packages/contracts` 的后端词表对齐**，这里只列前端会分支处理的 */
export type BackendErrorCode =
  | 'NOT_CONFIGURED'
  | 'OFFLINE'
  | 'UNREACHABLE'
  | 'TIMEOUT'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION_FAILED'
  | 'CONFLICT'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'RATE_LIMITED'
  | 'SYNC_RESET_REQUIRED'
  | 'INTERNAL'

export interface ApiOk<T> {
  ok: true
  data: T
}
export interface ApiErr {
  ok: false
  code: BackendErrorCode | string
  message: string
  hint: string
  details?: unknown
  /** ⚠️ 跟后端对日志用的。报障时让用户念这个串能直接定位 */
  requestId?: string
}
export type ApiResult<T> = ApiOk<T> | ApiErr

/**
 * access token。**只在内存**。
 *
 * ⚠️ 不写 localStorage / sessionStorage：那等于把 token 交给任何一段
 *    XSS 脚本，而且浏览器插件也能读。规格 01 §4 明写"access 只在内存"。
 *    代价是刷新页面要重新换一次（用 refresh cookie），**那个代价是对的**。
 */
let accessToken: string | null = null

/**
 * 写内存里的 access token（登录成功、续期成功时调）。
 *
 * @param t 新 token；null = 登出，清掉
 * @sideEffect 只改模块内变量，不落任何存储
 */
export function setAccessToken(t: string | null): void {
  accessToken = t
}
/**
 * @returns 当前 access token，null = 没登录；services/backend/auth.ts 与请求层用它判断登录态
 */
export function getAccessToken(): string | null {
  return accessToken
}

/**
 * 客户端平台。**后端据此决定 refresh 走 cookie 还是请求体**：
 *   `h5`  → HttpOnly cookie（带 Origin 校验）
 *   `app` → 请求体里的 refreshToken（App 的 `file://` 页面带不了 cookie）
 *
 * ⚠️ 原来这里写死 `h5`，App 于是永远拿不到 refreshToken、每 15 分钟被踢下线。
 * ⚠️ 也**不能用条件编译**（`#ifdef H5`）：实测 App 包里两个分支都留了下来，
 *    运行时走进了 h5 分支，token 根本没存下来。改用运行时字段 `uniPlatform`。
 * ⚠️ 更不能靠 `typeof window`：App 的 WebView 里 window 也在。
 */
function clientPlatform(): 'h5' | 'app' {
  try {
    const info = uni.getSystemInfoSync() as { uniPlatform?: string }
    if (info.uniPlatform === 'h5') return 'h5'
    if (info.uniPlatform === 'app') return 'app'
  } catch {
    /* 取不到就按 App 处理：H5 有 cookie 兜底，判错也不至于把登录态弄坏 */
  }
  return 'app'
}

/** refresh token（仅 App）。**存 storage**：App 没有 cookie 可用，关掉再开要能续 */
const REFRESH_KEY = 'shiliu.refreshToken'
function getRefreshToken(): string | null {
  if (clientPlatform() !== 'app') return null
  try {
    const v = uni.getStorageSync(REFRESH_KEY) as string | undefined
    return v && v.length > 0 ? v : null
  } catch {
    return null
  }
}
/**
 * 存/清 App 端的 refresh token（H5 走 HttpOnly cookie，这里什么都不做）。
 *
 * @param t 新 token；null = 清掉（后端拒绝续期时调）
 * @sideEffect 写 uni storage 的 shiliu.refreshToken
 */
export function setRefreshToken(t: string | null): void {
  if (clientPlatform() !== 'app') return
  try {
    if (t === null) uni.removeStorageSync(REFRESH_KEY)
    else uni.setStorageSync(REFRESH_KEY, t)
  } catch {
    /* 存储不可用时只影响"下次开机要不要重新登录"，不影响本次会话 */
  }
}

/** 设备标识：一次安装生成一个。**不是安全身份**（规格 04 §1），重装就换新的 */
const DEVICE_KEY = 'shiliu.deviceId'
/**
 * @returns 设备标识（一次安装生成一个，存进 uni storage）；存储不可用时返回 no-storage。
 *   auth.ts 拿它做幂等辅助，**不是安全身份**
 * @sideEffect 首次调用会写 uni storage 的 shiliu.deviceId
 */
export function deviceId(): string {
  try {
    let v = uni.getStorageSync(DEVICE_KEY) as string | undefined
    if (!v) {
      v = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
      uni.setStorageSync(DEVICE_KEY, v)
    }
    return v
  } catch {
    // ⚠️ 存储不可用（隐私模式）时**不抛** —— 设备号只是用来做幂等的辅助信息，
    //    拿不到就给个临时值，不影响主流程
    return 'no-storage'
  }
}

/**
 * App 端静默续期：用 refresh token 换新的 access token。
 *
 * ⚠️ 并发去重：页面同时发 5 个请求都撞 401 时，只该换一次 ——
 *    换多次会触发后端的刷新重放检测（`REFRESH_REUSED`），直接把人踢下线。
 * ⚠️ 换不到就**清掉本地 refresh token**：留着只会在每次请求时白试一遍。
 */
let refreshing: Promise<boolean> | null = null
async function tryRefresh(): Promise<boolean> {
  if (refreshing) return refreshing
  const rt = getRefreshToken()
  if (rt === null) return false
  refreshing = (async () => {
    const res = await request<{ accessToken: string; refreshToken?: string }>('/auth/refresh', {
      method: 'POST',
      body: { refreshToken: rt },
      anonymous: true,
      idempotencyKey: newIdempotencyKey(),
      _retried: true,
    })
    if (!res.ok) {
      setRefreshToken(null)
      return false
    }
    setAccessToken(res.data.accessToken)
    if (res.data.refreshToken) setRefreshToken(res.data.refreshToken)
    return true
  })()
  try {
    return await refreshing
  } finally {
    refreshing = null
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** 查询串参数。`undefined`/`null` 的键会被丢掉 */
  query?: Record<string, string | number | undefined | null>
  /**
   * 请求体。
   * ⚠️ **类型里不含 `null`** —— `uni.request` 的 `data` 不接受 null
   *    （它要 `string | ArrayBuffer | AnyObject | undefined`）。
   *    传 null 会报 TS2769，而且**运行时也会发出一个 "null" 字面量**，
   *    后端解析出来是字符串 null，比不给 body 更难查。
   */
  body?: Record<string, unknown> | unknown[]
  /** ⚠️ 变更接口**必须**带。重试时**保持不变**（规格 04 §2） */
  idempotencyKey?: string
  /** 超时（毫秒）。默认 12 秒 —— 农户在信号差的地里，给宽一点 */
  timeoutMs?: number
  /** 不带 Authorization（登录、发码这些接口） */
  anonymous?: boolean
  /** 内部用：已经因 401 续期重试过一次，别无限循环 */
  _retried?: boolean
}

/** 生成一个幂等键。⚠️ 用 `crypto.randomUUID` 而不是时间戳 —— 同一毫秒点两次会撞 */
/**
 * @returns 新的幂等键（UUID 格式）。变更类请求必须带，重试时保持不变
 * @sideEffect 无
 */
export function newIdempotencyKey(): string {
  // uni-app 的 H5 跑在浏览器里，`crypto.randomUUID` 有；App 端可能没有，兜一手
  const c = globalThis.crypto as Crypto | undefined
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()

  /**
  * ⚠️ 兜底分支也必须产出 **UUID 格式**：后端 `refresh_replays.request_key` 是 UUID 列，
  * 原来这里返回 `idem-1a2b3c-xyz`，导致没有 `crypto.randomUUID` 的环境每次刷新都 500。
  * ⚠️ 用 `Math.random` 够了 —— 这是幂等键不是密钥，只需"同设备两次不同"。
   */
  const hex = (n: number): string =>
    Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`
}

/** 判"没网"还是"服务没起"。**别混成一个原因** */
function networkReason(): 'OFFLINE' | 'UNREACHABLE' {
  try {
    // uni.getNetworkType 是同步回调风格的，这里拿不到就按"服务没起"算
    void uni.getNetworkType
  } catch {
    /* 底下按 unreachable 处理 */
  }
  // ⚠️ 目前恒返回 UNREACHABLE：网络状态只能异步回调拿到，这里不猜"没联网"
  return 'UNREACHABLE'
}

function buildUrl(path: string, query?: RequestOptions['query']): string {
  const qs: string[] = []
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue
      qs.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    }
  }
  const base = `${apiBase()}${API_PREFIX}${path}`
  return qs.length > 0 ? `${base}?${qs.join('&')}` : base
}

/** 最后一次请求失败的信息（给"连接诊断"看：地址、错误码、时间） */
interface FailureInfo {
  at: number
  url: string
  code: string
  message: string
  hint: string
}
let lastFailureInfo: FailureInfo | null = null
/** 底层原始错误（`uni.request` 的 `errMsg`），诊断时一起显示 */
let lastRawError: string | null = null

/**
 * @returns 最后一次失败的 { at, url, code, message, hint }，没失败过是 null；
 *   「连接诊断」界面拿它显示
 */
export function lastFailure(): FailureInfo | null {
  return lastFailureInfo
}

/**
 * @returns 最后一次网络层失败的原始 errMsg，诊断时跟 lastFailure 一起显示
 */
export function lastRawFailure(): string | null {
  return lastRawError
}

function recordFailure(url: string, code: string, message: string, hint: string): void {
  lastFailureInfo = { at: Date.now(), url, code, message, hint }
}

/**
 * 发一个后端请求。
 *
 * ⚠️ 这一层**必须保持朴素**：`uni.request` + 对象 body + `withCredentials: true`，
 *    两端同一套。曾经为了"局域网容错"在这里加过探测阻塞、`fetch` 分支、
 *    按平台删 `withCredentials`、把 body 改成字符串 —— 结果是**App 登录必挂**
 *    （后端 200，客户端报"连不上服务器"），而改之前这些功能全是好的。
 *    容错放到 `endpoint.ts`（启动时探一次地址），不要侵入请求本身。
 *
 * @param path 接口路径，**不含** /api/v1 前缀（本函数自己拼 apiBase + API_PREFIX）
 * @param opts 方法、查询串、body、幂等键、超时、是否匿名
 * @returns 成功 { ok:true, data }；失败 { ok:false, code, message, hint }，**不抛异常**
 */
export async function request<T>(path: string, opts: RequestOptions = {}): Promise<ApiResult<T>> {
  // ⚠️ **没配后端就直接说"没配"**，不去连一个不存在的地址 ——
  //    否则界面显示的是"网络异常"，而其实是构建时忘了配
  if (!HAS_BACKEND) {
    return {
      ok: false,
      code: 'NOT_CONFIGURED',
      message: '还没接后端',
      hint: '这个版本用的是本机数据。要连后端请在 .env 里配 VITE_API_BASE',
    }
  }

  const method = opts.method ?? 'GET'
  /**
   * ⚠️ POST/PUT/PATCH 一律带 body（至少 `{}`）：`uni.request` 对 POST 默认就带
   *    `Content-Type: application/json`，于是"有 JSON 头但没 body"的请求会被
   *    Fastify 的解析器拒成 400「请求体是空的」。
   *    这种请求只有 `/auth/refresh`，所以它表现成"刷新页面后登录态恢复不了"，
   *    完全看不出跟刷新有关系。
   */
  const sendsBody = opts.body !== undefined || method === 'POST' || method === 'PUT'

  const headers: Record<string, string> = { 'X-Client-Platform': clientPlatform() }
  if (sendsBody) headers['Content-Type'] = 'application/json'
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey
  if (!opts.anonymous && accessToken) headers['Authorization'] = `Bearer ${accessToken}`

  let res: UniApp.RequestSuccessCallbackResult
  try {
    res = await new Promise<UniApp.RequestSuccessCallbackResult>((resolve, reject) => {
      // ⚠️ `withCredentials` 不在 `uni.request` 的类型里（uni-app 的 d.ts 漏了），
      //    但它两端都支持 —— 断言一下，别为了类型干净把 cookie 丢了。
      //    refresh token 是 HttpOnly cookie，种在 `:18090` 页面在 `:4399`，**跨域**；
      //    不显式带凭据的话刷新时后端收到"没有刷新凭证"→ 401。
      const reqOpts = {
        url: buildUrl(path, opts.query),
        method: method as 'GET',
        header: headers,
        // ⚠️ 声明了 `Content-Type: application/json` 就必须给 body，否则 400
        ...(sendsBody ? { data: opts.body ?? {} } : {}),
        timeout: opts.timeoutMs ?? 12_000,
        withCredentials: true,
        success: resolve,
        fail: reject,
      } as UniApp.RequestOptions & { withCredentials: boolean }
      uni.request(reqOpts)
    })
  } catch (e) {
    const reason = networkReason()
    // ⚠️ 只有走到这里才是"连不上"（上面的 4xx/5xx 是后端答了话）
    backendHealth.reachable = false
    backendHealth.reason = reason
    // 记下底层原因（诊断用）：`uni.request` 的 fail 里通常有 errMsg
    const raw = (e as { errMsg?: string } | null)?.errMsg
    lastRawError = typeof raw === 'string' ? raw : String(e)
    recordFailure(`${apiBase()}${API_PREFIX}${path}`, reason, '连不上服务器', '看"连接诊断"')
    return {
      ok: false,
      code: reason,
      message: reason === 'OFFLINE' ? '手机没联网' : '连不上服务器',
      // ⚠️ 现场"连不上"十次有九次是网段变了，把**实际用的地址**打出来
      hint:
        reason === 'OFFLINE'
          ? '等有信号了会自动同步'
          : `地址是 ${apiBase()}，确认手机和电脑在同一个 Wi-Fi`,
    }
  }

  /**
   * ⚠️ **响应体可能是字符串**：部分运行时下 `uni.request` 不按 `content-type` 解 JSON，
   *    直接把明文给回来。原来直接当对象取 `.ok`，会被判成"服务端返回了看不懂的内容"。
   */
  const rawBody: unknown = res.data
  let parsed: unknown = rawBody
  if (typeof rawBody === 'string' && rawBody !== '') {
    const text = String(rawBody)
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  type Envelope = {
    ok?: boolean
    data?: T
    code?: string
    message?: string
    hint?: string
    details?: unknown
    requestId?: string
  }
  const body: Envelope = (parsed ?? {}) as Envelope

  if (res.statusCode === 200 || res.statusCode === 201) {
    if (body.ok !== true) {
      // ⚠️ 200 但信封不是 ok —— **不能当成功**
      recordFailure(`${apiBase()}${API_PREFIX}${path}`, 'INTERNAL', '服务端返回了看不懂的内容', '')
      return {
        ok: false,
        code: 'INTERNAL',
        message: '服务端返回了看不懂的内容',
        hint: '这是程序问题，我们已经记下了',
        ...(body.requestId !== undefined ? { requestId: body.requestId } : {}),
      }
    }
    backendHealth.reachable = true
    backendHealth.reason = null
    return { ok: true, data: body.data as T }
  }

  /**
   * 401 = access token 过期（15 分钟）。App 端**静默续期一次再重试**，
   * 不让农户看到"请重新登录" —— 那不是他能处理的事。
   */
  if (res.statusCode === 401 && opts.anonymous !== true && opts._retried !== true) {
    if (await tryRefresh()) {
      return request<T>(path, { ...opts, _retried: true })
    }
  }

  // ⚠️ 失败：**原样透传后端的话术**，不重编
  recordFailure(
    `${apiBase()}${API_PREFIX}${path}`,
    body.code ?? mapStatus(res.statusCode),
    body.message ?? '出错了',
    body.hint ?? ''
  )
  return {
    ok: false,
    code: body.code ?? mapStatus(res.statusCode),
    message: body.message ?? '出错了',
    hint: body.hint ?? '稍后再试；一直这样请告诉我们',
    ...(body.details !== undefined ? { details: body.details } : {}),
    ...(body.requestId !== undefined ? { requestId: body.requestId } : {}),
  }
}


/**
 * HTTP 状态码 → 错误码。**兜底用**。
 *
 * ⚠️ 后端的信封里**一定有 `code`**，正常走不到这里。
 *    走到这里说明响应不是我们的信封（网关、代理、别的服务）——
 *    那就只能按状态码猜，而且**要如实说这是猜的**。
 */
function mapStatus(status: number): string {
  if (status === 401) return 'UNAUTHENTICATED'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 409) return 'CONFLICT'
  if (status === 410) return 'SYNC_RESET_REQUIRED'
  if (status === 413) return 'VALIDATION_FAILED'
  if (status === 415) return 'VALIDATION_FAILED'
  if (status === 429) return 'RATE_LIMITED'
  if (status >= 500) return 'INTERNAL'
  return 'VALIDATION_FAILED'
}
