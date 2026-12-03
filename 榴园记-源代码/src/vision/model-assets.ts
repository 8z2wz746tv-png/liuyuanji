/**
 * 包内资源（模型 / WASM 运行时 / 图片）的读取。
 *
 * ⚠️ App 的页面在 `file://` 下，`fetch()` 读本地文件会被 WebView 拦掉；
 *    图标、底图那种由渲染器加载的资源不受影响 —— 所以"图标正常"**不能**
 *    当作"fetch 能读模型"的证据。
 * ⚠️ `plus.io` 的 `resolveLocalFileSystemURL` 要的是 **URL**（`_www/...`），
 *    不是 `convertLocalFileSystemURL` 转出来的绝对路径。两种都试，谁通用谁。
 * ⚠️ 每次尝试都留档（`Attempt`），自检页据此显示 —— 现场排查不靠猜。
 */
import { staticUrl } from '@/domain/asset'

/** 包内相对路径（`static/models/x.onnx`）→ 当前端可直接用的 URL */
export function assetUrl(path: string): string {
  return staticUrl(path)
}

/** 读到的字节与**实际生效的通道**（自检页要显示它） */
export interface AssetBytes {
  bytes: ArrayBuffer
  via: string
}

/** 一条读取通道的尝试记录 */
export interface Attempt {
  channel: string
  ok: boolean
  detail: string
}

interface PlusFileEntry {
  file: (ok: (f: unknown) => void, err?: (e: unknown) => void) => void
}
interface PlusFileReader {
  onloadend: (() => void) | null
  onerror: ((e: unknown) => void) | null
  result: string
  readAsDataURL: (f: unknown) => void
}
interface PlusIo {
  convertLocalFileSystemURL: (p: string) => string
  resolveLocalFileSystemURL: (u: string, ok: (e: PlusFileEntry) => void, err?: (e: unknown) => void) => void
  FileReader: new () => PlusFileReader
}

/** @returns App 的 plus.io；H5 或逻辑层没有 plus 时返回 null */
function plusIo(): PlusIo | null {
  const g = globalThis as unknown as { plus?: { io?: PlusIo } }
  return g.plus?.io ?? null
}

/** @returns 异常的一句话摘要（`message` + `code`），给自检页显示 */
function brief(e: unknown): string {
  if (e === null || e === undefined) return '无返回'
  const o = e as { message?: string; code?: number; name?: string }
  if (typeof o.message === 'string' && o.message !== '') {
    return o.code === undefined ? o.message : `${o.message} (code ${o.code})`
  }
  if (typeof o.name === 'string' && o.name !== '') return o.name
  return String(e).slice(0, 100)
}

/** 当前运行时的能力快照（判断"为什么跑不了模型"的第一手证据） */
export function capabilities(): { k: string; v: string }[] {
  const g = globalThis as unknown as Record<string, unknown>
  const has = (n: string): string => (typeof g[n] === 'undefined' ? '无' : '有')
  return [
    { k: 'document', v: has('document') },
    { k: 'window', v: has('window') },
    { k: 'fetch', v: has('fetch') },
    { k: 'WebAssembly', v: has('WebAssembly') },
    { k: 'plus', v: has('plus') },
    { k: 'location', v: has('location') },
  ]
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** @returns base64 → 字节。**不用 `atob`**：逻辑层可能没有它 */
function b64ToBytes(b64: string): Uint8Array {
  const clean = b64.slice(b64.indexOf(',') + 1).replace(/[^A-Za-z0-9+/]/g, '')
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4))
  let acc = 0
  let bits = 0
  let o = 0
  for (let i = 0; i < clean.length; i += 1) {
    const v = B64.indexOf(clean.charAt(i))
    if (v < 0) continue
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[o] = (acc >> bits) & 0xff
      o += 1
    }
  }
  return out.subarray(0, o)
}

/** dataURL → 字节。有 `fetch` 用它（快），没有就纯 JS 解 */
async function dataUrlToBytes(dataUrl: string): Promise<ArrayBuffer> {
  if (typeof fetch === 'function') {
    const r = await fetch(dataUrl)
    if (r.ok) return await r.arrayBuffer()
  }
  const u8 = b64ToBytes(dataUrl)
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer
}

/** @returns 该包内路径可以喂给 plus.io 的全部 URL 形式（按可靠性排序） */
function plusUrls(io: PlusIo, path: string): string[] {
  const rel = `_www/${path.replace(/^\/+/, '')}`
  const list = [rel]
  try {
    const abs = io.convertLocalFileSystemURL(rel)
    if (typeof abs === 'string' && abs !== '') {
      list.push(abs.startsWith('file://') ? abs : `file://${abs}`)
      list.push(abs)
    }
  } catch {
    // convert 不支持就只用相对形式
  }
  return list
}

