/**
 * Access JWT（EdDSA）+ refresh 轮换。三条硬要求：
 * ① **固定 EdDSA 算法**，不从 token 头读 `alg` 决定怎么验（`alg: none` / 算法混淆）。
 * ② access 15 分钟，但**吊销要立刻生效**：光靠自然过期不够，
 *    每个请求都要查 session 是否被吊销。
 * ③ refresh 每次成功都轮换，旧 token 立刻作废；
 *    **旧 token 又被用**说明被偷了 → **撤销整个 session**，不是只拒这一次。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'

import { SignJWT, jwtVerify, importPKCS8, importSPKI } from 'jose'

/**
 * ⚠️ jose v6 不再导出 `KeyLike`（v5 有）。用 `CryptoKey` ——
 *    Node 24 的 `importPKCS8/importSPKI` 返回的就是 Web Crypto 的 `CryptoKey`。
 *    写死错类型会在运行时才炸，这里按实际返回类型标。
 */
type SignKey = Awaited<ReturnType<typeof importPKCS8>>

import type { AppConfig } from '../../config.ts'
import { signCursor } from '../sync/cursor.ts'

/**
 * access token 有效期（秒）。**唯一出处** —— 签发处与业务处都从这里取。
 *
 * ⚠️ 默认 15 分钟是安全口径；现场演示/长时间测试反复弹"重新登录"时，
 *    用环境变量放宽：`ACCESS_TTL_MINUTES=720`（12 小时）。
 * ⚠️ 之前 `service.ts` 里另有一份 `ACCESS_TTL_MS = 15 * 60_000`，**没人读** ——
 *    改那边不生效，正是"改了半天没变化"的原因。
 */
export const ACCESS_TTL_SECONDS = Number(process.env.ACCESS_TTL_MINUTES ?? 15) * 60
export const REFRESH_TTL_SECONDS = 30 * 24 * 3600

/**
 * @param token refresh token 原文（只在响应里出现一次，库里不存）
 * @returns 十六进制 sha256；调用方写 `refresh_tokens.token_hash` 前再包成 Buffer
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export interface AccessClaims {
  /** 用户 */
  sub: string
  /** session。⚠️ 每请求要拿它查吊销 */
  sid: string
  /** token 自身 id，便于按条吊销 */
  jti: string
}

/**
 * 签发/校验 access JWT，外加 refresh 原文生成与重放回执加解密。
 * `buildApp()` 建一个实例，AuthService、RefreshService、auth-guard 三处共用同一把密钥。
 */
export class TokenService {
  private readonly config: AppConfig
  private priv: SignKey | null = null
  private pub: SignKey | null = null

  constructor(config: AppConfig) {
    this.config = config
  }

  /**
   * ⚠️ 必须在**启动时**校验密钥格式，不能等第一个请求。
   *    惰性导入的话，配了个不是 PKCS#8 的串服务照常起来，
   *    直到有人调用才 500，而报错信息只会让人以为"服务端出错了"。
   */
  /**
   * @returns 无返回值；密钥不可用时抛错，让进程启动失败
   * @sideEffect 首次调用把私钥/公钥导入并缓存在实例字段上
   */
  async checkKeys(): Promise<void> {
    try {
      await this.keys()
    } catch (e) {
      throw new Error(
        `JWT 密钥不可用，拒绝启动：${e instanceof Error ? e.message : String(e)}。` +
          `要 Ed25519 的 PKCS#8 私钥和 SPKI 公钥（openssl genpkey -algorithm ed25519）`
      )
    }
  }

  /** 惰性导入密钥。**支持 Ed25519 PKCS8/SPKI**（规格 01 §4 要求 EdDSA） */
  private async keys(): Promise<{ priv: SignKey; pub: SignKey }> {
    if (this.priv && this.pub) return { priv: this.priv, pub: this.pub }
    this.priv = await importPKCS8(this.config.jwt.privateKey, 'EdDSA')
    this.pub = await importSPKI(this.config.jwt.publicKey, 'EdDSA')
    return { priv: this.priv, pub: this.pub }
  }

  /**
   * @param sub 用户 id，落进载荷 `sub`，守卫读它填 `req.auth.userId`
   * @param sid 会话 id，落进载荷 `sid`，守卫每个请求拿它查会话是否被吊销
   * @param nowMs 当前毫秒时间，由注入的 Clock 给，不在这里取 `Date.now`
   * @returns EdDSA 紧凑 JWT；调用方放进响应 `data.accessToken`，前端在
   *   `Authorization: Bearer` 头里带回
   */
  async signAccess(sub: string, sid: string, nowMs: number): Promise<string> {
    const { priv } = await this.keys()
    return new SignJWT({ sid })
      .setProtectedHeader({ alg: 'EdDSA' }) // ⚠️ 写死，不从外部读
      .setSubject(sub)
      .setJti(randomUUID())
      .setIssuer(this.config.jwt.issuer)
      .setAudience(this.config.jwt.audience)
      .setIssuedAt(Math.floor(nowMs / 1000))
      .setExpirationTime(Math.floor(nowMs / 1000) + ACCESS_TTL_SECONDS)
      .sign(priv)
  }

