/**
 * API 错误码与响应信封。**唯一出处**（规格 03 §1：OpenAPI 的 Error.code 是唯一枚举，
 * 不在控制器再造一套错误字典）。
 *
 * ⚠️ **HTTP 状态码和业务码不是一回事**：同一个 409 下有
 *    `VERSION_CONFLICT` / `IDEMPOTENCY_CONFLICT` / `DUPLICATE_LABEL` /
 *    `DEPENDENCY_MISSING` / `HAS_DEPENDENTS` 五种语义完全不同的情况。
 *    客户端要按**业务码**分支，不能只看状态码。
 */

/** 每个业务码对应的 HTTP 状态。改这里就是改契约，要同步 openapi.json */
export const ERROR_STATUS = {
  /* 400 */
  VALIDATION_FAILED: 400,
  INVALID_CURSOR: 400,
  INVALID_STATE: 400,
  /* 401 */
  UNAUTHENTICATED: 401,
  TOKEN_EXPIRED: 401,
  OTP_INVALID: 401,
  /* ⚠️ 密码登录相关。
     · BAD_CREDENTIALS 用 401 而不是 404 —— 404 会暗示"这个号不存在"，
       等于把账号枚举器写在状态码上
     · ACCOUNT_LOCKED 用 429 而不是 401 —— 它不是"凭据不对"，
       是"现在不许试"，客户端该看 Retry-After 而不是清 token */
  BAD_CREDENTIALS: 401,
  PHONE_TAKEN: 409,
  ACCOUNT_LOCKED: 429,
  WEAK_PASSWORD: 400,
  /** 新密码跟旧密码一样 —— 不是错，但没意义，得说清 */
  PASSWORD_UNCHANGED: 400,
  /* 403 */
  FORBIDDEN: 403,
  /* 404 —— 含"别人的资源"，跨账号一律 404，不泄漏存在性（规格 §5） */
  NOT_FOUND: 404,
  /* 409 */
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  DUPLICATE_LABEL: 409,
  DEPENDENCY_MISSING: 409,
  HAS_DEPENDENTS: 409,
  MEDIA_NOT_READY: 409,
  MEDIA_REJECTED: 409,
  /* 410 */
  SYNC_RESET_REQUIRED: 410,
  RECORD_PURGED: 410,
  ARTIFACT_EXPIRED: 410,
  /* 413 / 415 */
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  /* 422 */
  BUSINESS_RULE_VIOLATION: 422,
  QUOTA_EXCEEDED: 422,
  /* 423 */
  ACCOUNT_DELETION_PENDING: 423,
  /* 429 */
  RATE_LIMITED: 429,
  /* 500 / 503 */
  INTERNAL: 500,
  SERVICE_UNAVAILABLE: 503,
  PROVIDER_UNAVAILABLE: 503,
} as const

export type ApiErrorCode = keyof typeof ERROR_STATUS
/** 全部业务码的数组形式。给 schema 的 enum、"码表是否漏了话术"的守门测试用 */
export const API_ERROR_CODES = Object.keys(ERROR_STATUS) as ApiErrorCode[]

/**
 * 中文话术。**跟 `src/domain/api.ts` 的 ERROR_COPY 是两套，不是重复** ——
 * 那边是**旧前端**的 3 个码（BAD_REQUEST/RATE_LIMITED/INTERNAL），
 * 这边是**新后端**的完整词表。M3 替换演示路径时前端切到这边，那边随之删掉。
 */
