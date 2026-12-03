/**
 * 管理员会话。**跟农户的 token 完全分开，靠 `iss` / `aud` 区分** ——
 * 这是安全属性不是命名习惯：农户的 token 拿到管理接口上**必须验不过**。
 *
 * ⚠️ `iss`/`aud` 是在农户那两个值后面加 `:admin` **派生**的，不新增环境变量：
 *    加两个新必填变量就多两处能配错的地方（漏配 = 拒绝启动），
 *    而派生**天然不可能相等**，比"记得配得不一样"可靠。
 * ⚠️ 反过来**绝不能复用同一对**：那样农户 token 能过管理接口的 `jwtVerify`，
 *    只剩"查库确认是不是管理员"一道 —— 那条路径一旦漏写就是提权。
 *    ⚠️ 这条隔离由 `test/unit/admin-token.test.ts` 单独验（注入验证过会变红）。
 */

import { randomUUID } from 'node:crypto'

import { SignJWT, jwtVerify, importPKCS8, importSPKI } from 'jose'

import type { AppConfig } from '../../config.ts'

/**
 * 管理员 token 有效期。**跟农户的 `ACCESS_TTL_SECONDS` 分开**：
 * 管理员在电脑前连续操作（录内容、发布），频繁掉线最伤。
 *
 * ⚠️ 默认 2 小时；现场演示/长时间测试用 `ADMIN_TTL_MINUTES` 放宽
 *    （`infra/gen-env.mjs` 给的是 30 天）。
 */
export const ADMIN_ACCESS_TTL_SECONDS = Number(process.env.ADMIN_TTL_MINUTES ?? 120) * 60

/** 管理员 token 里我们真正用到的两项 */
export interface AdminClaims {
  /** 管理员 id（`admin_users.id`） */
  sub: string
  jti: string
}

/**
 * 管理员 token 的签发与校验。app.ts 里**只建一个实例**，四个 admin 路由
 * 注册函数共用它 —— 各建一份的话改了一处 iss/aud 就会"登录能过、某接口 401"。
 *
 * @sideEffect 首次用时把 PEM 解成密钥对象并缓存（`this.cached`）
 */
export class AdminTokenService {
  private cached: { priv: unknown; pub: unknown } | null = null

  /**
   * ⚠️ 写成**显式字段赋值**而不是参数属性（`constructor(private readonly config)`）——
   *    tsconfig 开了 `erasableSyntaxOnly`（Node 原生 strip-types 的要求），
   *    而参数属性**会被编译成赋值语句**，不允许。
   *    ⚠️ 这类语法剥不掉，所以镜像里 `node src/main.ts` 直跑会在**启动时**报错，
   *       而不是构建时 —— 编译器在这里挡住比运行时好。
   */
  private readonly config: AppConfig

  constructor(config: AppConfig) {
    this.config = config
  }

  /**
   * ⚠️ 派生的 iss / aud。**加后缀**，跟农户的天然不相等。
   */
  private get issuer(): string {
    return `${this.config.jwt.issuer}:admin`
  }
  private get audience(): string {
    return `${this.config.jwt.audience}:admin`
  }

  private async keys(): Promise<{ priv: unknown; pub: unknown }> {
    if (this.cached !== null) return this.cached
    // ⚠️ 跟农户共用同一对密钥：**不是**为了省事，而是因为
    //    "谁能签"和"签给谁"是两件事 —— 分开密钥要多一套轮换流程，
    //    而区分靠 iss/aud 已经够了（见文件头那段）。
    const priv = await importPKCS8(this.config.jwt.privateKey, 'EdDSA')
    const pub = await importSPKI(this.config.jwt.publicKey, 'EdDSA')
    this.cached = { priv, pub }
    return this.cached
  }

  /**
   * @param sub 管理员 id（`admin_users.id`），来自 `AdminService.login` 的返回
   * @param nowMs 当前毫秒时间，登录路由传 `Date.now()`；过期时间 = 它 + TTL
   * @returns 签好的 JWT，放进登录响应的 `data.token`，后台前端存起来当 Bearer
   */
  async sign(sub: string, nowMs: number): Promise<string> {
    const { priv } = await this.keys()
    const iat = Math.floor(nowMs / 1000)
    return new SignJWT({})
      .setProtectedHeader({ alg: 'EdDSA' })
      .setSubject(sub)
      .setJti(randomUUID())
      .setIssuer(this.issuer)
      .setAudience(this.audience)
      .setIssuedAt(iat)
      .setExpirationTime(iat + ADMIN_ACCESS_TTL_SECONDS)
      .sign(priv as Parameters<typeof SignJWT.prototype.sign>[0])
  }

  /**
   * ⚠️ `issuer` / `audience` 用的是**派生值** —— 所以农户的 token 在这里
   *    会因 `iss` 不匹配被拒。**这就是"两种 token 不能混用"的实现**。
   * ⚠️ `algorithms: ['EdDSA']` 必须显式给，不给的话 jose 接受头里声明的任何算法。
   */
  /**
   * @param token 请求头 `Authorization: Bearer` 后面的那串（由 `makeRequireAdmin` 取出来）
   * @returns 解出的 `{sub, jti}`；任何失败（过期/签名/iss/aud）都返回 `null`，
   *   调用方 `makeRequireAdmin` 拿 null 一律回 401 UNAUTHENTICATED
   */
  async verify(token: string): Promise<AdminClaims | null> {
    try {
      const { pub } = await this.keys()
      const r = await jwtVerify(token, pub as Parameters<typeof jwtVerify>[1], {
        algorithms: ['EdDSA'],
        issuer: this.issuer,
        audience: this.audience,
      })
      const sub = r.payload.sub
      const jti = r.payload.jti
      if (typeof sub !== 'string' || typeof jti !== 'string') return null
      return { sub, jti }
    } catch {
      // ⚠️ 验不过就是 null（过期/签名不对/iss 不匹配都走这里）——
      //    调用方拿 null 一律 401，**不区分原因**，免得把"为什么被拒"告诉攻击者。
      return null
    }
  }
}
