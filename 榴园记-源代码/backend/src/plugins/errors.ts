/**
 * 统一错误信封。
 *
 * ⚠️ 规格 03 §1：
 *   成功 `{ ok:true, data, requestId }`
 *   失败 `{ ok:false, code, message, hint, details?, requestId }`
 *   响应带 `X-Request-Id`。
 *
 * ⚠️ **500 不许泄漏 SQL、密钥、堆栈**（规格 03 §1 原文）。
 *    内部原因进日志（带 requestId 可追），对外只给一句人话。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { describeFieldErrors, ERROR_COPY, ERROR_STATUS, type ApiErrorCode, type FieldError } from '@shiliu/contracts'

/** 业务错误。**抛它，不要直接 reply.send** —— 让信封在一处生成 */
export class ApiError extends Error {
  readonly code: ApiErrorCode
  readonly details?: Record<string, unknown>
  readonly overrideMessage?: string
  readonly overrideHint?: string

  constructor(
    code: ApiErrorCode,
    opts: {
      message?: string
      hint?: string
      details?: Record<string, unknown>
      /** 内部原因。**只进日志，不出响应** */
      cause?: unknown
    } = {}
  ) {
    super(opts.message ?? ERROR_COPY[code].message, { cause: opts.cause })
    this.name = 'ApiError'
    this.code = code
    if (opts.details !== undefined) this.details = opts.details
    if (opts.message !== undefined) this.overrideMessage = opts.message
    if (opts.hint !== undefined) this.overrideHint = opts.hint
  }

  /**
   * 最终话术（覆盖的优先，否则用词表里的）。
   *
   * ⚠️ 加这两个 getter 是因为**测试和调用方读 `e.hint` 会拿到 undefined** ——
   *    字段实际叫 `overrideHint`，那是内部实现细节。
   *    实测踩到：断言"提示里该提到回收站"，结果 `e.hint` 是 undefined。
   */
  get message_(): string {
    return this.overrideMessage ?? ERROR_COPY[this.code].message
  }

  get hint(): string {
    return this.overrideHint ?? ERROR_COPY[this.code].hint
  }
}

/** 字段校验错误的快捷构造（details.fieldErrors 的形状是契约的一部分） */
/**
 * 造一个字段校验失败的 ApiError（HTTP 400 + `details.fieldErrors`）。
 * @param fieldErrors 逐字段的错误，通常来自 `describeFieldErrors`
 * @param message 可选覆盖话术；不传用词表里的"填的内容有问题"
 * @returns ApiError，调用方直接 `throw`
 */
export function validationFailed(fieldErrors: FieldError[], message?: string): ApiError {
  return new ApiError('VALIDATION_FAILED', {
    ...(message !== undefined ? { message } : {}),
    details: { fieldErrors },
  })
}

/**
 * 按成功信封回包：`{ ok:true, data, requestId }`。
 * @param reply Fastify 响应对象
 * @param data 业务数据；前端 service 层解 `res.data.data`
 * @sideEffect 发送响应（同一路由只能调一次）
 */
export function sendOk<T>(reply: FastifyReply, data: T): void {
  void reply.send({ ok: true, data, requestId: String(reply.request.id) })
}

/**
 * 注册 404 处理器、错误处理器、以及给成功响应补 `X-Request-Id` 的 onSend 钩子。
 * @param app Fastify 实例（app.ts 在注册业务路由**之前**调用，后面的路由才都继承统一信封）
 * @sideEffect 改 Fastify 实例；5xx 会把原始错误打进日志（不发给客户端）
 */