export const ERROR_COPY: Record<ApiErrorCode, { message: string; hint: string }> = {
  VALIDATION_FAILED: { message: '填的内容有问题', hint: '看看标红的那几项' },
  INVALID_CURSOR: { message: '同步位置不对', hint: '会重新做一次全量同步' },
  INVALID_STATE: { message: '当前状态下不能做这个操作', hint: '刷新看看最新状态' },
  UNAUTHENTICATED: { message: '还没登录', hint: '重新登录一次' },
  TOKEN_EXPIRED: { message: '登录过期了', hint: '会自动续期；不行就重新登录' },
  OTP_INVALID: { message: '验证码不对或已过期', hint: '重新获取一个' },
  /**
   * ⚠️ **话术必须是这一句，不分"号码不存在"和"密码不对"**。
   *    分开写就泄露了"这个手机号注册过没有" —— 分开的收益是
   *    "用户知道自己是不是记错号了"，代价是**任何人**都能枚举账号。
   *    农户的手机号是不是这个 App 的用户，本身就是隐私。
   */
  BAD_CREDENTIALS: { message: '手机号或密码不对', hint: '检查一下，或者用验证码登录' },
  PHONE_TAKEN: { message: '这个手机号已经注册过了', hint: '直接登录，或者用验证码登录' },
  ACCOUNT_LOCKED: { message: '密码错误次数太多了', hint: '等一会儿再试，或者用验证码登录' },
  WEAK_PASSWORD: { message: '密码太简单了', hint: '至少 8 位，字母和数字都要有' },
  PASSWORD_UNCHANGED: { message: '新密码跟旧密码一样', hint: '换一个没在这台设备上用过的' },
  FORBIDDEN: { message: '没有权限做这个', hint: '换个账号或联系管理员' },
  NOT_FOUND: { message: '找不到这个内容', hint: '可能已被删除' },
  VERSION_CONFLICT: {
    message: '这条记录已在其他设备修改',
    hint: '查看最新内容，选择保留哪一份后重新保存',
  },
  IDEMPOTENCY_CONFLICT: { message: '这次提交用的操作号跟之前的内容不一样', hint: '重开一次表单再提交' },
  DUPLICATE_LABEL: { message: '名字重复了', hint: '换一个名字' },
  DEPENDENCY_MISSING: { message: '还缺前置的记录', hint: '先把它依赖的记录补上' },
  HAS_DEPENDENTS: { message: '这条下面还挂着别的记录', hint: '先处理掉从属记录' },
  MEDIA_NOT_READY: { message: '照片还在处理', hint: '稍等一下再试' },
  MEDIA_REJECTED: { message: '这张照片不符合要求', hint: '换一张，或者看看提示的原因' },
  SYNC_RESET_REQUIRED: { message: '需要重新同步', hint: '本机草稿会保住，不会丢' },
  RECORD_PURGED: { message: '这条记录已经彻底清理了', hint: '无法恢复' },
  ARTIFACT_EXPIRED: { message: '这个文件已经过期', hint: '重新生成一次' },
  PAYLOAD_TOO_LARGE: { message: '内容太大了', hint: '减少数量或换小一点的文件' },
  UNSUPPORTED_MEDIA_TYPE: { message: '不支持这种文件格式', hint: '换成 JPG 或 PNG' },
  BUSINESS_RULE_VIOLATION: { message: '跟业务规则对不上', hint: '看看提示里说的哪一条' },
  QUOTA_EXCEEDED: { message: '超出配额了', hint: '清理一些旧照片再试' },
  ACCOUNT_DELETION_PENDING: { message: '账号正在注销中', hint: '注销冷静期内可以取消' },
  RATE_LIMITED: { message: '操作太频繁了', hint: '等一会儿再试' },
  INTERNAL: { message: '服务端出错了', hint: '这是程序故障，不是你的问题。稍后重试' },
  SERVICE_UNAVAILABLE: { message: '服务暂时不可用', hint: '稍后重试' },
  PROVIDER_UNAVAILABLE: { message: '短信服务暂时不可用', hint: '过一会儿再获取验证码' },
}

/** 字段级校验错误。`details.fieldErrors` 的形状（规格 03 §1） */
export interface FieldError {
  /** 字段路径，例如 `materials[0].quantity` */
  path: string
  message: string
}

/** 成功信封。后端 `sendOk` / 各路由手写 reply.send 都拼成这个形状 */
export interface ApiOk<T> {
  ok: true
  data: T
  requestId: string
}

/**
 * 失败信封。**HTTP 状态码由 `ERROR_STATUS[code]` 决定**，4xx/5xx 与 HTTP200+ok:false 不混用：
 * 业务失败一律带真实状态码，客户端按 `code` 分支、按 `hint` 给下一步提示。
 */
export interface ApiErr {
  ok: false
  code: ApiErrorCode
  message: string
  hint: string
  details?: Record<string, unknown>
  requestId: string
}

/** 响应联合类型。前端 service 层解开它：先判 `ok`，false 就抛带 code 的错 */
export type ApiResponse<T> = ApiOk<T> | ApiErr
