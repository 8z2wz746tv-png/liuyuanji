/**
 * 从文件头读出图片尺寸 / 判断是否多帧。
 *
 * ⚠️ **为什么不能只限字节数**（规格 05 §54：「≤4000万像素、防解压炸弹」）：
 *    一张 8MiB 的 JPEG **解压后可以有上亿像素**（纯色图压缩率极高）。
 *    只限 8MiB，等于给解压炸弹留了门。
 *
 * ⚠️ **只读文件头，不解码整图** —— 解码本身就是攻击面（那正是要防的）。
 *    所以这里手写三个格式的头部解析，不引 sharp（worker 那步才用）。
 */
import { ApiError } from '../../plugins/errors.ts'

export interface ImageInfo {
  width: number
  height: number
  pixelCount: number
  /** ⚠️ 多帧图片（APNG / 动画 WebP）。规格要求**拒绝**，不默默截首帧 */
  animated: boolean
}

/** PNG：IHDR 里的宽高；`acTL` 块表示是 APNG（多帧） */
function pngInfo(buf: Buffer): ImageInfo | null {
  if (buf.length < 33) return null
  if (!buf.subarray(12, 16).equals(Buffer.from('IHDR', 'ascii'))) return null
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  // ⚠️ 扫块找 acTL。**不扫描整个文件** —— 只走到 IDAT 之前就够，
  //    acTL 必须在 IDAT 前面（APNG 规范要求）
  let i = 8
  let animated = false
  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i)
    const type = buf.subarray(i + 4, i + 8).toString('ascii')
    if (type === 'acTL') { animated = true; break }
    if (type === 'IDAT' || type === 'IEND') break
    i += 12 + len
    if (len > buf.length) break // 长度不合法就停，不硬猜
  }
  return { width, height, pixelCount: width * height, animated }
}

/** JPEG：扫到 SOFn 段拿宽高 */
function jpegInfo(buf: Buffer): ImageInfo | null {
  let i = 2
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) return null
    const marker = buf[i + 1]!
    // SOF0..SOF15（跳过 DHT=C4、JPG=C8、DAC=CC 这几个不是 SOF 的）
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 > buf.length) return null
      const height = buf.readUInt16BE(i + 5)
      const width = buf.readUInt16BE(i + 7)
      // ⚠️ JPEG 没有"多帧"概念（MJPEG 不是标准 JPEG 文件），恒 false
      return { width, height, pixelCount: width * height, animated: false }
    }
    if (marker === 0xda || marker === 0xd9) return null // 到扫描数据了还没找到 SOF
    const len = buf.readUInt16BE(i + 2)
    if (len < 2) return null
    i += 2 + len
  }
  return null
}

/** WebP：VP8X 有显式宽高和 ANIM 标志；VP8/VP8L 要另算 */
function webpInfo(buf: Buffer): ImageInfo | null {
  if (buf.length < 30) return null
  const chunk = buf.subarray(12, 16).toString('ascii')
  if (chunk === 'VP8X') {
    // 24 位小端，存的是 **宽-1**
    const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16))
    const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16))
    // VP8X 的 flags 第 1 位（0x02）= ANIMATION
    const animated = (buf[20]! & 0x02) !== 0
    return { width: w, height: h, pixelCount: w * h, animated }
  }
  if (chunk === 'VP8 ') {
    // 简单有损：帧头里 14 位宽高
    if (buf.length < 30) return null
    const w = buf.readUInt16LE(26) & 0x3fff
    const h = buf.readUInt16LE(28) & 0x3fff
    return { width: w, height: h, pixelCount: w * h, animated: false }
  }
  if (chunk === 'VP8L') {
    // 无损：14 位宽高打包在 4 字节里
    if (buf.length < 25) return null
    const bits = buf.readUInt32LE(21)
    const w = 1 + (bits & 0x3fff)
    const h = 1 + ((bits >> 14) & 0x3fff)
    return { width: w, height: h, pixelCount: w * h, animated: false }
  }
  return null
}

/**
 * 读图片信息。
 *
 * ⚠️ 读不出来就**抛**，不返回 null 让调用方"当它没问题" ——
 *    读不出尺寸的图，也就没法判断是不是解压炸弹。
 */
/**
 * @param buf 通过魔数校验后的原始字节（只读文件头，不解码整图）
 * @param mimeType 已确认的类型，决定走哪个头部解析
 * @returns 宽高、像素数、是否多帧；`MediaService.complete` 据此判解压炸弹与动图
 * @sideEffect 无；读不出来抛 `VALIDATION_FAILED`，不返回 null 让调用方当没事
 */
export function readImageInfo(buf: Buffer, mimeType: string): ImageInfo {
  let info: ImageInfo | null = null
  if (mimeType === 'image/png') info = pngInfo(buf)
  else if (mimeType === 'image/jpeg') info = jpegInfo(buf)
  else if (mimeType === 'image/webp') info = webpInfo(buf)

  if (info === null || info.width <= 0 || info.height <= 0) {
    throw new ApiError('VALIDATION_FAILED', {
      message: '读不出这张照片的尺寸',
      hint: '文件可能损坏了，重新拍一张',
      details: { mimeType },
    })
  }
  return info
}

/** **唯一出处**：照片大小上限 8MiB（规格 01 §83） */
export const MAX_PHOTO_BYTES = 8_388_608
/** **唯一出处**：像素数上限 4000 万（规格 05 §54） */
export const MAX_PIXELS = 40_000_000
