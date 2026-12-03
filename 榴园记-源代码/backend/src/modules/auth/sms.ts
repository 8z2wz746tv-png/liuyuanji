/**
 * 短信 provider 抽象。存在的原因是"**不许发假短信**"：
 * 没有抽象的话，开发用假发送、生产忘了换，农户永远收不到验证码而系统显示"已发送"。
 *
 * dev provider 的规矩：只在 development/test 可用（config.ts 挡生产）；
 * **必须明说自己没真发**（`reallySent: false`）；测试读验证码走注入的 inbox，
 * 不开公网"查验证码"后门。
 */

export interface SendOtpInput {
  /** E.164，例如 +8613800138000 */
  phone: string
  /** 6 位数字。**只在 provider 内部活着，不进日志** */
  code: string
  /** 有效期秒数，短信文案里要说 */
  ttlSeconds: number
}

export interface SendOtpResult {
  /**
   * ⚠️ **`false` ≠ 失败**。它是"这次没有真的发出去"。
   *    dev provider 永远返回 false；真 provider 成功才返回 true。
   *    调用方**必须**把它存进 `otp_challenges` 的发送状态，
   *    不能一律当成功。
   */
  reallySent: boolean
  /** 上游给的消息 ID。dev 是 null */
  providerMessageId: string | null
}

export type SendOtpOutcome =
  | { ok: true; result: SendOtpResult }
  | { ok: false; code: 'PROVIDER_UNAVAILABLE'; detail: string }

export interface SmsProvider {
  readonly name: string
  sendOtp(input: SendOtpInput): Promise<SendOtpOutcome>
}

/**
 * 开发/测试用的 provider。
 *
 * ⚠️ 它**把验证码存进一个内存 inbox**，让测试能读 ——
 *    这是"依赖注入的测试 SMS inbox"（规格 01 §4 允许的），
 *    **不是** HTTP 上的查询接口。生产不会有它。
 */
export class DevSmsProvider implements SmsProvider {
  readonly name = 'dev'
  /** 测试读这里。⚠️ 有上限，别让它无限涨 */
  private readonly inbox: { phone: string; code: string; at: number }[] = []
  private static readonly INBOX_MAX = 200

  /**
   * @param input 号码 + 明文码 + 有效期，来自 `AuthService.sendOtp`
   * @returns 永远是 `reallySent:false`（真的没发），调用方据此写 `not_sent_dev`
   * @sideEffect 把码推进内存 inbox（上限 200 条，超了丢最老的）
   */
  async sendOtp(input: SendOtpInput): Promise<SendOtpOutcome> {
    this.inbox.push({ phone: input.phone, code: input.code, at: Date.now() })
    if (this.inbox.length > DevSmsProvider.INBOX_MAX) this.inbox.shift()
    // ⚠️ **真的没发**，如实说
    return { ok: true, result: { reallySent: false, providerMessageId: null } }
  }

  /** 测试专用：取某个号码最近一条验证码 */
  /**
   * @param phone 已规范成 E.164 的号码
   * @returns 最近一次发给它的明文码；没有就是 null（开发站 dev-inbox 路由用它）
   */
  peek(phone: string): string | null {
    for (let i = this.inbox.length - 1; i >= 0; i--) {
      const e = this.inbox[i]
      if (e && e.phone === phone) return e.code
    }
    return null
  }

  /** 测试专用：清空 */
  /**
   * @returns 无返回值
   * @sideEffect 清空内存 inbox，避免上一个用例的码串到下一个
   */
  reset(): void {
    this.inbox.length = 0
  }
}

/**
 * 真 provider 的**骨架** —— 还没接任何一家。
 *
 * ⚠️ **故意不存在"假装成功"的实现**：没有凭证时
 *    `createSmsProvider` 直接抛错，而不是返回一个静默成功的对象。
 *    规格 §还需要人提供：SMS 账号/签名模板要人来给，AI 不能伪造。
 */
export class UnconfiguredSmsProvider implements SmsProvider {
  readonly name: string
  constructor(name: string) {
    this.name = name
  }
  /**
   * @param _input 用不到 —— 这个实现只负责如实报告"还没接"
   * @returns 永远 `ok:false` + `PROVIDER_UNAVAILABLE`，AuthService 会照实记失败状态
   */
  async sendOtp(_input: SendOtpInput): Promise<SendOtpOutcome> {
    // ⚠️ 返回 PROVIDER_UNAVAILABLE（503），**不返回 ok:true**
    return {
      ok: false,
      code: 'PROVIDER_UNAVAILABLE',
      detail: `${this.name} provider 还没接（缺账号/签名模板）。开发请用 SMS_PROVIDER=dev`,
    }
  }
}

/**
 * 按配置挑短信实现。**选了真 provider 却没凭证就抛**，不返回静默成功对象。
 * @param name `config.sms.provider`（环境变量 SMS_PROVIDER）的值，由 buildApp 传
 * @param credentials `config.sms.credentials`，没配就是 null
 * @returns SmsProvider 实例，交给 AuthService 发验证码用；dev 走内存 inbox
 * @sideEffect 无请求副作用；凭证缺失时抛错，让 buildApp 起不来
 */
export function createSmsProvider(name: string, credentials: string | null): SmsProvider {
  if (name === 'dev') return new DevSmsProvider()
  if (credentials === null || credentials.trim() === '') {
    // ⚠️ 选了真 provider 却没凭证：**抛**，不返回一个会静默失败的对象
    throw new Error(`${name} provider 缺凭证，拒绝创建`)
  }
  return new UnconfiguredSmsProvider(name)
}
