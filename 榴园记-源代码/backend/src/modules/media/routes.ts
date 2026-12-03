/**
 * 媒体 HTTP 路由。两种上传路径不能混：
 * ① **S3 模式**：预签名 URL 客户端直传，字节不经过我们的进程（省带宽也省内存），
 *    再调 `/complete` 让服务端拉回来校验；
 * ② **本地模式**：`LocalFsStorage` 给不出真的 HTTP 端点，
 *    所以有 `PUT /media/:id/content` 由服务端直接收字节。
 * ⚠️ 那个接口在 S3 模式下**返回 404**：不关的话客户端能绕过预签名直传，
 *    把大文件全灌到 API 进程上 —— "为了开发方便留的口子"上线就是 DoS 面。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { authOf } from '../../plugins/auth-guard.ts'
import { ApiError } from '../../plugins/errors.ts'
import type { MediaService } from './service.ts'
import { MEDIA_URL_TTL_SECONDS, signMediaUrl, verifyMediaUrl } from './signed-url.ts'
import type { Storage } from './storage.ts'

/** 签名 URL 的路径前缀：与 `/content` 同一份资源，只是鉴权方式不同 */
const API_MEDIA_PREFIX = '/api/v1/media'

export interface MediaRoutesDeps {
  media: MediaService
  storage: Storage
  farmOf: (userId: string) => Promise<string | null>
  /** 短时签名 URL 的 HMAC 密钥（来自 config，不给默认值） */
  mediaUrlKey: string
}

/**
 * 挂上媒体相关的 8 个路由：建会话 / 直传 / 确认 / 查状态 / 下载 / 签名 URL / 签名取图 / 取图。
 * @param app Fastify 实例
 * @param deps.media 媒体服务，`buildApp()` 用 pool + storage 建好
 * @param deps.storage 存储驱动，用来判 `storage.kind`（s3 / local-fs）和读写字节
 * @param deps.farmOf `(userId) => farmId | null`，实现在 `buildApp()` 里查 `farms`
 * @param deps.mediaUrlKey 签名 URL 的 HMAC 密钥，来自 `config.mediaUrlKey`
 * @returns 无返回值
 * @sideEffect 注册路由；上传类接口会写 `media` 表和对象存储
 */
