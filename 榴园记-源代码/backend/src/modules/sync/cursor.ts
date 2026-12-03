/**
 * 同步游标：**HMAC 签名的不可透明使用对象**（规格 04 §5）。
 *
 * ⚠️ 四个必须做的点，每个都有具体的坏结果：
 *
 * ① **签名**。客户端能自己造游标的话，可以把它指到别的 farm 或未来的 seq ——
 *    前者越权读别人数据，后者静默跳过中间的更改。
 * ② **游标里带 farmId**，校验时跟当前 session 的 farm 比。
 * ③ **带 syncEpoch**。PITR 恢复后数据库可能回到较早 seq，
 *    旧游标**必须失效**，不能凭 seq 数字接着同步。
 * ④ **seq 用十进制字符串**。BIGINT 超过 JS 的 2^53 会精度丢失 ——
 *    游标里的 seq 悄悄变成另一个数，静默漏数据。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

/** 游标的明文内容（签进串里，客户端能拿但改不了） */
export interface CursorPayload {
  farmId: string
  syncEpoch: string
  /** 已经同步到的位置。**字符串**，避免 JS 53 位精度问题 */
  lastSeq: string
  issuedAt: number
}

/** 游标里的 seq 落后超过这个水位 → 410（规格 04 §5：180 天保留水位） */
export const CURSOR_RETENTION_DAYS = 180

function b64url(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64url')
}

/**
 * 把游标四字段签成一个**客户端看不懂也改不了**的串。
 *
 * 格式：`b64url(farmId).b64url(syncEpoch).b64url(lastSeq).b64url(issuedAt).b64url(hmac)`
 * —— 点是分隔符，所以整串**恒定 5 段**（`verifyCursor` 靠这个判格式）。
 *
 * @param payload 游标内容，来自 `SyncService.issue`（farmId 来自当前登录态）
 * @param key HMAC 密钥，来自配置 `config.cursorHmacKey`（app.ts 建 SyncService 时注入）
 * @returns 发给客户端的 `nextCursor` 字符串，下次请求原样带回 `?cursor=`
 */
export function signCursor(payload: CursorPayload, key: string): string {
  // 字段顺序**写死在模板串里** —— 靠对象键顺序会随调用方变化
  const body = [payload.farmId, payload.syncEpoch, payload.lastSeq, String(payload.issuedAt)].map(b64url).join('.')
  const sig = createHmac('sha256', key).update(body).digest('base64url')
  return `${body}.${sig}`
}

/** 验游标的两种失败：签名对不上 / 串本身格式不对 */
export type CursorError = 'BAD_SIGNATURE' | 'MALFORMED'

/** 验游标的结果联合类型（成功带四字段，失败带原因码） */
export type CursorResult = { ok: true; payload: CursorPayload } | { ok: false; error: CursorError }

/**
 * 验签 + 解出四字段。**只判格式与签名**，跨 farm / epoch / 过期由 `SyncService.validate` 判。
 *
 * @param raw 客户端带回来的 `?cursor=` 原文
 * @param key 同 `signCursor` 的那把 HMAC 密钥
 * @returns `{ok:true,payload}` 或 `{ok:false,error}`；error 只有两个值，
 *   调用方把它翻成 400 VALIDATION_FAILED 的 `details.reason`
 */
export function verifyCursor(raw: string, key: string): CursorResult {
  const parts = raw.split('.')
  if (parts.length !== 5) return { ok: false, error: 'MALFORMED' }
  const body = parts.slice(0, 4).join('.')
  const sig = parts[4]!

  const expected = createHmac('sha256', key).update(body).digest()
  let given: Buffer
  try {
    given = Buffer.from(sig, 'base64url')
  } catch {
    return { ok: false, error: 'MALFORMED' }
  }
  // ⚠️ 长度不同时 timingSafeEqual 会抛 —— 先比长度
  if (given.length !== expected.length) return { ok: false, error: 'BAD_SIGNATURE' }
  if (!timingSafeEqual(given, expected)) return { ok: false, error: 'BAD_SIGNATURE' }

  try {
    const farmId = Buffer.from(parts[0]!, 'base64url').toString('utf8')
    const syncEpoch = Buffer.from(parts[1]!, 'base64url').toString('utf8')
    const lastSeq = Buffer.from(parts[2]!, 'base64url').toString('utf8')
    const issuedAt = Number(Buffer.from(parts[3]!, 'base64url').toString('utf8'))
    // ⚠️ lastSeq 必须是十进制整数串。让 '1e5' 或 '01' 过去，后面的比较会出错
    if (!/^(0|[1-9]\d*)$/.test(lastSeq)) return { ok: false, error: 'MALFORMED' }
    if (!Number.isFinite(issuedAt)) return { ok: false, error: 'MALFORMED' }
    return { ok: true, payload: { farmId, syncEpoch, lastSeq, issuedAt } }
  } catch {
    return { ok: false, error: 'MALFORMED' }
  }
}
