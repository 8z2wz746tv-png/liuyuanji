/**
 * 不依赖浏览器 API 的 base64 / UTF-8 解码。
 *
 * ⚠️ 为什么不能用 `atob` / `TextDecoder`：uni-app 的 **App 端**跑的是自带 V8，
 *    这两个都是浏览器 API，**不存在**。取不到就会抛错，验签于是判成 `bad_shape`，
 *    整包被拒 —— 表现是 App 里资讯/政策/行情全空，而 H5 端一切正常（实测踩过）。
 * ⚠️ 实现是纯字符串算术，跑在哪都一样；**这是唯一出处**，别再各写一份。
 */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** base64（含 URL-safe 变体）→ 字节。非法输入返回 null，**不抛错**。 */
/**
 * @param b64 待解码字符串。来自 kbVerify.ts 校验知识库包时拆出的签名段，
 *   以及 upload.ts 上传前对图片二进制做的解码
 * @returns 解码出的字节；长度 %4 余 1、或出现码表外字符时返回 null（不抛错），
 *   调用方 kbVerify 据此直接判 `bad_shape`
 */
export function b64ToBytes(b64: string): Uint8Array | null {
  const s = b64.replace(/[-_]/g, (c) => (c === '-' ? '+' : '/')).replace(/=+$/, '')
  // 先去掉 URL-safe 的 -_ 与尾部 =，再按码表算术拼字节；长度 %4 余 1 不可能成立，直接判非法
  if (s.length % 4 === 1) return null
  const out: number[] = []
  let buf = 0
  let bits = 0
  for (let i = 0; i < s.length; i++) {
    const v = B64.indexOf(s[i] as string)
    if (v < 0) return null
    buf = (buf << 6) | v
    bits += 6
    // 攒够 8 位就吐一个字节：按位缓冲，不建中间查表
    if (bits >= 8) {
      bits -= 8
      out.push((buf >> bits) & 0xff)
    }
  }
  return new Uint8Array(out)
}

/** UTF-8 字节 → 字符串（含 4 字节 emoji）。 */
/**
 * @param bytes UTF-8 字节流。来自 b64ToBytes 的产物，kbVerify 用它还原签名头 JSON
 * @returns 解码后的字符串；按首字节判断 1/2/3/4 字节序列，手写而非 TextDecoder
 */
export function utf8Decode(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i] as number
    let cp: number
    if (b < 0x80) {
      cp = b
      i += 1
    } else if (b < 0xe0) {
      cp = ((b & 0x1f) << 6) | ((bytes[i + 1] as number) & 0x3f)
      i += 2
    } else if (b < 0xf0) {
      cp = ((b & 0x0f) << 12) | (((bytes[i + 1] as number) & 0x3f) << 6) | ((bytes[i + 2] as number) & 0x3f)
      i += 3
    } else {
      cp =
        ((b & 0x07) << 18) |
        (((bytes[i + 1] as number) & 0x3f) << 12) |
        (((bytes[i + 2] as number) & 0x3f) << 6) |
        ((bytes[i + 3] as number) & 0x3f)
      i += 4
    }
    out += String.fromCodePoint(cp)
  }
  return out
}
