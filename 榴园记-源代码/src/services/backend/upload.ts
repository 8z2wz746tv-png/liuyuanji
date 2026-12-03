/**
 * 上传原始字节到后端。
 *
 * ⚠️ 不能用 `uni.uploadFile`：它只能发 `multipart/form-data`，而这个接口收原始字节，
 *    对不上时后端判 `Buffer.isBuffer` 为假 → 400「没收到照片内容」，
 *    报错看着像"图片格式不对"，其实是**编码方式**不对。
 * ⚠️ 两端读文件方式不同：H5 用 `fetch().arrayBuffer()` 读 blob URL；
 *    App 用 `getFileSystemManager().readFile({ encoding: 'base64' })` 再转 ArrayBuffer
 *    （App 端没有 fetch blob 这条路）。
 */
import { b64ToBytes } from '@/domain/codec'

import { API_PREFIX } from './config'
import { apiBase } from './endpoint'
import { getAccessToken } from './client'

/** base64 → ArrayBuffer。App 端读文件走这条路 */
function base64ToArrayBuffer(b64: string): ArrayBuffer {
  /**
   * ⚠️ **不能用 `atob`**：uni-app 的 App 端跑的是自带 V8，没有这个浏览器 API。
   *    原来这里写着"H5 有 atob；App（webview）也有"—— **实测是错的**，
   *    照片上传在 App 里 100% 抛错 → 上传返回 null → 服务端识别拿不到 mediaId
   *    → 结果页显示"识别没跑起来"（而 H5 一切正常）。
   *    改用 `domain/codec` 里的纯 JS 解码（同一处实现，两端一致）。
   */
  const bytes = b64ToBytes(b64)
  if (bytes === null) throw new Error('照片内容解码失败')
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}


/**
 * 读本地文件的字节。**两端各走各的路**。
 * ⚠️ 读不到就抛 —— 调用方要能区分"读文件失败"和"上传失败"。
 */
/**
 * @param path 本地文件地址。H5 是 blob: / http: / 站内相对路径，App 是 plus.io 文件路径；
 *   来自拍照页选图后的临时路径，或 static 里的示例图
 * @returns { bytes, byteSize }，交给 putMediaBytes 上传；读不到就抛错，
 *   好让调用方把「读文件失败」和「上传失败」分开说
 */
export async function readFileBytes(path: string): Promise<{ bytes: ArrayBuffer; byteSize: number }> {
  /**
   * H5：blob URL / http URL / **站内相对路径**都能 fetch。
   * ⚠️ 相对路径（`/static/seed/xxx.jpg`）是 2026-10-15 补的 ——
   *    示例照片就是这种路径，原来它落到下面的 App 分支去调文件系统，
   *    在 H5 里必然失败（于是示例照片传不上去、刷新后缩略图全空）。
   */
  const isWebPath = path.startsWith('blob:') || path.startsWith('http') || path.startsWith('/')
  if (typeof fetch === 'function' && isWebPath && typeof location !== 'undefined') {
    const res = await fetch(path)
    const bytes = await res.arrayBuffer()
    return { bytes, byteSize: bytes.byteLength }
  }
  /**
   * App：走 `plus.io` 读文件。
   *
   * ⚠️ **`uni.getFileSystemManager()` 只有小程序端有**，App 里调用直接抛
   *    `uni.getFileSystemManager is not a function` —— 实测就卡在这，
   *    表现为"拍照后永远显示识别没跑起来"，而后端一条上传请求都收不到。
   * ⚠️ `plus.io` 的 FileReader 只有 `readAsDataURL`，所以拿到的是 data URL，
   *    要把 `,` 之后那段 base64 解出来（解码用 `domain/codec` 的纯 JS 实现）。
   */
  return await new Promise((resolve, reject) => {
    const io = (globalThis as { plus?: { io?: PlusIo } }).plus?.io
    if (io === undefined) {
      reject(new Error('没有 plus.io，读不了本地文件'))
      return
    }
    io.resolveLocalFileSystemURL(
      path,
      (entry) => {
        entry.file(
          (file) => {
            const reader = new io.FileReader()
            reader.onloadend = (ev: unknown) => {
              const result = (ev as { target?: { result?: unknown } }).target?.result
              const dataUrl = typeof result === 'string' ? result : ''
              const comma = dataUrl.indexOf(',')
              if (comma < 0) {
                reject(new Error('读到的文件是空的'))
                return
              }
              const bytes = base64ToArrayBuffer(dataUrl.slice(comma + 1))
              resolve({ bytes, byteSize: bytes.byteLength })
            }
            reader.onerror = () => reject(new Error('读文件失败'))
            reader.readAsDataURL(file)
          },
          () => reject(new Error('读文件失败'))
        )
      },
      () => reject(new Error('找不到这个文件'))
    )
  })
}

