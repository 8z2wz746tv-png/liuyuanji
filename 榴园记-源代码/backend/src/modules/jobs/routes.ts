/**
 * 导出任务的 HTTP 路由。
 *
 * ⚠️ AC44 的三条在路由层的体现：
 *   · **越权 404** —— 查询自带 `user_id` 条件
 *   · **过期 410** —— 不用 200 装成功
 *   · **ready 前无下载假成功** —— 没就绪就不给 URL
 */
import { createHash, randomUUID } from 'node:crypto'

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { authOf } from '../../plugins/auth-guard.ts'
import { ApiError } from '../../plugins/errors.ts'
import type { JobService } from './service.ts'

/** 导出路由的依赖：导出服务 + `farmOf` */
export interface JobRoutesDeps {
  jobs: JobService
  farmOf: (userId: string) => Promise<string | null>
}

/**
 * 挂导出/快照路由。由 `app.ts` 调用，**且只在注入了队列时才注册** ——
 * 没队列的话入队即失败，注册一堆必然 500 的路由没有意义。
 *
 * @param app Fastify 实例（`requireAuth` 已装饰好）
 * @param deps.jobs 导出服务，见 `./service.ts`（worker 进程负责真正生成文件）
 * @param deps.farmOf app.ts 注入：userId → 当前园子 id（无园子 → 403）
 * @returns 无，挂 4 条路由
 * @sideEffect 注册 `POST /exports`、`POST /bootstrap`、`GET /exports/:id`、
 *   `GET /exports/:id/download`；前两条会往队列发任务
 */
export async function registerJobRoutes(app: FastifyInstance, deps: JobRoutesDeps): Promise<void> {
  const { jobs, farmOf } = deps

  /**
   * `POST /api/v1/exports` —— 发起一次数据导出（在 worker 里生成 JSON 文件）。
   *
   * 谁调：设置页「导出我的数据」（前端 `src/services/export.ts`），需登录态。
   * 参数：**无 body**；必填请求头 `Idempotency-Key`（≥8 字符，缺了 400 VALIDATION_FAILED）。
   *   请求指纹 = `sha256(userId:export:key)`，供 `jobs` 表的 `request_hash` 用。
   * 往下流：`jobs.createExport({farmId,userId},key,hash)` → 插 `jobs`（type='export'，
   *   `ON CONFLICT (user_id,type,request_key) DO NOTHING`）→ 消息进 `QUEUES.export`。
   * 返回：**真的新建才 201，命中幂等键回 200**，body 都是
   *   `{ok:true,data:{...job,created},requestId}`；`state` 从 queued 走到 ready/expired/failed。
   */
  /**
   * 发起导出。
   * ⚠️ **幂等键必填**（跟变更接口一致）—— 用户连点两次不该得到两个文件。
   */
  app.post('/api/v1/exports', { preHandler: app.requireAuth }, async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = authOf(req)
    const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })

    const key = req.headers['idempotency-key']
    if (typeof key !== 'string' || key.length < 8) {
      throw new ApiError('VALIDATION_FAILED', {
        message: '缺少 Idempotency-Key',
        hint: '一次导出对应一个键；连点两次要用同一个键',
      })
    }
    // ⚠️ 请求指纹：导出没有请求体，"同一次点击"由 key 决定，
    //    指纹里带上 userId 是为了同一把 key 被别的账号复用时不串
    const hash = createHash('sha256').update(`${auth.userId}:export:${key}`).digest('hex')
    void randomUUID

    const r = await jobs.createExport({ farmId, userId: auth.userId }, key, hash)
    // ⚠️ 201 只在**真的新建**时给；已有的话是 200
    void reply.code(r.created ? 201 : 200)
    return reply.send({ ok: true, data: { ...r.job, created: r.created }, requestId: String(req.id) })
  })

  /**
   * `POST /api/v1/bootstrap` —— 发起全量快照（首次同步 / 设备落后太多时用）。
   *
   * 谁调：前端首次安装或本地库被推翻后的重建（`src/services/export.ts` 的 bootstrap）。
   * 参数：**无 body**；必填 `Idempotency-Key`（≥8 字符）。服务端没配签名密钥时
   *   `jobs.hasBootstrap()` 为 false → 403 FORBIDDEN（快照功能没开）。
   * 往下流：`jobs.createBootstrap(...)` → 插 `jobs`（type='bootstrap'）→ `QUEUES.bootstrap`
   *   → worker `runBootstrapJob` 生成含 `changesCursor`/`tombstones` 的快照。
   * 返回：新建 201 / 幂等命中 200，body 同导出那条件 `{ok:true,data:{...job,created}}`。
   */
  /** 发起全量快照（首次同步 / 设备落后太多时用） */
  app.post('/api/v1/bootstrap', { preHandler: app.requireAuth }, async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = authOf(req)
    const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
    if (!jobs.hasBootstrap()) {
      throw new ApiError('FORBIDDEN', { message: '快照功能没开', hint: '服务端没配签名密钥' })
    }
    const key = req.headers['idempotency-key']
    if (typeof key !== 'string' || key.length < 8) {
      throw new ApiError('VALIDATION_FAILED', { message: '缺少 Idempotency-Key' })
    }
    const hash = createHash('sha256').update(`${auth.userId}:bootstrap:${key}`).digest('hex')
    const r = await jobs.createBootstrap({ farmId, userId: auth.userId }, key, hash)
    void reply.code(r.created ? 201 : 200)
    return reply.send({ ok: true, data: { ...r.job, created: r.created }, requestId: String(req.id) })
  })

  /**
   * `GET /api/v1/exports/:id` —— 查任务状态（前端轮询这一条）。
   *
   * 参数：`id` 路径参数，来自上一次发起的返回；服务端按 `id AND user_id` 查，
   *   **别人的任务一律 404**（不泄漏存在性）。
   * 返回：HTTP 200 `{ok:true,data:{id,type,state,artifactSha256,byteSize,errorCode,createdAt,expiresAt}}`。
   *   已过期会在这次查询里被就地改成 `state='expired'`（写 `jobs.state`）。
   */
  /** 查状态 */
  app.get<{ Params: { id: string } }>(
    '/api/v1/exports/:id',
    { preHandler: app.requireAuth },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const auth = authOf(req)
      const job = await jobs.get(auth.userId, req.params.id)
      return reply.send({ ok: true, data: job, requestId: String(req.id) })
    }
  )

  /**
   * `GET /api/v1/exports/:id/download` —— 取临时下载地址。
   *
   * 参数：`id` 路径参数（同上一条件的 job id）。
   * 往下流：`jobs.downloadUrl(userId,id)` → 查 `jobs.artifact_key` →
   *   `storage.presignGet(key,300)` 签 5 分钟有效期的地址。
   * 返回：HTTP 200 `{ok:true,data:{url,sha256,expiresInSeconds:300}}`，客户端下完自己核 sha256。
   * 失败：没就绪 → 400 VALIDATION_FAILED（`details.state`）；已过期 → 410 SYNC_RESET_REQUIRED。
   */
  /** 拿下载地址。**只有 ready 才给** */
  app.get<{ Params: { id: string } }>(
    '/api/v1/exports/:id/download',
    { preHandler: app.requireAuth },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const auth = authOf(req)
      const r = await jobs.downloadUrl(auth.userId, req.params.id)
      return reply.send({ ok: true, data: r, requestId: String(req.id) })
    }
  )
}
