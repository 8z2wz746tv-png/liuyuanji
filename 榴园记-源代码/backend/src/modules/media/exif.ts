/**
 * EXIF / 元数据剥离。
 *
 * ⚠️ 必须做：手机照片默认带 GPS，农户上传果园照片等于交出自家的精确位置。
 * ⚠️ 不是删掉 EXIF 段就完事：还要处理 JPEG 的 APP1(Exif)/APP1(XMP)/APP13/COM、
 *    PNG 的 eXIf/tEXt/zTXt/iTXt，以及藏在 XMP 文本里的 GPS。
 * ⚠️ 只剥离、不重新编码 —— 像素一个字节不动所以不掉画质；代价是没做缩放。
 * ⚠️ 但**保留 ICC 色彩配置（APP2）**：去了照片会偏色，而它不含位置信息。
 */
import { createHash } from 'node:crypto'

/** 要丢掉的 JPEG 段标记（⚠️ 保留 APP2/ICC，理由见文件头注释） */
const JPEG_DROP_MARKERS = new Set([
  0xe1, // APP1：Exif 和 XMP 都在这
  0xe2, // APP2 的另一半用途（FlashPix）—— ICC 用 APP2 但那是另一个分支，见下
  0xed, // APP13：Photoshop IRB（含 IPTC，可能带地点）
  0xee, // APP14：Adobe
  0xfe, // COM：注释
])

/** ⚠️ APP2 里 ICC_PROFILE 要留。用这个前缀区分 */
const ICC_PREFIX = Buffer.from('ICC_PROFILE\0', 'ascii')

export interface StripResult {
  /** 剥离后的字节 */
  bytes: Buffer
  /** 剥掉了哪些段，给人看/记日志用 */
  removed: string[]
  /** ⚠️ 原本有没有 GPS。**注意：这是"剥离前有"，不是"用户同意共享"** */
  hadGpsMetadata: boolean
  beforeSha256: string
  afterSha256: string
}

function markerName(m: number): string {
  const names: Record<number, string> = {
    0xe1: 'APP1(Exif/XMP)', 0xe2: 'APP2', 0xed: 'APP13(IPTC)', 0xee: 'APP14', 0xfe: 'COM(注释)',
  }
  return names[m] ?? `APP${m - 0xe0}`
}

/**
 * 剥离 JPEG 元数据。
 *
 * ⚠️ 严格按段结构走，**不做字符串搜索**。
 *    在二进制里 `indexOf('Exif')` 那种做法会在像素数据里误命中，
 *    把图像切坏 —— 那是"剥离了元数据，照片也打不开了"。
 */
/**
 * @param buf 上传上来的 JPEG 原始字节
 * @returns 剥完的字节 + 剥掉了哪些段 + 是否可能含 GPS
 * @sideEffect 无 —— 纯函数，落盘由 `MediaService.complete` 做；结构坏了会抛
 */
export function stripJpeg(buf: Buffer): { bytes: Buffer; removed: string[]; hadGps: boolean } {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error('不是 JPEG（缺 SOI 标记）')
  }
  const out: Buffer[] = [buf.subarray(0, 2)] // SOI
  const removed: string[] = []
  let hadGps = false
  let i = 2

  while (i < buf.length) {
    // 段必须以 0xFF 开头。⚠️ 遇到不是 0xFF 说明结构坏了 —— 抛，不硬猜
    if (buf[i] !== 0xff) throw new Error(`JPEG 结构异常：偏移 ${i} 处不是段标记`)
    const marker = buf[i + 1]!

    // SOS（0xDA）：之后是压缩的像素数据，**原样拷到结尾，不再解析**
    if (marker === 0xda) {
      out.push(buf.subarray(i))
      break
    }
    // EOI 或填充
    if (marker === 0xd9 || marker === 0xff) {
      out.push(buf.subarray(i, i + 2))
      i += 2
      continue
    }

    if (i + 4 > buf.length) throw new Error('JPEG 段头被截断')
    const segLen = buf.readUInt16BE(i + 2)
    if (segLen < 2 || i + 2 + segLen > buf.length) throw new Error('JPEG 段长度不合法')
    const seg = buf.subarray(i, i + 2 + segLen)

    // APP2 且是 ICC → 保留（不含位置信息，去了会偏色）
    const isIcc = marker === 0xe2 && seg.subarray(4, 4 + ICC_PREFIX.length).equals(ICC_PREFIX)

    if (JPEG_DROP_MARKERS.has(marker) && !isIcc) {
      removed.push(markerName(marker))
      // ⚠️ Exif 段里的 ASCII "GPS" 只是个粗略信号 ——
      //    真正判断要有 GPS IFD 解析器。这里**如实说"可能含 GPS"**，
      //    不当成精确结论（宁可多说一句，不要漏报）
      if (seg.includes(Buffer.from('GPS', 'ascii'))) hadGps = true
    } else {
      out.push(seg)
    }
    i += 2 + segLen
  }
  return { bytes: Buffer.concat(out), removed, hadGps }
}

