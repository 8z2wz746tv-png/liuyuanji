/**
 * 媒体上传与处理。状态机是核心：
 * `awaiting_upload`（拿到预签名还没传）→ `processing`（校验中）→
 * `ready`（**只有这个状态能附到业务记录**）/ `rejected`（大小、类型或 sha256 不符）
 * / `deleted`。
 * ⚠️ `ready` 必须有 `actual_sha256` 和 `processed_object_key`（数据库 CHECK 已强制），
 *    否则就是"显示已就绪但取不到图"
 *    或"根本没校验过就当合格"。
 *
 * ⚠️ **客户端声明的 sha256 不可信**，只用来对账；**服务端自己算的才算数**。
 */
import { randomUUID } from 'node:crypto'

import type { Pool, PoolClient } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import { MAX_PHOTO_BYTES, MAX_PIXELS, readImageInfo } from './dimensions.ts'
import { STRIP_SUPPORTED, stripMetadata } from './exif.ts'
import type { Storage } from './storage.ts'
import { mediaObjectKey, sha256Hex } from './storage.ts'

export type MediaState = 'awaiting_upload' | 'processing' | 'ready' | 'rejected' | 'deleted'

export interface MediaRow {
  id: string
  originalName: string
  state: MediaState
  mimeType: string
  byteSize: number
  declaredSha256: string | null
  actualSha256: string | null
  capturedAt: string | null
  failureCode: string | null
  version: number
}

const COLS = `id, original_name, state, mime_type, byte_size::text AS byte_size,
  declared_sha256, actual_sha256,
  CASE WHEN captured_at IS NULL THEN NULL ELSE to_char(captured_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS captured_at,
  failure_code, version`

function toRow(r: Record<string, unknown>): MediaRow {
  return {
    id: String(r.id), originalName: String(r.original_name), state: r.state as MediaState,
    mimeType: String(r.mime_type), byteSize: Number(r.byte_size),
    declaredSha256: (r.declared_sha256 as string | null) ?? null,
    actualSha256: (r.actual_sha256 as string | null) ?? null,
    capturedAt: (r.captured_at as string | null) ?? null,
    failureCode: (r.failure_code as string | null) ?? null,
    version: Number(r.version),
  }
}

/** 扩展名 → mime 的**唯一出处**。别处不许再抄一份 */
/**
 * 允许的图片类型 → 落盘扩展名。`createUpload` 用它判"收不收这种格式"。
 */
export const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
}

/**
 * ⚠️ **8MiB，不是 50MiB**（规格 01 §83：「照片8MiB/张」）。
 *    我第一版写了 50MiB —— 读漏了规格里那句，写了个"看起来也合理"的值。
 *    这种错不会报错，只会让**配额和防解压炸弹的前提全部失效**。
 *
 *    唯一出处是 `dimensions.ts` 的 `MAX_PHOTO_BYTES`，这里只是转出。
 */
export const MAX_BYTES = MAX_PHOTO_BYTES
export const UPLOAD_TTL_SECONDS = 900 // 预签名 URL 15 分钟

/**
 * MediaService 的依赖。`buildApp()` 建实例时传进来，测试可注入假时钟。
 */
export interface MediaDeps {
  pool: Pool
  storage: Storage
  now?: () => number
}

/**
 * 媒体上传的状态机与对象存储读写。8 个路由和业务模块的 `attach()` 都走这个类。
 */