/** 用 plus.io 的一条 URL 读成字节 */
async function readViaPlusUrl(io: PlusIo, url: string): Promise<ArrayBuffer> {
  const entry = await new Promise<PlusFileEntry>((res, rej) => io.resolveLocalFileSystemURL(url, res, rej))
  const file = await new Promise<unknown>((res, rej) => entry.file(res, rej))
  const dataUrl = await new Promise<string>((res, rej) => {
    const fr = new io.FileReader()
    fr.onloadend = () => res(String(fr.result))
    fr.onerror = (e) => rej(new Error(`FileReader: ${brief(e)}`))
    fr.readAsDataURL(file)
  })
  if (dataUrl.length < 32) throw new Error('FileReader 返回空内容')
  return await dataUrlToBytes(dataUrl)
}

/**
 * 读包内资源为 ArrayBuffer。
 *
 * @param path 包内相对路径，如 `static/models/phenology_yolo11n.onnx`
 * @returns 字节 + 实际生效的通道
 * @throws 所有通道都失败时抛错 —— 缺模型是**部署问题**，不能假装成"识别失败"
 */
export async function readAssetBytes(path: string): Promise<AssetBytes> {
  const url = assetUrl(path)
  if (typeof fetch === 'function') {
    try {
      const r = await fetch(url)
      if (r.ok) return { bytes: await r.arrayBuffer(), via: 'fetch' }
    } catch {
      // file:// 会抛在这里，继续走 plus.io
    }
  }
  const io = plusIo()
  if (io !== null) {
    const tried: string[] = []
    for (const u of plusUrls(io, path)) {
      try {
        return { bytes: await readViaPlusUrl(io, u), via: `plus.io ${u.replace('_www/', '')}` }
      } catch (e) {
        tried.push(`${u}: ${brief(e)}`)
      }
    }
    throw new Error(`${path} 读取失败 —— ${tried.join(' / ')}`)
  }
  throw new Error(`${path} 读取失败 —— 无 fetch，也没有 plus.io`)
}

/**
 * 逐通道探测某资源能不能读（自检页专用，只报结果不抛错）。
 *
 * @param path 包内相对路径
 * @returns 每条通道的尝试记录 + 是否有一条通
 */
export async function probeAsset(path: string): Promise<{ attempts: Attempt[]; ok: boolean }> {
  const attempts: Attempt[] = []
  const url = assetUrl(path)
  let ok = false

  if (typeof fetch === 'function') {
    const t0 = Date.now()
    try {
      const r = await fetch(url)
      const size = r.ok ? (await r.arrayBuffer()).byteLength : 0
      attempts.push({ channel: `fetch ${url}`, ok: r.ok, detail: r.ok ? `${(size / 1024).toFixed(0)}KB · ${Date.now() - t0}ms` : `HTTP ${r.status}` })
      ok = ok || r.ok
    } catch (e) {
      attempts.push({ channel: `fetch ${url}`, ok: false, detail: brief(e) })
    }
  } else {
    attempts.push({ channel: 'fetch', ok: false, detail: '当前运行环境没有 fetch' })
  }

  const io = plusIo()
  if (io === null) {
    attempts.push({ channel: 'plus.io', ok: false, detail: '当前运行环境没有 plus' })
    return { attempts, ok }
  }
  for (const u of plusUrls(io, path)) {
    const t0 = Date.now()
    try {
      const bytes = await readViaPlusUrl(io, u)
      attempts.push({ channel: `plus.io ${u.slice(0, 46)}`, ok: true, detail: `${(bytes.byteLength / 1024).toFixed(0)}KB · ${Date.now() - t0}ms` })
      ok = true
    } catch (e) {
      attempts.push({ channel: `plus.io ${u.slice(0, 46)}`, ok: false, detail: brief(e) })
    }
  }
  return { attempts, ok }
}

/**
 * 把图片路径转成 `<img>` / `canvas` 在当前端读得动的地址。
 *
 * ⚠️ App 里相机与相册给的是 `_doc/...` 私有路径，转出来是 `/storage/...`，
 *    **必须补 `file://` 前缀**，否则会被当成相对路径、静默读不出来。
 *
 * @param path 相机/相册临时路径，或包内 `static/seed/x.jpg`
 * @returns App 的私有路径转成 `file://`；包内资源走 `staticUrl`；其余原样返回
 */
export function imageSrcFor(path: string): string {
  if (path === '') return path
  if (/^(_doc|_downloads|_www|_documents)\//.test(path)) {
    const io = plusIo()
    if (io === null) return path
    try {
      const abs = io.convertLocalFileSystemURL(path)
      if (typeof abs !== 'string' || abs === '') return path
      return abs.startsWith('file://') ? abs : `file://${abs}`
    } catch {
      return path
    }
  }
  if (/^\/?static\//.test(path)) return assetUrl(path)
  return path
}
