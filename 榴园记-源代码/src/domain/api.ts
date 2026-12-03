/**
 * 前后端共用的响应信封。**唯一起源**，`server/` 和 App 都从这里取。
 *
 * 规矩（docs/AGENTS.md 第六节）：失败必须是失败——`ok=false` + 错误码 + 中文说明「缺什么 / 下一步」。
 * 裸抛异常算 bug。
 */

export type ApiErrorCode =
  /** 参数不对：缺了、越界、格式错 */
  | 'BAD_REQUEST'
  /** 请求太密 */
  | 'RATE_LIMITED'
  /** 后端自己挂了 */
  | 'INTERNAL'
  /**
   * **存档读不出来**：文件坏了、版本对不上、没权限。
   *
   * ⚠️ 2026-10-14 新增（后端 `/v1/farm`）。**必须跟 `INTERNAL` 分开** ——
   *    前端对这两种的处理完全不同：
   *    `INTERNAL` 是"服务端临时故障，重试一下"；
   *    `STORE_UNREADABLE` 是"农户的账坏了，**绝不能用种子数据顶上**"，
   *    要停下来让人知道，而不是悄悄给一份空台账。
   */
  | 'STORE_UNREADABLE'
  /**
   * **客户端送来的数据形状不对**：字段缺了、类型错了、数组不是数组。
   *
   * ⚠️ 跟 `BAD_REQUEST` 分开：`BAD_REQUEST` 是参数（坐标/分页），
   *    这个是**整份存档的形状**，校验在落盘前做（否则坏数据会覆盖好存档）。
   */
  | 'BAD_SHAPE'

export interface ApiOk<T> {
  ok: true
  data: T
}

export interface ApiErr {
  ok: false
  code: ApiErrorCode
  /** 缺什么 */
  message: string
  /** 下一步怎么办 */
  hint: string
}

export type ApiResponse<T> = ApiOk<T> | ApiErr

/** 错误码 → 中文话术。**只此一份** */
export const ERROR_COPY: Record<ApiErrorCode, { message: string; hint: string }> = {
  BAD_REQUEST: { message: '请求参数不对', hint: '检查坐标是不是数字、有没有超出范围' },
  RATE_LIMITED: { message: '请求太频繁了', hint: '等一会儿再试' },
  INTERNAL: { message: '服务端出错了', hint: '这是程序故障，不是你的问题。稍后重试' },
  STORE_UNREADABLE: {
    message: '存档读不出来',
    hint: '存档可能损坏或版本对不上。文件保留未动，需要人工处理 —— 不会用空数据顶替',
  },
  BAD_SHAPE: { message: '数据形状不对', hint: '检查必填字段和数组类型，改好再传' },
}

/**
 * 包一个成功响应。
 *
 * @param data 要回给调用方的负载；形状由各 route 自己定
 * @returns `{ ok: true, data }`，前端 services 层按 `ok` 分流
 */
export function ok<T>(data: T): ApiOk<T> {
  return { ok: true, data }
}

/**
 * 包一个失败响应。message/hint 不传就从 ERROR_COPY 取标准话术。
 *
 * @param code 错误码，必须是 ApiErrorCode 里登记过的，前端按它分流处理
 * @param message 覆盖默认的「缺什么」；调用方有更具体原因时传
 * @param hint 覆盖默认的「下一步」；同上
 * @returns `{ ok: false, code, message, hint }`；HTTP 状态一般仍是 200，靠 ok 表达失败
 */
export function err(code: ApiErrorCode, message?: string, hint?: string): ApiErr {
  const c = ERROR_COPY[code]
  return { ok: false, code, message: message ?? c.message, hint: hint ?? c.hint }
}

/**
 * ⚠️ **「上游挂了」不是 API 错误**，是一次成功的、诚实的「没拿到」。
 *
 * 所以取天气失败时返回的是 `ok(true)` + `{ weather: null, reason: 'upstream_error' }`，
 * 不是 `ok(false)`。客户端据此显示「天气未知」，而不是弹一个报错。
 * 别把这两种情况混成一个 —— 混了之后前端就只能一律报错，而"没网"本来就不该是错误。
 */
/**
 * @returns 一个**成功**响应，里面 `weather` 为 null、`reason` 固定 `upstream_error`。
 *   天气取不到时前端据此显示「天气未知」，而不是弹一个报错。
 *   当前仓库内暂无调用点
 */
export function upstreamUnavailable(): ApiOk<{ weather: null; reason: 'upstream_error' }> {
  return ok({ weather: null, reason: 'upstream_error' as const })
}