/** `plus.io` 的最小形状（只声明用到的那几个，避免依赖 @dcloudio/types 的全局名） */
interface PlusIo {
  resolveLocalFileSystemURL: (
    url: string,
    ok: (entry: { file: (f: (file: unknown) => void, err: () => void) => void }) => void,
    err: () => void
  ) => void
  FileReader: new () => {
    onloadend: ((ev: unknown) => void) | null
    onerror: (() => void) | null
    readAsDataURL: (file: unknown) => void
  }
}

/**
 * 按**文件头**判断图片真实类型。
 *
 * ⚠️ 必须跟后端 `sniffImageMime` 同一套判定：声明的 `mimeType` 跟实际字节不一致
 *    后端会直接拒，而报错指向"格式不对"、看着像用户的图有问题，
 *    其实是**我们声明错了**（前端曾经写死 jpeg）。
 * ⚠️ 也不能信 `uni.chooseImage` 返回的 `type`（App 端常给空串，那也是声明）。
 *    **只有文件头是事实。**
 */
/**
 * @param bytes 文件字节（不足 12 字节直接判不出）
 * @returns image/jpeg、image/png、image/webp、image/heic 之一；认不出返回 null
 */
export function sniffImageMime(bytes: ArrayBuffer): string | null {
  if (bytes.byteLength < 12) return null
  const b = new Uint8Array(bytes)
  // JPEG: FF D8 FF
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
      && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png'
  const ascii = (from: number, to: number): string => {
    let out = ''
    for (let i = from; i < to; i += 1) out += String.fromCharCode(b[i]!)
    return out
  }
  // WebP: "RIFF" .... "WEBP"
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  // HEIC: 第 4..8 字节 "ftyp"，品牌 heic/heix/hevc/mif1/msf1
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12)
    if (['heic', 'heix', 'hevc', 'mif1', 'msf1'].includes(brand)) return 'image/heic'
  }
  return null
}

/** mime → 扩展名。建会话要 `originalName`，名字里的后缀也得跟真实类型一致 */
// 消费方：pages/capture 与 pages/v2-mine 拼建会话要的 originalName（后缀必须跟真实类型一致）
export const IMAGE_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
}

export interface PutBytesResult {
  ok: boolean
  statusCode: number
  message?: string
}

// 链路：capture/v2-mine 选中图 → readFileBytes 读字节 → sniffImageMime 判真实类型
// → createUpload 建会话拿 mediaId → 本函数 PUT 原始字节 → mediaId 交给 saveShot
// 存进 store.shots，缩略图再由 media-url 换成可显示地址

/**
 * 把字节 PUT 到 media 的 content 接口。
 *
 * ⚠️ 用 `uni.request` 而不是上传组件 —— 只有它能发**裸的 ArrayBuffer**。
 * ⚠️ 要带 `authorization`：这个接口挂了 `requireAuth`。
 */
/**
 * @param mediaId 后端建媒体会话后给的 id，来自 entities 里建会话那一步的返回
 * @param bytes 照片原始字节，来自 readFileBytes
 * @returns { ok, statusCode, message? }；失败不抛错，把后端的话术带出来
 */
export async function putMediaBytes(mediaId: string, bytes: ArrayBuffer): Promise<PutBytesResult> {
  const token = getAccessToken()
  const res = await new Promise<{ statusCode: number; data: unknown }>((resolve, reject) => {
    uni.request({
      url: `${apiBase()}${API_PREFIX}/media/${mediaId}/content`,
      method: 'PUT',
      data: bytes,
      /**
       * ⚠️ **必须显式写 `application/octet-stream`**。
       *    uni.request 对 ArrayBuffer 的默认 Content-Type 不是它，
       *    不写的话后端 Fastify 不会把 body 解析成 Buffer → 400。
       */
      header: {
        'content-type': 'application/octet-stream',
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      success: (r) => resolve({ statusCode: r.statusCode, data: r.data }),
      fail: (e) => reject(new Error(e?.errMsg ?? '网络失败')),
    })
  }).catch((e: Error) => ({ statusCode: 0, data: e.message }))

  if (res.statusCode === 200 || res.statusCode === 201) return { ok: true, statusCode: res.statusCode }
  // ⚠️ 失败要把后端的话术带出来，不能只说"失败了"
  const d = res.data as { message?: string } | undefined
  return {
    ok: false,
    statusCode: res.statusCode,
    message: typeof d?.message === 'string' ? d.message : `上传失败（HTTP ${res.statusCode}）`,
  }
}
