/**
 * 【演示功能② · 天气与裂果预警】 `GET /api/v1/risk`。
 *
 * ⚠️ 和 `/weather` 一样**无鉴权**：天气是公开数据，这个接口只做"天气 + 期别 + 灌水天数
 *    → 风险列表"，不读任何账号数据，所以也不该要求登录。
 *
 * ⚠️ 查询参数一律**收字符串再自己解析**：项目的 Fastify/Ajv 是 `coerceTypes:false`
 *    （见 weather/routes.ts 的说明），`Type.Number()` 会把合法的 `lat=34.37` 判成 400。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'

import { STAGE_IDS } from '@shiliu/contracts'

import { ApiError } from '../../plugins/errors.ts'
import type { RiskService } from './service.ts'

export interface RiskRoutesDeps {
  risk: RiskService
}

const COORD = '^-?\\d{1,3}(\\.\\d+)?$'

interface RiskQuery {
  lat: string
  lon: string
  stage: string
  irrigationDays?: string
}

export async function registerRiskRoutes(app: FastifyInstance, deps: RiskRoutesDeps): Promise<void> {
  app.get<{ Querystring: RiskQuery }>(
    '/api/v1/risk',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['lat', 'lon', 'stage'],
          additionalProperties: false,
          properties: {
            lat: { type: 'string', pattern: COORD },
            lon: { type: 'string', pattern: COORD },
            stage: { type: 'string', enum: STAGE_IDS as unknown as string[] },
            irrigationDays: { type: 'string', pattern: '^\\d{1,3}$' },
          },
        },
      },
    },
    async (req: FastifyRequest<{ Querystring: RiskQuery }>) => {
      const lat = Number(req.query.lat)
      const lon = Number(req.query.lon)
      if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
        throw new ApiError('VALIDATION_FAILED', { message: '纬度超出范围', hint: '-90 到 90' })
      }
      if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
        throw new ApiError('VALIDATION_FAILED', { message: '经度超出范围', hint: '-180 到 180' })
      }
      const stage = req.query.stage
      if (!STAGE_IDS.includes(stage as never)) {
        throw new ApiError('VALIDATION_FAILED', { message: `不认识的期别「${stage}」` })
      }
      const irrigationDays =
        req.query.irrigationDays === undefined ? null : Number(req.query.irrigationDays)

      const outcome = await deps.risk.evaluate({
        lat,
        lon,
        stage: stage as never,
        irrigationDays,
      })
      return { ok: true, data: outcome }
    }
  )
}
