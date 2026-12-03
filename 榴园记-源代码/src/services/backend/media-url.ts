/**
 * 把私有照片变成能塞进 `<image src>` 的地址。
 *
 * ⚠️ 两端路不同（都是实测出来的）：先向 `/media/:id/url` 要一条 10 分钟签名链接，
 *    **H5** 直接把链接给 `<image>`；**App** 不行 —— 页面从 `file://` 加载，
 *    直连 http 图片一律被拦（`Image.onerror`，但同 URL 用 `fetch` 能拿到真 JPEG）。
 *    所以 App 用原生下载器 `plus.downloader` 取回文件、转 data URL 再给 `<image>`。
 *    ⚠️ 别用 `uni.downloadFile`：它在这个运行时里既不 success 也不 fail。
 * ⚠️ 签名只绑 id + 过期时刻；access token 不进 URL。
 *
 * 消费方：store/backend.ts（回填缩略图）、pages/v2-mine（头像）、pages/capture（识别前预览）
 */
import { API_PREFIX, HAS_BACKEND } from './config'
import { apiBase } from './endpoint'
import { getAccessToken } from './client'

/** 提前多久视为过期（避免链接在加载途中失效） */
const REFRESH_MARGIN_MS = 30_000

/** mediaId → { 能直接塞给 `<image>` 的地址, 本地判定的过期时刻 } */
const cache = new Map<string, { url: string; exp: number }>()

/** 丢掉缓存的地址。⚠️ 换账号 / 离开页面时调 */
/**
 * 丢掉所有缓存的图片地址（换账号、离开页面时调，避免串号看到别人的图）。
 * @sideEffect 清空模块内的 mediaId → 地址缓存
 */
export function revokeMediaUrls(): void {
  cache.clear()
}

/** 当前是不是 App（H5 里没有 plus 桥） */
function isApp(): boolean {
  try {
    return typeof plus !== 'undefined'
  } catch {
    return false
  }
}

/**
 * 取一张照片的可显示地址。
 *
 * @returns 能塞给 `<image src>` 的地址；取不到返回 `null`（不抛）——
 *          调用方只需要显示占位图，不用包 try/catch。
 */
/**
 * 取一张私有照片的可显示地址（H5 给签名链接，App 下成本地 data URL）。
 *
 * @param mediaId 后端 media 表里的 id，来自识别记录或上传返回
 * @returns 能塞给 image 组件的地址；取不到返回 null（不抛），界面显示占位图
 * @sideEffect 写一条 10 分钟的内存缓存
 */
export async function loadMediaObjectUrl(mediaId: string): Promise<string | null> {
  if (!HAS_BACKEND || mediaId === '') return null

  const hit = cache.get(mediaId)
  if (hit !== undefined && hit.exp > Date.now() + REFRESH_MARGIN_MS) return hit.url

  const signed = await requestSignedUrl(mediaId)
  if (signed === null) return null

  const abs = signed.startsWith('http') ? signed : `${apiBase()}${signed}`
  const display = isApp() ? await downloadAsDataUrl(abs) : abs
  if (display === null) return null

  cache.set(mediaId, { url: display, exp: Date.now() + 600_000 })
  return display
}

/** 向服务端申请签名 URL（要登录）。返回的是**服务端给的相对路径** */
async function requestSignedUrl(mediaId: string): Promise<string | null> {
  const token = getAccessToken()
  const res = await new Promise<{ statusCode: number; body: unknown } | null>((resolve) => {
    uni.request({
      url: `${apiBase()}${API_PREFIX}/media/${mediaId}/url`,
      method: 'GET',
      timeout: 10000,
      header: token === null ? {} : { authorization: `Bearer ${token}` },
      success: (r) => resolve({ statusCode: r.statusCode, body: r.data }),
      // ⚠️ 失败不抛 —— 界面退化成占位图即可，不要弹出错误打断用户
      fail: () => resolve(null),
    })
  })
  if (res === null || res.statusCode !== 200) return null
  const body = res.body as { ok?: boolean; data?: { url?: string } } | undefined
  const path = body?.ok === true ? body.data?.url : undefined
  return typeof path === 'string' && path !== '' ? path : null
}

/**
 * App：原生下载器取回文件 → data URL。
 *
 * ⚠️ 三步都不能省：`plus.downloader` 下到本地文件 → `plus.io` 读成 data URL →
 *    交给 `<image>`。用 HTTP 直连或 `uni.downloadFile` 在这个运行时里都不通。
 */
async function downloadAsDataUrl(url: string): Promise<string | null> {
  const plusNs = (globalThis as { plus?: PlusLike }).plus
  if (plusNs?.downloader === undefined || plusNs.io === undefined) return null

  const filePath = await new Promise<string | null>((resolve) => {
    const task = plusNs.downloader!.createDownload(url, {}, (t, status) => {
      // status: 200 成功；其他都是失败（-1 参数错、400/404/500 等）
      if (status === 200 && typeof t.filename === 'string' && t.filename !== '') resolve(t.filename)
      else resolve(null)
    })
    try {
      task.start()
    } catch {
      resolve(null)
    }
  })
  if (filePath === null) return null

  const io = plusNs.io
  return await new Promise<string | null>((resolve) => {
    io.resolveLocalFileSystemURL(
      filePath,
      (entry) => {
        entry.file(
          (file) => {
            const reader = new io.FileReader()
            reader.onloadend = (ev: unknown) => {
              const result = (ev as { target?: { result?: unknown } }).target?.result
              resolve(typeof result === 'string' && result.startsWith('data:') ? result : null)
            }
            reader.onerror = () => resolve(null)
            reader.readAsDataURL(file)
          },
          () => resolve(null)
        )
      },
      () => resolve(null)
    )
  })
}

/** `plus` 桥的最小形状（只声明用到的部分） */
interface PlusLike {
  io?: {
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
  downloader?: {
    createDownload: (
      url: string,
      options: Record<string, unknown>,
      cb: (task: { filename?: string }, status: number) => void
    ) => { start: () => void }
  }
}
