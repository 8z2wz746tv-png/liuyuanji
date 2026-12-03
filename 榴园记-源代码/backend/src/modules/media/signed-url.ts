/**
 * 私有照片的**短时签名 URL**。
 *
 * ⚠️ 为什么需要：`<image src>` 是运行时自己发的请求，**带不了 `Authorization` 头** ——
 *    H5 端还能用 `downloadFile` 取 blob，App 端实测 `downloadFile` 既不 success 也不 fail
 *    （卡死在第一条，后端一条请求都收不到），于是所有缩略图都是灰块。
 *    签名 URL 让 `<image>` 直接加载，两端同一套，客户端完全不经手字节。
 *
 * ⚠️ 不许把 access token 拼进 URL（会进浏览器历史/访问日志/Referer）。
 *    这里签的是 **媒体 id + 过期时刻**，与登录态无关；密钥只在服务端。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

/** 签名的有效期（秒）。够页面加载，又不至于把链接抄走长期可用 */
export const MEDIA_URL_TTL_SECONDS = 600

function digest(mediaId: string, exp: number, key: string): Buffer {
  return createHmac('sha256', key).update(`${mediaId}.${exp}`, 'utf8').digest()
}

/** 生成签名串（十六进制） */
/**
 * @param mediaId 照片 id，来自路由路径 `/media/:id/url`
 * @param exp 过期时刻（秒级 Unix 时间），路由用 `now + MEDIA_URL_TTL_SECONDS` 算
 * @param key `config.mediaUrlKey`
 * @returns HMAC-SHA256 十六进制串，拼进 `?exp=&sig=` 回给前端
 */
export function signMediaUrl(mediaId: string, exp: number, key: string): string {
  return digest(mediaId, exp, key).toString('hex')
}

/**
 * 校验签名 + 过期。
 *
 * ⚠️ 用常量时间比较，避免按字节试出摘要。
 * ⚠️ 过期判定用**服务器时间**，客户端改表没用。
 */
/**
 * @param mediaId 路径里的照片 id
 * @param exp 查询串 `exp` 转成的数字
 * @param sig 查询串 `sig`
 * @param key `config.mediaUrlKey`
 * @param now 比对用的当前毫秒时间（测试可注入）
 * @returns 签名对且没过期才 true；否则 403，调用方不再区分原因
 */
export function verifyMediaUrl(mediaId: string, exp: number, sig: string, key: string, now = Date.now()): boolean {
  if (!Number.isSafeInteger(exp) || exp <= 0) return false
  if (exp * 1000 <= now) return false
  let want: Buffer
  let got: Buffer
  try {
    want = digest(mediaId, exp, key)
    got = Buffer.from(sig, 'hex')
  } catch {
    return false
  }
  if (got.length !== want.length) return false
  return timingSafeEqual(want, got)
}
