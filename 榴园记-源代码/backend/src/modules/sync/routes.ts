/**
 * 增量同步路由（规格 04 §5）。
 *
 * ⚠️ `cursor` 是**必填**。规格原话：
 *   > GET sync/changes 需要 cursor；**不能用 cursor=null 猜全量**。
 *
 *    允许缺省的话，客户端第一次连上来会拉到全部历史（可能几十万条），
 *    而它真正该做的是先 bootstrap 拿一致快照。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { authOf } from '../../plugins/auth-guard.ts'
import { ApiError } from '../../plugins/errors.ts'
import { PAGE_DEFAULT, PAGE_MAX, type SyncService } from './service.ts'

/** 同步路由的依赖：同步服务 + `farmOf` */
export interface SyncRoutesDeps {
  sync: SyncService
  farmOf: (userId: string) => Promise<string | null>
}

/**
 * 挂两条同步路由。由 `app.ts` 的 `buildApp()` 在「农事路由」段调用。
 *
 * @param app Fastify 实例（`requireAuth` 已装饰好，两条路由都要求登录）
 * @param deps.sync 同步服务，见 `./service.ts`（游标密钥来自 `config.cursorHmacKey`）
 * @param deps.farmOf app.ts 注入：按 owner_user_id 查 `farms`（archived=false）的第一个园
 * @returns 无，只挂路由
 * @sideEffect 注册 `POST /api/v1/sync/cursor` 与 `GET /api/v1/sync/changes`
 */
export async function registerSyncRoutes(app: FastifyInstance, deps: SyncRoutesDeps): Promise<void> {
  const { sync, farmOf } = deps

  const farmIdOf = async (req: FastifyRequest): Promise<string> => {
    const auth = authOf(req)
    const farmId = await farmOf(auth.userId)
    if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })
    return farmId
  }

  /**
   * `POST /api/v1/sync/cursor` —— 首次同步的起点，**只给游标、不给数据**。
   *
   * 谁调：前端同步层冷启动/重装后第一次对齐（`src/services/sync.ts`）。
   * 参数：无 body、无 query；园子由登录态推出（`farmOf` → `farms` 表，无园子 403）。
   * 往下流：`sync.bootstrapCursor(farmId)` 读 `farms.sync_epoch` 与 `farms.change_seq`
   *   → 签成游标。**起点是当前最高 seq，不是 0**（0 会把全部历史重放一遍）。
   * 返回：HTTP 200 `{ok:true,data:{cursor},requestId}`；失败走统一错误信封。
   */
  /** 拿一个起始游标（首次同步用）。**不返回数据**，只返回游标 */
  app.post('/api/v1/sync/cursor', { preHandler: app.requireAuth }, async (req: FastifyRequest, reply: FastifyReply) => {
    const farmId = await farmIdOf(req)
    return reply.send({ ok: true, data: { cursor: await sync.bootstrapCursor(farmId) }, requestId: String(req.id) })
  })

  /**
   * `GET /api/v1/sync/changes?cursor=…&limit=…` —— 拉一页增量。
   *
   * 谁调：前端同步层定时/回到前台时拉（`src/services/sync.ts` 的 changes），需登录态。
   * 参数：`cursor` 必填字符串（上一页的 `nextCursor`，缺了是 400 不是给全量）；
   *   `limit` 可选，默认 200、服务端再夹到 500（`PAGE_DEFAULT`/`PAGE_MAX`）。
   * 往下流：`sync.validate(cursor,farmId)` 验签并查 `farms.sync_epoch` →
   *   `sync.changes` 读 `change_log` 再按实体回表取 payload（`ENTITY_SOURCE` 白名单 5 张表）。
   * 返回：HTTP 200 `{ok:true,data:{changes,nextCursor,hasMore,serverTime},requestId}`。
   * 失败：缺 cursor/limit 非法 → 400 VALIDATION_FAILED；跨园/epoch 变/游标超 180 天
   *   → 410 SYNC_RESET_REQUIRED（客户端应当整个重新 bootstrap）。
   */
  app.get<{ Querystring: { cursor?: string; limit?: string } }>(
    '/api/v1/sync/changes',
    { preHandler: app.requireAuth },
    async (req: FastifyRequest<{ Querystring: { cursor?: string; limit?: string } }>, reply: FastifyReply) => {
      const farmId = await farmIdOf(req)
      const raw = req.query.cursor
      if (typeof raw !== 'string' || raw.length === 0) {
        // ⚠️ 缺 cursor 是 400 不是"给全量"（规格 04 §5）
        throw new ApiError('VALIDATION_FAILED', {
          message: '缺少同步游标',
          hint: '首次同步请先调 /api/v1/sync/cursor 拿一个起始游标',
        })
      }
      const limit = req.query.limit ? Number(req.query.limit) : PAGE_DEFAULT
      if (!Number.isFinite(limit) || limit < 1) {
        throw new ApiError('VALIDATION_FAILED', { message: 'limit 要是正整数', hint: `最大 ${PAGE_MAX}` })
      }

      // validate 会抛 400 / 410（跨 farm、epoch 变了、太旧）
      const payload = await sync.validate(raw, farmId)
      const page = await sync.changes(farmId, payload, limit)
      return reply.send({ ok: true, data: page, requestId: String(req.id) })
    }
  )
}