/** PNG 里要丢的块类型 */
const PNG_DROP_CHUNKS = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME'])

/**
 * 剥离 PNG 元数据。
 *
 * ⚠️ PNG 是**块结构**：4 字节长度 + 4 字节类型 + 数据 + 4 字节 CRC。
 *    删块时必须**整块删**（含 CRC），只删数据会让 CRC 对不上，
 *    图片直接打不开。
 */
/**
 * @param buf 上传上来的 PNG 原始字节
 * @returns 剥完的字节 + 剥掉的块类型 + 是否可能含 GPS
 * @sideEffect 无 —— 纯函数；签名不对或块被截断会抛
 */
export function stripPng(buf: Buffer): { bytes: Buffer; removed: string[]; hadGps: boolean } {
  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIG)) throw new Error('不是 PNG（签名不对）')
  const out: Buffer[] = [buf.subarray(0, 8)]
  const removed: string[] = []
  let hadGps = false
  let i = 8

  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i)
    const type = buf.subarray(i + 4, i + 8).toString('ascii')
    const total = 12 + len
    if (i + total > buf.length) throw new Error('PNG 块被截断')
    const chunk = buf.subarray(i, i + total)

    if (PNG_DROP_CHUNKS.has(type)) {
      removed.push(type)
      if (chunk.includes(Buffer.from('GPS', 'ascii')) || chunk.includes(Buffer.from('gps', 'ascii'))) hadGps = true
    } else {
      out.push(chunk)
    }
    i += total
    if (type === 'IEND') break
  }
  return { bytes: Buffer.concat(out), removed, hadGps }
}

/**
 * 按内容类型剥离。⚠️ WebP / HEIC **暂不支持** —— 它们的元数据在 RIFF 块 / ISOBMFF box 里，
 * 结构完全不同。**不支持的格式明确拒绝处理**，而不是"原样放过还报告已剥离"。
 */
/**
 * @param buf 原始字节
 * @param mimeType 声明并已通过魔数校验的类型（`media.mime_type`）
 * @returns `StripResult`：剥后字节、剥掉的段、GPS 标记、前后 sha256
 * @sideEffect 无；WebP/HEIC **抛错不静默放过**，调用方据此把该行转 `rejected`
 */
export function stripMetadata(buf: Buffer, mimeType: string): StripResult {
  let r: { bytes: Buffer; removed: string[]; hadGps: boolean }
  if (mimeType === 'image/jpeg') r = stripJpeg(buf)
  else if (mimeType === 'image/png') r = stripPng(buf)
  else {
    // ⚠️ 这里**必须抛**。悄悄返回原字节等于"照片带着 GPS 进了对象存储，
    //    而回执说已经处理过了" —— 比不做还糟
    throw new Error(`暂不支持剥离 ${mimeType} 的元数据（WebP/HEIC 的结构不同，还没实现）`)
  }
  return {
    bytes: r.bytes,
    removed: r.removed,
    hadGpsMetadata: r.hadGps,
    beforeSha256: createHash('sha256').update(buf).digest('hex'),
    afterSha256: createHash('sha256').update(r.bytes).digest('hex'),
  }
}

/** 上传时允许的格式里，哪些做了元数据剥离 */
export const STRIP_SUPPORTED: Record<string, boolean> = {
  'image/jpeg': true,
  'image/png': true,
  'image/webp': false,
  'image/heic': false,
}