  /**
   * 验 access token。
   * ⚠️ `algorithms: ['EdDSA']` **必须显式给** —— 不给的话 jose 会接受头里声明的任何算法。
   */
  /**
   * @param token `Authorization: Bearer` 后面那段，来自守卫 `requireAuth`
   * @returns 认了给 `{sub,sid,jti}`，守卫用它组 `req.auth`；任何失败都 null → 401
   */
  async verifyAccess(token: string): Promise<AccessClaims | null> {
    try {
      const { pub } = await this.keys()
      const r = await jwtVerify(token, pub, {
        algorithms: ['EdDSA'],
        issuer: this.config.jwt.issuer,
        audience: this.config.jwt.audience,
      })
      const sub = r.payload.sub
      const sid = r.payload.sid
      const jti = r.payload.jti
      if (typeof sub !== 'string' || typeof sid !== 'string' || typeof jti !== 'string') return null
      return { sub, sid, jti }
    } catch {
      // 过期、签名不对、格式不对 —— 一律 null，调用方统一按 401 处理。
      // ⚠️ **不把具体原因回给客户端**（会帮攻击者区分"签名错"和"过期"）
      return null
    }
  }

  /**
   * 签一个同步游标。
   *
   * ⚠️ **不要在这里再实现一遍 HMAC** —— 游标的格式在 `modules/sync/cursor.ts`，
   *    那是唯一出处。这里只是把它接上服务，让调用方不用自己传密钥。
   *    （所以这个方法**很薄**，是故意的。）
   */
  /**
   * @param farmId 要同步的园子，路由里由当前用户的 farm 推出
   * @param syncEpoch 游标纪元，来自 `sync_cursors` 当前行
   * @param lastSeq 已经同步到的最大 seq
   * @param nowMs 签发毫秒时间，由注入的 Clock 给
   * @returns 签好名的游标串，路由回给前端，下次请求原样带回
   */
  signChangesCursor(farmId: string, syncEpoch: string, lastSeq: string, nowMs: number): string {
    return signCursor({ farmId, syncEpoch, lastSeq, issuedAt: nowMs }, this.config.cursorHmacKey)
  }

  /** 生成 refresh token 原文（只在响应里出现一次，库里只存 hash） */
  /**
   * @returns 32 字节随机数的 base64url 原文；RefreshService 存它的 hash 并回给客户端
   */
  newRefreshToken(): string {
    return randomBytes(32).toString('base64url')
  }

  /**
   * 加密重放回执（规格 02：refresh_replays.response_ciphertext 是**唯一**
   * 允许短期可解密 token 的地方）。
   *
   * ⚠️ 用 AES-256-GCM 不用 AES-CBC：GCM 带认证标签，
   *    密文被改了能发现；CBC 改了会静默解出垃圾。
   */
  /**
   * @param plain 要封存的 JSON（accessToken + refreshToken），由 `rotate()` 拼
   * @returns `v1.iv.tag.密文`（各段 base64url）；写进 `refresh_replays.response_ciphertext`
   */
  sealReplay(plain: string): string {
    const key = createHash('sha256').update(this.config.refreshReplayKey).digest()
    const iv = randomBytes(12)
    const c = createCipheriv('aes-256-gcm', key, iv)
    const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()])
    return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${enc.toString('base64url')}`
  }

  /**
   * @param sealed `refresh_replays.response_ciphertext` 里读出来的那串
   * @returns 解密后的明文 JSON，重放时原样回给客户端；篡改或换密钥给 null
   */
  openReplay(sealed: string): string | null {
    try {
      const [v, ivB, tagB, dataB] = sealed.split('.')
      if (v !== 'v1' || !ivB || !tagB || !dataB) return null
      const key = createHash('sha256').update(this.config.refreshReplayKey).digest()
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB, 'base64url'))
      d.setAuthTag(Buffer.from(tagB, 'base64url'))
      return Buffer.concat([d.update(Buffer.from(dataB, 'base64url')), d.final()]).toString('utf8')
    } catch {
      // 认证失败 = 密文被篡改或密钥换了 —— 返回 null，调用方走正常轮换
      return null
    }
  }
}
