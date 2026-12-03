/**
 * 开发专用的验证码出口。DevSmsProvider 把码放在进程内存里（那是设计），
 * 但前端联调登录得有个地方能看到码，否则就不是"真的走了一遍登录"。
 *
 * ⚠️ 三重限制缺一不可：① 生产**直接不注册**这个路由（不是注册了再拒）；
 * ② `DEV_OTP_INBOX=1` 显式打开，不给默认值（默认开的话配置被带到预发就是真后门）；
 * ③ 只回最近一条、只回本机来源（即使前两条配错，外网也取不到）。
 * 启动时会打一行警告。它**不返回 token**，只返回验证码 —— 登录链路还是真的走一遍。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { ApiError } from '../../plugins/errors.ts'
import type { DevSmsProvider } from './sms.ts'
import { isPrivateLanAddress } from '../../shared/lan.ts'

export interface DevInboxDeps {
  sms: DevSmsProvider
  /** 只有 development 才注册。**由调用方判断**，这里再兜一次 */
  nodeEnv: string
  /**
   * 现场演示模式（`DEMO_LAN=1`）。**开了才放行局域网来源**读验证码 ——
   * 现场手机连局域网、短信不真发，验证码只能从这里读。
   */
  demoLan: boolean
}

/**
 * 注册开发站的验证码出口（生产不调它，`buildApp` 里由 `config.devOtpInbox` 把关）。
 * @param app Fastify 实例
 * @param deps.sms 必须是 DevSmsProvider —— 码只存在它的内存 inbox 里
 * @param deps.nodeEnv `config.nodeEnv`，不是 development 就直接返回、不注册路由
 * @param deps.demoLan `config.demoLan`，开了才放行局域网来源读码
 * @returns 无返回值
 * @sideEffect 往 app 上注册一个只读 GET 路由
 */
export async function registerDevInboxRoutes(app: FastifyInstance, deps: DevInboxDeps): Promise<void> {
  const { sms, nodeEnv } = deps

  // ⚠️ 兜底：非 development **直接返回**，连路由都不注册。
  //    调用方已经判过一次，这里再判一次 —— 这类开关值得重复一次
  if (nodeEnv !== 'development') return

  /**
   * GET /api/v1/dev/otp-inbox?phone=… —— 只读地看一眼最近一条验证码。
   * 调用方：`src/services/backend/auth.ts` 的 `devPeekOtp()`，登录/注册页在开发站
   *   发完码后自动填进去；页面 `init/login`、`init/register` 用它，生产页不调。
   * 参数：查询串 `phone` 必填，6 位以上原文；服务端补 `+86` 再查 inbox。
   * 去向：`sms.peek()` 读 DevSmsProvider 的内存数组，**不碰数据库**。
   * 成功：`{ok:true,data:{phone,code}}`；失败：非本机来源 → 404 `NOT_FOUND`，
   *   缺 phone → 400 `VALIDATION_FAILED`，没发过码 → 404 `NOT_FOUND`。
   * ⚠️ 它**不返回 token**，登录链路还是得真走一遍。
   */
  app.get<{ Querystring: { phone?: string } }>(
    '/api/v1/dev/otp-inbox',
    async (req: FastifyRequest<{ Querystring: { phone?: string } }>, reply: FastifyReply) => {
      /**
       * ⚠️ 默认只认本机来源。但现场演示（`DEMO_LAN=1`）必须放行局域网：
       *    短信走开发通道不真发，手机的码只能从这个收件箱读，而手机请求的来源是
       *    局域网 IP → 原来一律 404，现象是手机上验证码永远填不上。
       * ⚠️ 网段判断复用 `shared/lan.ts`，跟 CORS 同一处 —— 不要再写一份差不多的。
       */
      const ip = req.ip
      const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
      if (!isLocal && !(deps.demoLan && isPrivateLanAddress(ip))) {
        throw new ApiError('NOT_FOUND', { message: '找不到这个接口' })
      }
      const phone = req.query.phone
      if (typeof phone !== 'string' || phone === '') {
        throw new ApiError('VALIDATION_FAILED', {
          message: '要带手机号',
          hint: 'GET /api/v1/dev/otp-inbox?phone=13900001111',
        })
      }
      // ⚠️ 手机号归一化跟 AuthService 一致（补 +86）。
      //    不补的话查不到 —— 而报错会是"没收到码"，很难查
      const normalized = phone.startsWith('+') ? phone : `+86${phone}`
      const code = sms.peek(normalized) ?? sms.peek(phone)
      if (code === null) {
        throw new ApiError('NOT_FOUND', {
          message: '这个号码还没有验证码',
          hint: '先调 POST /api/v1/auth/otp 发一次',
        })
      }
      return reply.send({
        ok: true,
        data: { phone: normalized, code },
        requestId: String(req.id),
      })
    }
  )
}
