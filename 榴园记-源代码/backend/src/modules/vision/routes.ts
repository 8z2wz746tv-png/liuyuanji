/**
 * 【演示功能① · 拍照识别】 识别接口。**只有一条**：`POST /api/v1/vision/identify`。
 *
 * ⚠️ 参数是 `mediaId` 而不是重新传一份图：拍照页已经把照片传到 `media` 表了，
 *    再传一遍既浪费流量，又可能出现"识别的图跟存的图不是同一张"。
 *
 * ⚠️ 失败（没认出树 / 置信度低 / 推理挂了）**也返回 HTTP 200 + `data.ok=false`**：
 *    这是"能力给不出结论"，不是接口报错。前端拿 `code` 去查 `FAILURE_COPY` 出中文，
 *    中文文案**只有前端一份**，这里不复制话术。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { ApiError } from '../../plugins/errors.ts'
import { authOf } from '../../plugins/auth-guard.ts'
import type { VisionService, VisionResult } from './service.ts'

export interface VisionRoutesDeps {
  vision: VisionService
  /** 当前账号的果园 id */
  farmOf: (userId: string) => Promise<string | null>
}

export async function registerVisionRoutes(app: FastifyInstance, deps: VisionRoutesDeps): Promise<void> {
  app.post<{ Body: { mediaId: string; mode: 'tree' | 'close' } }>(
    '/api/v1/vision/identify',
    {
      schema: {
        body: {
          type: 'object',
          required: ['mediaId', 'mode'],
          additionalProperties: false,
          properties: {
            mediaId: { type: 'string', format: 'uuid' },
            mode: { type: 'string', enum: ['tree', 'close'] },
          },
        },
      },
      preHandler: app.requireAuth,
    },
    async (
      req: FastifyRequest<{ Body: { mediaId: string; mode: 'tree' | 'close' } }>,
      reply: FastifyReply
    ) => {
      const auth = authOf(req)
      const farmId = await deps.farmOf(auth.userId)
      if (farmId === null) throw new ApiError('FORBIDDEN', { message: '这个账号还没有果园' })

      const outcome: VisionResult = await deps.vision.identify({ farmId }, req.body)
      return reply.send({ ok: true, data: outcome, requestId: String(req.id) })
    }
  )

  /**
   * 模型在不在。给部署/自检用。
   *
   * ⚠️ 不查数据库、不查权限：它回答的是"这台机器能不能识别"，
   *    缺模型时要能立刻看出来（否则第一次识别才炸，现场很尴尬）。
   */
  app.get('/api/v1/vision/health', async (_req: FastifyRequest, reply: FastifyReply) => {
    const r = deps.vision.modelsPresent()
    return reply.send({
      ok: true,
      data: { ready: r.ok, missing: r.missing },
      requestId: String(reply.request.id),
    })
  })
}