export async function registerErrorHandler(app: FastifyInstance): Promise<void> {
  app.setNotFoundHandler((req, reply) => {
    // ⚠️ 路由不存在也是**信封形状**，不能返回 Fastify 默认的 `{message,error,statusCode}`
    const code: ApiErrorCode = 'NOT_FOUND'
    void reply.code(ERROR_STATUS[code]).send({
      ok: false,
      code,
      message: '没有这个接口',
      hint: '检查路径和版本前缀（/api/v1）',
      requestId: String(req.id),
    })
  })

  app.setErrorHandler((error: unknown, req: FastifyRequest, reply: FastifyReply) => {
    const requestId = String(req.id)
    void reply.header('X-Request-Id', requestId)

    /* ① 业务错误：原样按词表回 */
    if (error instanceof ApiError) {
      const copy = ERROR_COPY[error.code]
      const body: Record<string, unknown> = {
        ok: false,
        code: error.code,
        message: error.overrideMessage ?? copy.message,
        hint: error.overrideHint ?? copy.hint,
        requestId,
      }
      if (error.details !== undefined) body.details = error.details
      // ⚠️ 4xx 是预期内的，不记 error 级别（否则告警被正常校验错误淹没）
      return reply.code(ERROR_STATUS[error.code]).send(body)
    }

    /* ② Fastify 自带的校验/解析错误 → 翻成业务码，不是 500 */
    const e = error as { code?: string; statusCode?: number; validation?: unknown; message?: string }
    if (e.code === 'FST_ERR_VALIDATION' || Array.isArray(e.validation)) {
      // ⚠️ Ajv 报的是英文 + JSON 指针（`/title`）。直接丢给界面等于没说清是哪一格，
      //    而且是英文。转换规则在 contracts 里（唯一出处，带单测）
      const fe: FieldError[] = describeFieldErrors(
        Array.isArray(e.validation) ? (e.validation as { instancePath?: string; keyword?: string }[]) : []
      )
      return reply.code(400).send({
        ok: false,
        code: 'VALIDATION_FAILED',
        message: ERROR_COPY.VALIDATION_FAILED.message,
        hint: ERROR_COPY.VALIDATION_FAILED.hint,
        details: { fieldErrors: fe },
        requestId,
      })
    }
    if (e.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send({
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        message: ERROR_COPY.PAYLOAD_TOO_LARGE.message,
        hint: ERROR_COPY.PAYLOAD_TOO_LARGE.hint,
        requestId,
      })
    }
    /**
     * ⚠️ **声明了 JSON 却不给 body**。
     *
     *    症状很误导：返回的是「填的内容有问题 / 看看标红的那几项」，
     *    但 `details.fieldErrors` 是空的 —— 因为**根本不是字段问题**，
     *    是请求体压根没解析出来。
     *
     *    ⚠️ 客户端很容易这么发：很多 HTTP 库在 `POST` 且设了
     *    `Content-Type: application/json` 之后，**如果没给 body 就真的一个字节都不发**。
     *    工程师按那句提示去查字段，会查很久。
     *
     *    所以这里单独给一句话，**说清是"没给请求体"而不是"字段填错了"**。
     */
    if (e.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
      return reply.code(400).send({
        ok: false,
        code: 'VALIDATION_FAILED',
        message: '请求体是空的',
        hint: '声明了 application/json 就要给 body；没有内容的话发 {} 或不带 Content-Type',
        requestId,
      })
    }
    if (e.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return reply.code(415).send({
        ok: false,
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: ERROR_COPY.UNSUPPORTED_MEDIA_TYPE.message,
        hint: ERROR_COPY.UNSUPPORTED_MEDIA_TYPE.hint,
        requestId,
      })
    }

    /* ③ 插件抛的带 statusCode 的错误（限流 429 等）。
       ⚠️ **实测踩到**：`@fastify/rate-limit` 超限时抛的是带 `statusCode:429` 的错，
          不做这一步会被下面兜成 **500** —— 前端看到"服务端出错了"，
          而其实是"你点太快了"，两者该显示的话术完全不同。 */
    const sc = typeof e.statusCode === 'number' ? e.statusCode : 0
    if (sc === 429) {
      return reply.code(429).send({
        ok: false,
        code: 'RATE_LIMITED',
        message: ERROR_COPY.RATE_LIMITED.message,
        hint: ERROR_COPY.RATE_LIMITED.hint,
        requestId,
      })
    }
    if (sc >= 400 && sc < 500) {
      // 其余 4xx：透传状态码，但**用我们的信封和词表**
      const byStatus: Partial<Record<number, ApiErrorCode>> = {
        400: 'VALIDATION_FAILED',
        401: 'UNAUTHENTICATED',
        403: 'FORBIDDEN',
        404: 'NOT_FOUND',
        409: 'VERSION_CONFLICT',
        413: 'PAYLOAD_TOO_LARGE',
        415: 'UNSUPPORTED_MEDIA_TYPE',
        422: 'BUSINESS_RULE_VIOLATION',
      }
      const mapped = byStatus[sc]
      if (mapped) {
        return reply.code(sc).send({
          ok: false,
          code: mapped,
          message: ERROR_COPY[mapped].message,
          hint: ERROR_COPY[mapped].hint,
          requestId,
        })
      }
    }

    /* ④ 其余都是 500。**内部原因只进日志** */
    req.log.error({ err: error, requestId }, '未处理的错误')
    return reply.code(500).send({
      ok: false,
      code: 'INTERNAL',
      message: ERROR_COPY.INTERNAL.message,
      hint: ERROR_COPY.INTERNAL.hint,
      requestId,
    })
  })

  // 成功的响应也带 X-Request-Id（规格 03 §1）
  app.addHook('onSend', async (_req, reply) => {
    void reply.header('X-Request-Id', String(reply.request.id))
  })
}