export async function registerMediaRoutes(app: FastifyInstance, deps: MediaRoutesDeps): Promise<void> {
  const { media, storage, farmOf, mediaUrlKey } = deps

  /**
   * 从登录态推出当前用户的 farmId，查不到就 403（不是 404：这是"你还没开园"）。
   * @param req 已过 `requireAuth` 的请求，用户身份在 `req.auth` 里
   * @returns farmId；没开园时抛 `FORBIDDEN`，路由不用自己判空
   */
  const farmIdOf = async (req: FastifyRequest): Promise<string> => {
    const auth = authOf(req)
    const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
    return farmId
  }

  /** 建上传会话 */
  /**
   * POST /api/v1/media/uploads —— 建一次上传会话，拿到该往哪儿传。
   * 调用方：`entities.ts` 的 `createUpload()`，拍照/选图后第一跳。
   * 请求体（`additionalProperties: false`）：`originalName` 1–120 字；`mimeType` 必填
   *   （只收 JPG/PNG/WebP/HEIC，且必须能剥元数据，否则 400）；`byteSize` 正整数 ≤8MiB；
   *   可选 `declaredSha256`（64 位小写十六进制）、`capturedAt`（拍摄时间原文）。
   * 去向：`media.createUpload()` → 插一行 `media`（state='awaiting_upload'）。
   * 成功：`{ok:true,data:{mediaId,uploadUrl,expiresInSeconds,uploadMode}}`。
   * 失败：字段不合规 → 400 `VALIDATION_FAILED`（带 `details.fieldErrors`）；
   *   还没开园 → 403 `FORBIDDEN`。
   */
  app.post<{
    Body: { originalName: string; mimeType: string; byteSize: number; declaredSha256?: string; capturedAt?: string }
  }>(
    '/api/v1/media/uploads',
    {
      schema: {
        body: {
          type: 'object',
          required: ['originalName', 'mimeType', 'byteSize'],
          additionalProperties: false,
          properties: {
            originalName: { type: 'string', minLength: 1, maxLength: 120 },
            mimeType: { type: 'string' },
            byteSize: { type: 'integer', minimum: 1 },
            declaredSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
            capturedAt: { type: 'string' },
          },
        },
      },
      preHandler: app.requireAuth,
    },
    async (req: FastifyRequest<{ Body: { originalName: string; mimeType: string; byteSize: number; declaredSha256?: string; capturedAt?: string } }>, reply: FastifyReply) => {
      const auth = authOf(req)
      const farmId = await farmOf(auth.userId)
      if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
      const r = await media.createUpload({ farmId, userId: auth.userId }, {
        originalName: req.body.originalName,
        mimeType: req.body.mimeType,
        byteSize: req.body.byteSize,
        declaredSha256: req.body.declaredSha256 ?? null,
        capturedAt: req.body.capturedAt ?? null,
      })
      return reply.send({
        ok: true,
        // ⚠️ 把**用哪条上传路径**明说，客户端不用猜
        data: { ...r, uploadMode: storage.kind === 's3' ? 'presigned-put' : 'server-relay' },
        requestId: String(req.id),
      })
    }
  )

  /**
   * 服务端直传（**只有本地模式开放**）。
   *
   * ⚠️ body 是**原始字节**，不是 multipart —— multipart 要额外依赖，
   *    而且这里根本不需要表单字段（元数据在建会话时已经给过了）。
   *    用 `application/octet-stream` + 原始 body。
   */
  /**
   * PUT /api/v1/media/:id/content —— 把照片字节直接交给 API 进程（仅本地模式）。
   * 调用方：`src/services/backend/upload.ts`，本地/App 端没有直传端点时走它。
   * 参数：路径 `id` = 建会话时拿到的 mediaId；请求体是**原始字节**，
   *   `Content-Type: application/octet-stream`，路由级 `bodyLimit: 52_428_800`。
   * 去向：`storage.put()` 先写**原始** object_key，紧接着调 `media.complete()`
   *   完成校验、剥元数据、写 processed 对象与 `media`/record_media 状态。
   * 成功：`{ok:true,data:<MediaRow>}`（即 complete 的结果）。
   * 失败：S3 模式 → 404 `NOT_FOUND`（不给绕过预签名的口子）；空 body → 400
   *   `VALIDATION_FAILED`；会话不存在 → 404；还没开园 → 403。
   */
  app.put<{ Params: { id: string } }>(
    '/api/v1/media/:id/content',
    // ⚠️ 图片最大 50MiB，路由级放宽（全局还是 512KiB，规格 01 §5）
    { bodyLimit: 52_428_800, preHandler: app.requireAuth },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      if (storage.kind === 's3') {
        throw new ApiError('NOT_FOUND', {
          message: '这个接口在对象存储模式下不开放',
          hint: '请用建会话时返回的预签名地址直传',
        })
      }
      const auth = authOf(req)
      const farmId = await farmOf(auth.userId)
      if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })

      const raw = req.body
      if (!Buffer.isBuffer(raw) || raw.length === 0) {
        throw new ApiError('VALIDATION_FAILED', {
          message: '没收到照片内容',
          hint: '用 application/octet-stream 把照片字节放在请求体里',
        })
      }
      // 先落到原始对象键，再走 complete 的校验 + 剥离流程
      const row = await media.get(farmId, req.params.id)
      if (!row) throw new ApiError('NOT_FOUND', { message: '找不到这个上传会话' })
      // ⚠️ 用**原始** object_key。processed 的那个此刻还是 NULL ——
      //    照片刚传上来，还没走校验和剥离（实测在这踩过一次）
      const key = await media.objectKeyOf(farmId, req.params.id)
      if (key === null) throw new ApiError('NOT_FOUND', { message: '找不到这个上传会话' })
      await storage.put(key, raw, row.mimeType)
      const done = await media.complete({ farmId, userId: auth.userId }, req.params.id)
      return reply.send({ ok: true, data: done, requestId: String(req.id) })
    }
  )

  /** 上传完成后确认（S3 模式下客户端传完要调这个） */
  /**
   * POST /api/v1/media/:id/complete —— 告诉服务端"传完了"，触发校验并出图。
   * 调用方：`src/services/backend/entities.ts` 的 `completeMedia()`，直传成功后调。
   * 参数：路径 `id` = mediaId；无请求体（服务端自己去桶里拉字节）。
   * 去向：`media.complete()` → 加锁读 `media` 行 → 自己算 sha256 → 嗅探魔数 →
   *   读尺寸 → 剥元数据写 processed 对象 → 更新 `media`（state='ready'）+
   *   `media_strip_audit`。
   * 成功：`{ok:true,data:<MediaRow>}`，前端据此刷新缩略图。
   * 失败：状态不是 awaiting_upload → 400 `VALIDATION_FAILED`；内容不符（大小/sha256/
   *   魔数/像素/动图/剥不掉）→ 该行转 `rejected` 并仍回 400，带 `failure_code` 依据。
   */
  app.post<{ Params: { id: string } }>(
    '/api/v1/media/:id/complete',
    { preHandler: app.requireAuth },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const auth = authOf(req)
      const farmId = await farmOf(auth.userId)
      if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
      const done = await media.complete({ farmId, userId: auth.userId }, req.params.id)
      return reply.send({ ok: true, data: done, requestId: String(req.id) })
    }
  )

  /** 看状态 */
  /**
   * GET /api/v1/media/:id —— 查一张照片的当前状态。
   * 调用方：前端上传流程轮询用（`entities.ts` 的 `completeMedia` 之后）；
   *   也可用来在页面上显示"处理中/已拒收"。
   * 参数：路径 `id`；无 body。
   * 去向：`media.get(farmId, id)` 查 `media`（带 farm 过滤，跨账号查不到）。
   * 成功：`{ok:true,data:{id,originalName,state,mimeType,byteSize,declaredSha256,
   *   actualSha256,capturedAt,failureCode,version}}`。
   * 失败：不属于本账号或不存在 → 404 `NOT_FOUND`（不泄漏存在性）。
   */
  app.get<{ Params: { id: string } }>(
    '/api/v1/media/:id',
    { preHandler: app.requireAuth },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const farmId = await farmIdOf(req)
      const row = await media.get(farmId, req.params.id)
      // ⚠️ 跨账号 404，不泄漏存在性
      if (!row) throw new ApiError('NOT_FOUND', { message: '找不到这张照片' })
      return reply.send({ ok: true, data: row, requestId: String(req.id) })
    }
  )

  /** 私有临时下载地址 */
  /**
   * GET /api/v1/media/:id/download —— 拿一条 5 分钟的对象存储下载地址。
   * 调用方：需要把原图导出/查看的界面（S3 模式下真的能下载）；
   *   H5 展示用 `/url` 那条签名链，不走这里。
   * 参数：路径 `id`。
   * 去向：`media.downloadUrl()` → 查 `media.processed_object_key` →
   *   `storage.presignGet(key, 300)`。
   * 成功：`{ok:true,data:{url,expiresInSeconds:300}}`。
   * 失败：不存在/跨账号 → 404；状态不是 ready → 400 `VALIDATION_FAILED`。
   */
  app.get<{ Params: { id: string } }>(
    '/api/v1/media/:id/download',
    { preHandler: app.requireAuth },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const farmId = await farmIdOf(req)
      const r = await media.downloadUrl(farmId, req.params.id)
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )

  /**
   * 申请一张照片的**短时签名 URL**。
   *
   * ⚠️ 给 `<image src>` 用：运行时发的图片请求带不了 `Authorization` 头，
   *    而 App 端的 `downloadFile` 实测不回调（缩略图全是灰块）。
   *    签名有效期 10 分钟，只绑这张照片，与登录态无关。
   */
  /**
   * GET /api/v1/media/:id/url —— 申请一张 10 分钟有效的签名图片地址。
   * 调用方：`src/services/backend/media-url.ts`，果园卡片/台账缩略图都靠它。
   * 参数：路径 `id`。
   * 去向：`media.get()` 验归属（跨账号 404）→ `signMediaUrl(id, exp, mediaUrlKey)`
   *   拼出 `/api/v1/media/:id/signed?exp=…&sig=…`，**不落库**。
   * 成功：`{ok:true,data:{url,expiresInSeconds}}`；前端直接塞进 `<image src>`。
   * 失败：不属于本账号 → 404 `NOT_FOUND`；还没开园 → 403 `FORBIDDEN`。
   */
  app.get<{ Params: { id: string } }>(
    '/api/v1/media/:id/url',
    { preHandler: app.requireAuth },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const farmId = await farmIdOf(req)
      const row = await media.get(farmId, req.params.id)
      // ⚠️ 跨账号 404，不泄漏存在性
      if (!row) throw new ApiError('NOT_FOUND', { message: '找不到这张照片' })
      const exp = Math.floor(Date.now() / 1000) + MEDIA_URL_TTL_SECONDS
      const sig = signMediaUrl(req.params.id, exp, mediaUrlKey)
      return reply.send({
        ok: true,
        data: {
          url: `${API_MEDIA_PREFIX}/${req.params.id}/signed?exp=${exp}&sig=${sig}`,
          expiresInSeconds: MEDIA_URL_TTL_SECONDS,
        },
        requestId: String(req.id),
      })
    }
  )

  /**
   * 用签名取照片字节（**不要求登录**）。
   *
   * ⚠️ 授权就是签名：绑 id + 过期时刻、HMAC、常量时间比较。
   * ⚠️ 其它接口仍然必须登录 —— 只有这一条是公开的，且只吐图片字节。
   */
  /**
   * GET /api/v1/media/:id/signed?exp=&sig= —— 用签名换图片字节，**唯一不要求登录的接口**。
   * 调用方：浏览器/App 的 `<image src>` 直接请求（运行时发图片请求带不了
   *   `Authorization` 头），签名来自上面 `/url` 的响应。
   * 参数：`exp` 过期秒级时间戳；`sig` HMAC 十六进制。两者都要跟 id 一起验。
   * 去向：`verifyMediaUrl()` 常量时间比对 → `media.processedKeyById(id)`（**不带 farm
   *   过滤**，授权就是签名）→ `storage.get(key)` 取字节。
   * 成功：直接回图片字节，带 `content-type`/`cache-control: private, max-age=300`/
   *   `cross-origin-resource-policy: cross-origin`。
   * 失败：签名过期或伪造 → 403 `FORBIDDEN`（同一句话术）；没有处理后的文件 → 404。
   */
  app.get<{ Params: { id: string }; Querystring: { exp?: string; sig?: string } }>(
    '/api/v1/media/:id/signed',
    async (
      req: FastifyRequest<{ Params: { id: string }; Querystring: { exp?: string; sig?: string } }>,
      reply: FastifyReply
    ) => {
      const exp = Number(req.query.exp ?? '')
      const sig = typeof req.query.sig === 'string' ? req.query.sig : ''
      if (!verifyMediaUrl(req.params.id, exp, sig, mediaUrlKey)) {
        // ⚠️ 过期和伪造用同一个话术，不告诉攻击者是哪种
        throw new ApiError('FORBIDDEN', { message: '这个照片链接已失效', hint: '重新打开页面会换一条新链接' })
      }
      const ref = await media.processedKeyById(req.params.id)
      if (!ref) throw new ApiError('NOT_FOUND', { message: '找不到这张照片' })
      const buf = await storage.get(ref.key)
      void reply.header('content-type', ref.mimeType)
      void reply.header('cache-control', 'private, max-age=300')
      /**
       * ⚠️ **必须放开 CORP**：H5 页面在 `:4399`、图片在 `:18090`，跨源。
       *    helmet 默认发 `Cross-Origin-Resource-Policy: same-origin`，
       *    浏览器会直接拦掉这种跨源 `<img>` —— 表现就是**卡片一片白**，
       *    而 App 的 WebView 不强制这个头，所以手机上反而正常（藏了很久）。
       */
      void reply.header('cross-origin-resource-policy', 'cross-origin')
      return reply.send(buf)
    }
  )

  /** ⚠️ 本地模式下把 `local-fs://` 伪 URL 变成真的能取到字节的接口 */
  /**
   * GET /api/v1/media/:id/content —— 带登录态取处理后的图片字节（本地模式看图用）。
   * 调用方：本地/开发环境下需要带 `Authorization` 取图的场景；签名那条走 `/signed`。
   * 参数：路径 `id`。
   * 去向：`media.get()` 验归属与状态 → `processedKeyOf()` → `storage.get(key)`。
   * 成功：图片字节 + `content-type` + `cache-control: private, no-store`。
   * 失败：不存在 → 404；状态不是 `ready` → 400 `VALIDATION_FAILED`（话术带当前状态）。
   */
  app.get<{ Params: { id: string } }>(
    '/api/v1/media/:id/content',
    { preHandler: app.requireAuth },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const farmId = await farmIdOf(req)
      const row = await media.get(farmId, req.params.id)
      if (!row) throw new ApiError('NOT_FOUND', { message: '找不到这张照片' })
      if (row.state !== 'ready') {
        throw new ApiError('VALIDATION_FAILED', { message: '这张照片还不能看', hint: `当前状态是「${row.state}」` })
      }
      const key = await depsKey(media, farmId, req.params.id)
      const buf = await storage.get(key)
      void reply.header('content-type', row.mimeType)
      // ⚠️ **不许缓存**：私有照片，且 URL 不含鉴权信息
      void reply.header('cache-control', 'private, no-store')
      return reply.send(buf)
    }
  )
}

/** 取 processed 对象键。⚠️ 只用于本地模式的服务端读 */
/**
 * @param media 媒体服务实例
 * @param farmId 当前用户的园子，来自 `farmIdOf(req)`
 * @param id 路径里的 mediaId
 * @returns processed 对象键；查不到抛 404，调用方不用再判空
 */
async function depsKey(media: MediaService, farmId: string, id: string): Promise<string> {
  const k = await media.processedKeyOf(farmId, id)
  if (k === null) throw new ApiError('NOT_FOUND', { message: '找不到这张照片' })
  return k
}