export class MediaService {
  private readonly deps: MediaDeps
  constructor(deps: MediaDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  /**
   * 建上传会话。
   *
   * ⚠️ **此时不校验文件内容** —— 客户端还没传。校验在 `complete`。
   *    这里只挡明显不合法的声明（类型、大小、sha256 格式）。
   */
  /**
   * @param ctx.farmId 当前用户的园子，来自路由 `farmOf(userId)`
   * @param ctx.userId 登录者，写进 `media.uploaded_by`
   * @param input 路由 body 原样传下来的五个字段（originalName/mimeType/byteSize/
   *   declaredSha256/capturedAt）
   * @returns mediaId + 预签名上传地址 + 有效期；路由再补一个 `uploadMode` 一起回前端
   * @sideEffect 往 `media` 插一行 `awaiting_upload`，并按需生成预签名 PUT 地址
   */
  async createUpload(
    ctx: { farmId: string; userId: string },
    input: { originalName: string; mimeType: string; byteSize: number; declaredSha256?: string | null; capturedAt?: string | null }
  ): Promise<{ mediaId: string; uploadUrl: string; expiresInSeconds: number }> {
    const fields: { path: string; message: string }[] = []
    if (!MIME_EXT[input.mimeType]) {
      fields.push({ path: 'mimeType', message: `只收 ${Object.keys(MIME_EXT).join('、')} 这几种图片` })
    } else if (!STRIP_SUPPORTED[input.mimeType]) {
      // ⚠️ **宁可少收一种格式，也不收下一张剥不掉元数据的照片**。
      //
      //    WebP / HEIC 的元数据在 RIFF 块 / ISOBMFF box 里，结构跟 JPEG/PNG 完全不同，
      //    剥离器还没实现。收下来的话，农户手机拍的照片就带着 **GPS 坐标**
      //    进了对象存储 —— 那正是"自家地块的精确位置"。
      //
      //    在**建上传会话时**就拒，不是等传完 50MB 再说。
      //    规格 07 的原则："缺能力时明确关闭，不静默降级"。
      fields.push({
        path: 'mimeType',
        message: `${input.mimeType} 暂时收不了 —— 还没做它的元数据剥离`,
        // 这条提示要在**客户端**显示，得说人话
      })
    }
    if (!Number.isInteger(input.byteSize) || input.byteSize <= 0 || input.byteSize > MAX_BYTES) {
      fields.push({ path: 'byteSize', message: `单张照片最多 ${Math.floor(MAX_BYTES / 1024 / 1024)} MiB` })
    }
    if (input.originalName.trim().length === 0 || input.originalName.length > 120) {
      fields.push({ path: 'originalName', message: '文件名 1–120 字' })
    }
    if (input.declaredSha256 != null && !/^[0-9a-f]{64}$/.test(input.declaredSha256)) {
      fields.push({ path: 'declaredSha256', message: 'sha256 要是 64 位小写十六进制' })
    }
    if (fields.length > 0) {
      throw new ApiError('VALIDATION_FAILED', { message: '这张照片的信息不对', details: { fieldErrors: fields } })
    }

    const mediaId = randomUUID()
    const key = mediaObjectKey(ctx.farmId, mediaId, MIME_EXT[input.mimeType]!)
    const expiresAt = new Date(this.now() + UPLOAD_TTL_SECONDS * 1000)

    await this.deps.pool.query(
      `INSERT INTO media (id, farm_id, uploaded_by, object_key, original_name, declared_sha256,
                          byte_size, mime_type, state, captured_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'awaiting_upload',$9,$10)`,
      [mediaId, ctx.farmId, ctx.userId, key, input.originalName.trim(), input.declaredSha256 ?? null,
       input.byteSize, input.mimeType, input.capturedAt ?? null, expiresAt]
    )
    // ⚠️ **没有 captured_at 就是 NULL**，不拿上传时间顶 ——
    //    "什么时候拍的"和"什么时候传的"对物候判断是两件事
    return {
      mediaId,
      uploadUrl: await this.deps.storage.presignPut(key, input.mimeType, UPLOAD_TTL_SECONDS),
      expiresInSeconds: UPLOAD_TTL_SECONDS,
    }
  }

  /**
   * 上传完成后校验 + 处理。
   *
   * ⚠️ **服务端自己读文件算 sha256**。信客户端声明的值等于没校验 ——
   *    传一张坏图、声称是另一个 sha256，就能污染整个媒体库。
   *
   * ⚠️ 校验不过转 `rejected` 并记 `failure_code`，**不是删掉** ——
   *    用户要能看到"哪张不合格、为什么"。
   */
  /**
   * @param ctx.farmId / ctx.userId 来自路由的 `farmOf` 与 `req.auth`
   * @param mediaId 路径里的 id
   * @param body 本地中继模式下由路由直接给字节；S3 模式不传，服务端自己从桶里拉
   * @returns 更新后的 MediaRow（state 通常是 `ready`），路由原样回给前端刷新缩略图
   * @sideEffect 写 processed 对象到存储，更新 `media` 行，插 `media_strip_audit`；
   *   校验不过时该行转 `rejected` 并**单独提交**（见 `rejectAndThrow`）
   */
  async complete(
    ctx: { farmId: string; userId: string },
    mediaId: string,
    /** 测试/本地模式下由调用方给出文件内容。真实 S3 下服务端从桶里拉 */
    body?: Buffer
  ): Promise<MediaRow> {
    const client = await this.withMediaLock(ctx.farmId, mediaId)
    try {
      const row = await client.query<{ object_key: string; state: MediaState; declared_sha256: string | null; mime_type: string; byte_size: string }>(
        `SELECT object_key, state, declared_sha256, mime_type, byte_size::text AS byte_size FROM media WHERE farm_id=$1 AND id=$2`,
        [ctx.farmId, mediaId]
      )
      const m = row.rows[0]
      if (!m) throw new ApiError('NOT_FOUND', { message: '找不到这张照片' })
      if (m.state !== 'awaiting_upload') {
        throw new ApiError('VALIDATION_FAILED', {
          message: `这张照片现在是「${m.state}」状态，不能再确认上传`,
          hint: '只有「等待上传」的照片能确认',
        })
      }

      // 转 processing（中间态，崩溃后能被清理任务发现）
      await client.query(`UPDATE media SET state='processing', version=version+1 WHERE id=$1`, [mediaId])

      // ⚠️ `let bytes: Buffer` + try/catch 赋值会让 TS 报 TS2454
      //    "used before being assigned" —— rejectAndThrow 返回 never 但它推不出来。
      //    用 `return` 把控制流说清楚。
      let bytes: Buffer
      try {
        bytes = body ?? (await this.deps.storage.get(m.object_key))
      } catch (e) {
        return await this.rejectAndThrow(client, mediaId, 'OBJECT_MISSING', null, new ApiError('VALIDATION_FAILED', {
          message: '没找到你上传的照片',
          hint: '可能是上传没成功或链接过期了，重新传一次',
          details: { reason: e instanceof Error ? e.message : String(e) },
        }))
      }

      // ⚠️ **声明的大小对不上**：说明传的不是那一张（或传了一半）
      if (bytes.byteLength !== Number(m.byte_size)) {
        return await this.rejectAndThrow(client, mediaId, 'SIZE_MISMATCH', null, new ApiError('VALIDATION_FAILED', {
          message: `照片大小跟声明的不一样（声明 ${m.byte_size} 字节，实际 ${bytes.byteLength} 字节）`,
          hint: '重新上传一次；如果是网络中断，换 Wi-Fi 再试',
        }))
      }

      const actual = sha256Hex(bytes)
      if (m.declared_sha256 !== null && m.declared_sha256 !== actual) {
        return await this.rejectAndThrow(client, mediaId, 'SHA256_MISMATCH', actual, new ApiError('VALIDATION_FAILED', {
          message: '照片内容跟上传时说的不一致（校验值对不上）',
          hint: '文件可能在传输中损坏了，重新传一次',
        }))
      }

      // 魔数校验：**光看 mime 声明不够**，改个扩展名就能绕过
      const sniffed = sniffImageMime(bytes)
      if (sniffed === null) {
        return await this.rejectAndThrow(client, mediaId, 'NOT_AN_IMAGE', actual, new ApiError('VALIDATION_FAILED', {
          message: '这不是一张能识别的图片', hint: '支持 JPG / PNG / WebP / HEIC',
        }))
      }
      if (sniffed !== m.mime_type) {
        return await this.rejectAndThrow(client, mediaId, 'MIME_MISMATCH', actual, new ApiError('VALIDATION_FAILED', {
          message: `照片实际是 ${sniffed}，跟声明的 ${m.mime_type} 不一样`,
          hint: '别的格式改扩展名是骗不过去的',
        }))
      }

      /* ── 像素数与动画（规格 05 §54） ──
         ⚠️ **不能只限字节数**：一张 8MiB 的纯色 JPEG 解压后可以有上亿像素。
            只限 8MiB 等于给解压炸弹留了门。 */
      let info: { width: number; height: number; pixelCount: number; animated: boolean }
      try {
        info = readImageInfo(bytes, m.mime_type)
      } catch (e) {
        return await this.rejectAndThrow(client, mediaId, 'DIMENSIONS_UNREADABLE', actual, e instanceof ApiError
          ? e
          : new ApiError('VALIDATION_FAILED', { message: '读不出这张照片的尺寸', hint: '文件可能损坏了' }))
      }
      if (info.pixelCount > MAX_PIXELS) {
        return await this.rejectAndThrow(client, mediaId, 'TOO_MANY_PIXELS', actual, new ApiError('VALIDATION_FAILED', {
          message: `这张照片太大了（${info.width}×${info.height} = ${Math.round(info.pixelCount / 1e6)} 百万像素）`,
          hint: `上限是 ${MAX_PIXELS / 1e6} 百万像素。用手机相机的普通模式拍，别用超高分辨率`,
        }))
      }
      // ⚠️ **拒绝动画，不默默截首帧**（规格 05 §54）。
      //    默默取第一帧会让用户以为"我传的动图坏了"，
      //    而且识别模型看到的和用户以为的不是同一帧。
      if (info.animated) {
        return await this.rejectAndThrow(client, mediaId, 'ANIMATED_REJECTED', actual, new ApiError('VALIDATION_FAILED', {
          message: '这是一张会动的图',
          hint: '识别只支持静态照片，请传一张不动的',
        }))
      }

      // ⚠️ **剥离元数据**再落 processed 对象。
      //    原图**不进对象存储** —— 只有剥过的才落。
      //    落原图的话，"剥离"就成了自欺欺人。
      let stripped: Buffer
      let stripInfo: { removed: string[]; hadGpsMetadata: boolean }
      try {
        const r = stripMetadata(bytes, m.mime_type)
        stripped = r.bytes
        stripInfo = { removed: r.removed, hadGpsMetadata: r.hadGpsMetadata }
      } catch (e) {
        // 剥不了就**拒收**，不落一张带 GPS 的原图
        return await this.rejectAndThrow(client, mediaId, 'STRIP_UNSUPPORTED', actual, new ApiError('VALIDATION_FAILED', {
          message: '这张照片的格式暂时处理不了',
          hint: '换成 JPG 或 PNG 再传一次',
          details: { reason: e instanceof Error ? e.message : String(e) },
        }))
      }

      const processedKey = m.object_key.replace(/(\.[a-z]+)$/, '.processed$1')
      // ⚠️ 落的是**剥离后**的字节
      await this.deps.storage.put(processedKey, stripped, m.mime_type)

      const upd = await client.query(
        `UPDATE media SET state='ready', actual_sha256=$2, processed_object_key=$3, expires_at=NULL,
                           pixel_count=$5, is_animated=$6, version=version+1
          WHERE farm_id=$1 AND id=$4 RETURNING ${COLS}`,
        [ctx.farmId, actual, processedKey, mediaId, info.pixelCount, info.animated]
      )
      // ⚠️ 剥离结果一起回给客户端。**不告诉用户"剥了什么"，
      //    用户就没法判断该不该重新上传一张不带位置的照片**
      await client.query(
        `INSERT INTO media_strip_audit (media_id, removed_segments, had_gps_metadata, before_sha256, after_sha256)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (media_id) DO NOTHING`,
        [mediaId, stripInfo.removed, stripInfo.hadGpsMetadata, actual, sha256Hex(stripped)]
      )
      await client.query('COMMIT')
      return toRow(upd.rows[0]!)
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }

  /**
   * @param farmId 当前用户的园子 —— 查询带它，跨账号自然查不到
   * @param mediaId 要查的照片
   * @returns 媒体行，没有就是 null；路由据此决定 404，读图前也用它判 state
   */
  async get(farmId: string, mediaId: string): Promise<MediaRow | null> {
    const r = await this.deps.pool.query(`SELECT ${COLS} FROM media WHERE farm_id=$1 AND id=$2`, [farmId, mediaId])
    return r.rows[0] ? toRow(r.rows[0]) : null
  }

  /** 私有临时下载 URL（规格 03 §：download 是**临时**的） */
  /**
   * @param farmId / mediaId 要下载的照片及其归属园子
   * @returns 5 分钟的预签名 GET 地址与秒数，路由直接回给前端
   * @sideEffect 无写库动作，只跟存储驱动要一条签名地址
   */
  async downloadUrl(farmId: string, mediaId: string): Promise<{ url: string; expiresInSeconds: number }> {
    const m = await this.get(farmId, mediaId)
    if (!m) throw new ApiError('NOT_FOUND', { message: '找不到这张照片' })
    if (m.state !== 'ready') {
      throw new ApiError('VALIDATION_FAILED', {
        message: '这张照片还不能看', hint: `当前状态是「${m.state}」`,
      })
    }
    const r = await this.deps.pool.query<{ processed_object_key: string }>(
      `SELECT processed_object_key FROM media WHERE id=$1`, [mediaId]
    )
    return {
      url: await this.deps.storage.presignGet(r.rows[0]!.processed_object_key, 300),
      expiresInSeconds: 300,
    }
  }

  /**
   * 把媒体附到业务记录。
   *
   * ⚠️ 规格 02 §2：**不直接开放 record_media 的写 API** ——
   *    必须在这里验证"目标实体和媒体同属一个 farm 且媒体 ready"。
   *    `record_media` 上的触发器还会再挡一次跨 farm（数据库层兜底）。
   */
  /**
   * 把照片挂到一条业务记录上（`record_media`），**在调用方的事务里**执行。
   * @param client 调用方的 PoolClient（业务模块的写操作事务）
   * @param farmId 记录所属园子；媒体的 farm 必须跟它一致
   * @param entityType 五种可挂媒体的实体
   * @param entityId 记录的 id
   * @param mediaIds 最多 9 张，顺序即 `ordinal`
   * @returns 无返回值
   * @sideEffect 先删该记录的旧挂接再逐条插 `record_media`
   */
  async attach(
    client: PoolClient,
    farmId: string,
    entityType: 'operation' | 'ledger_entry' | 'harvest' | 'task' | 'observation',
    entityId: string,
    mediaIds: string[]
  ): Promise<void> {
    if (mediaIds.length > 9) {
      throw new ApiError('VALIDATION_FAILED', { message: '一条记录最多 9 张照片' })
    }
    if (mediaIds.length === 0) return

    // ⚠️ 每张都必须 **ready 且同 farm**。混进一张还没传完的，
    //    界面会显示一个永远加载不出来的占位
    const r = await client.query<{ id: string; state: string }>(
      `SELECT id, state FROM media WHERE farm_id=$1 AND id = ANY($2::uuid[])`, [farmId, mediaIds]
    )
    const found = new Map(r.rows.map((x) => [x.id, x.state]))
    for (const id of mediaIds) {
      const st = found.get(id)
      if (st === undefined) {
        // ⚠️ 跨账号一律 404，不泄漏"这张照片存在但不属于你"
        throw new ApiError('NOT_FOUND', { message: '有张照片找不到', details: { mediaId: id } })
      }
      if (st !== 'ready') {
        throw new ApiError('VALIDATION_FAILED', {
          message: '有张照片还没传完',
          hint: '等它传完再保存；或者先不选这张',
          details: { mediaId: id, state: st },
        })
      }
    }
    await client.query(`DELETE FROM record_media WHERE entity_type=$1 AND entity_id=$2`, [entityType, entityId])
    for (let i = 0; i < mediaIds.length; i++) {
      await client.query(
        `INSERT INTO record_media (farm_id, entity_type, entity_id, media_id, ordinal) VALUES ($1,$2,$3,$4,$5)`,
        [farmId, entityType, entityId, mediaIds[i]!, i]
      )
    }
  }

  /**
   * 取**原始**对象键（还没处理时用）。
   *
   * ⚠️ 直传接口必须用这个，**不能用 processed 的** ——
   *    实测踩到：直传时 `processed_object_key` 还是 NULL
   *    （照片刚传上来，还没走校验和剥离），取它必然拿到 null，
   *    接口报「找不到这张照片」，而照片明明刚建好会话。
   */
  /**
   * @param farmId 当前用户园子（跨账号查不到）
   * @param mediaId 会话 id
   * @returns **原始** object_key；直传接口用它落字节，处理后才有 processed 键
   */
  async objectKeyOf(farmId: string, mediaId: string): Promise<string | null> {
    const r = await this.deps.pool.query<{ k: string }>(
      `SELECT object_key AS k FROM media WHERE farm_id=$1 AND id=$2`, [farmId, mediaId]
    )
    return r.rows[0]?.k ?? null
  }

  /**
   * 按 id 取 processed 对象键（**不带 farm 过滤**）。
   * ⚠️ 只给短时签名 URL 那条公开路由用：授权是签名本身，见 `signed-url.ts`。
   */
  /**
   * @param mediaId 照片 id，来自签名 URL 的路径
   * @returns 处理后对象键 + mime 类型；签名路由拿它读字节并设 `content-type`
   */
  async processedKeyById(mediaId: string): Promise<{ key: string; mimeType: string } | null> {
    const r = await this.deps.pool.query<{ k: string | null; mime: string }>(
      `SELECT processed_object_key AS k, mime_type AS mime FROM media WHERE id=$1`, [mediaId]
    )
    const row = r.rows[0]
    if (!row || row.k === null) return null
    return { key: row.k, mimeType: row.mime }
  }

  /**
   * 取 processed 对象键。
   * ⚠️ 单独一个方法而不是让路由直接查库 —— 那张表的列名和状态含义
   *    属于这个模块，路由不该知道。
   */
  /**
   * @param farmId 当前用户园子
   * @param mediaId 照片 id
   * @returns processed 对象键；`/content` 路由与识别服务拿它读图，null 表示还没处理好
   */
  async processedKeyOf(farmId: string, mediaId: string): Promise<string | null> {
    const r = await this.deps.pool.query<{ k: string | null }>(
      `SELECT processed_object_key AS k FROM media WHERE farm_id=$1 AND id=$2`, [farmId, mediaId]
    )
    return r.rows[0]?.k ?? null
  }

  /** 取一条记录的媒体 id 列表（按 ordinal） */
  /**
   * @param client 调用方事务连接（读自己刚写的挂接）
   * @param entityType / entityId 要读的记录
   * @returns 按 `ordinal` 排好的 media id 列表，业务模块用它回填响应里的照片数组
   */
  async mediaIdsOf(client: PoolClient, entityType: string, entityId: string): Promise<string[]> {
    const r = await client.query<{ media_id: string }>(
      `SELECT media_id FROM record_media WHERE entity_type=$1 AND entity_id=$2 ORDER BY ordinal`, [entityType, entityId]
    )
    return r.rows.map((x) => x.media_id)
  }

  /**
   * 标记为 rejected 并**提交**，然后抛。
   *
   * ⚠️ **不能"先 UPDATE 再 throw"** —— `complete()` 的 catch 会 ROLLBACK，
   *    把刚写的 rejected 状态一起回滚掉。实测症状：
   *    sha256 对不上时接口正确报错了，但**库里状态还是 processing**，
   *    用户永远看不到"哪张不合格、为什么"，那张照片卡在中间态。
   *
   *    失败记录必须**独立提交**：一次上传失败了，这个事实本身要留下。
   */
  private async rejectAndThrow(
    client: PoolClient,
    mediaId: string,
    failureCode: string,
    actualSha256: string | null,
    err: ApiError
  ): Promise<never> {
    await client.query(
      `UPDATE media SET state='rejected', failure_code=$2, actual_sha256=COALESCE($3, actual_sha256), version=version+1 WHERE id=$1`,
      [mediaId, failureCode, actualSha256]
    )
    await client.query('COMMIT')
    throw err
  }

  private async withMediaLock(farmId: string, mediaId: string): Promise<PoolClient> {
    const c = await this.deps.pool.connect()
    await c.query('BEGIN')
    const r = await c.query('SELECT 1 FROM media WHERE farm_id=$1 AND id=$2 FOR UPDATE', [farmId, mediaId])
    if (r.rows.length === 0) {
      await c.query('ROLLBACK')
      c.release()
      throw new ApiError('NOT_FOUND', { message: '找不到这张照片' })
    }
    return c
  }
}

/**
 * 魔数嗅探。⚠️ **光信 `mime_type` 声明不够** ——
 *    改个扩展名、或者直接构造请求，就能把任意文件塞进图片通道。
 *    这里按文件头判断，**声明和实际不一致就拒**。
 */
/**
 * @param buf 上传上来的原始字节（至少 12 字节才判）
 * @returns 认出来的 mime；跟声明不一致或认不出都由 `complete()` 拒收
 */
export function sniffImageMime(buf: Buffer): string | null {
  if (buf.length < 12) return null
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  // WebP: "RIFF" .... "WEBP"
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  // HEIC: 第 4..8 字节 "ftyp"，品牌 heic/heix/mif1
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii')
    if (['heic', 'heix', 'hevc', 'mif1', 'msf1'].includes(brand)) return 'image/heic'
  }
  return null
}
