/**
 * 【演示功能② · 天气与裂果预警】 天气接口。**无鉴权** —— 天气是公开数据，不含任何账号信息。
 *
 * ⚠️ **失败不用 HTTP 错误码表达**：
 *    "上游挂了"和"请求本身有问题"是两件事。上游挂了要给前端一个
 *    **可读的原因**（`reason`），让界面说"天气服务没响应"，
 *    而不是让整个页面变成 500。
 *    ⚠️ 但**参数不合法**仍然用 400 —— 那是调用方写错了，不是上游的问题。
 */
import { Type, type Static } from '@sinclair/typebox'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { ApiError } from '../../plugins/errors.ts'

import { fetchArchiveDay, fetchFromOpenMeteo, mapArchiveDay, mapOpenMeteo } from './service.ts'

/**
 * ⚠️ **query 里收到的一律是字符串，别写 `Type.Number()`**。
 *
 *    Fastify 的 Ajv 配置是 `coerceTypes: false`（**有意的** ——
 *    防止 `lat=abc` 被悄悄转成 NaN 之后一路带到上游）。
 *    所以 `Type.Number()` 会把合法的 `lat=34.37` 判成
 *    「must be number」→ 400，**看着像参数写错了，其实是 schema 写错了**。
 *    （实测：`/api/v1/weather?lat=34.37` 返回 400）
 *
 *    ⚠️ 项目里其它接口也**都收字符串再自己解析**（`limit?: string` 那些）——
 *       这里跟它们保持一条路，别为了少写两行去开 coerceTypes。
 */
const Query = Type.Object({
  /** ⚠️ 只收数字样式的字符串，`abc` / 空串在这一层就拦掉 */
  lat: Type.String({ pattern: '^-?\\d{1,3}(\\.\\d+)?$' }),
  lon: Type.String({ pattern: '^-?\\d{1,3}(\\.\\d+)?$' }),
})

/**
 * 解析并**校验范围**。
 * ⚠️ 范围不能省：上游对越界坐标会返回别的形状，
 *    不拦的话前端拿到的是 `bad_response`（"数据读不懂"），
 *    而真正的原因是**坐标就不对**，排查会绕远路。
 */
function parseCoord(raw: string, min: number, max: number, name: string): number {
  const v = Number(raw)
  if (!Number.isFinite(v) || v < min || v > max) {
    throw new ApiError('VALIDATION_FAILED', {
      message: `${name} 超出范围`,
      hint: `${name} 要在 ${min} 到 ${max} 之间`,
    })
  }
  return v
}

/**
 * 挂两条天气路由。由 `app.ts` 的 `buildApp()` 调用（在农事路由段，**无鉴权**）。
 *
 * @param app Fastify 实例；这里不用任何依赖，天气是公开数据、不落库
 * @returns 无，只挂路由
 * @sideEffect 无；每次请求向 Open-Meteo 发一次 HTTP（不缓存）
 */
export async function registerWeatherRoutes(app: FastifyInstance): Promise<void> {
  /**
   * `GET /api/v1/weather?lat=…&lon=…` —— 实时天气 + 未来预报。
   *
   * 谁调：农户端天气页/首页天气卡（`src/services/weather.ts`），**不需要登录**。
   * 参数：`lat`/`lon` 都是**数字样式的字符串**（schema 正则挡掉 `abc`），
   *   进来后再 `parseCoord` 校验 -90..90 / -180..180，越界抛 400 VALIDATION_FAILED。
   * 往下流：`fetchFromOpenMeteo(lat,lon)` 打 Open-Meteo → `mapOpenMeteo(raw, Date.now())`。
   * 返回：HTTP 200 `{ok:true,data:{weather,reason,detail?}}`。
   *   上游挂了 → `weather:null, reason:'upstream_error'`；形状读不懂 → `reason:'bad_response'`。
   *   **不返回 5xx**：天气拿不到不该让整页变成错误页（缺值 ≠ 没雨）。
   */
  app.get<{ Querystring: Static<typeof Query> }>(
    '/api/v1/weather',
    { schema: { querystring: Query } },
    async (req: FastifyRequest<{ Querystring: Static<typeof Query> }>, reply: FastifyReply) => {
      // ⚠️ 字符串→数字在这里转（见 `Query` 的说明），越界会抛 VALIDATION_FAILED
      const lat = parseCoord(req.query.lat, -90, 90, '纬度')
      const lon = parseCoord(req.query.lon, -180, 180, '经度')
      const up = await fetchFromOpenMeteo(lat, lon)
      if (!up.ok) {
        // ⚠️ `weather: null` + 原因 —— 前端据此显示"天气未知"，
        //    **不许当成"没雨"**（缺值和否定是两件事）
        req.log.warn({ detail: up.detail, lat, lon }, '天气上游没响应')
        return reply.send({
          ok: true,
          data: { weather: null, reason: 'upstream_error', detail: up.detail },
        })
      }
      const mapped = mapOpenMeteo(up.raw, Date.now())
      if (mapped === null) {
        // ⚠️ 形状读不懂跟"上游挂了"要分开报 —— 一个改上游配置、一个改映射代码
        return reply.send({ ok: true, data: { weather: null, reason: 'bad_response' } })
      }
      return reply.send({ ok: true, data: { weather: mapped, reason: null } })
    }
  )

  /**
   * 历史某一天的天气 + 那天规则会算出的风险。
   *
   * 用途：天气页「回看」。农户会问"上周下没下雨"，而且复盘时能看
   * "那天系统判了什么"——这比只有一个未来预报更像真实产品。
   *
   * ⚠️ **不带鉴权**（跟实时天气一致，都是公开气象数据）。
   * ⚠️ **只回天气本身**；"那天的裂果/干旱"要当时的灌水记录，历史不可还原，
   *    所以前端不拿历史数据去算这两条（宁可少算，也不编）。
   */
  /**
   * `GET /api/v1/weather/history?lat=…&lon=…&date=YYYY-MM-DD` —— 回看某一天的天气。
   *
   * 谁调：天气页「回看」入口（前端 `src/services/weather.ts`），同样**不需要登录**。
   * 参数：`lat`/`lon` 数字样式的字符串（同上校验），`date` 要 `YYYY-MM-DD` 且**不能是未来**
   *   （未到日期 → 400 VALIDATION_FAILED）。
   * 往下流：`fetchArchiveDay(lat,lon,date)` 打档案接口 → `mapArchiveDay(raw,date)`。
   * 返回形状与实时那条一致：`{ok:true,data:{weather,reason}}`；只回天气本身，
   *   不含当时的裂果/干旱判断（那要历史灌水记录，不可还原，宁可少算不编）。
   */
  app.get<{ Querystring: { lat: string; lon: string; date: string } }>(
    '/api/v1/weather/history',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['lat', 'lon', 'date'],
          properties: {
            lat: { type: 'string', pattern: '^-?\\d{1,3}(\\.\\d+)?$' },
            lon: { type: 'string', pattern: '^-?\\d{1,3}(\\.\\d+)?$' },
            date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          },
        },
      },
    },
    async (req, reply) => {
      const lat = parseCoord(req.query.lat, -90, 90, '纬度')
      const lon = parseCoord(req.query.lon, -180, 180, '经度')
      const date = req.query.date
      const today = new Date().toISOString().slice(0, 10)
      if (date > today) {
        throw new ApiError('VALIDATION_FAILED', {
          message: '还没到的日期查不了历史',
          hint: '选今天或以前的日期',
        })
      }
      const up = await fetchArchiveDay(lat, lon, date)
      if (!up.ok) {
        req.log.warn({ detail: up.detail, lat, lon, date }, '历史天气上游没响应')
        return reply.send({ ok: true, data: { weather: null, reason: 'upstream_error', detail: up.detail } })
      }
      const mapped = mapArchiveDay(up.raw, date)
      if (mapped === null) {
        return reply.send({ ok: true, data: { weather: null, reason: 'bad_response' } })
      }
      return reply.send({ ok: true, data: { weather: mapped, reason: null } })
    }
  )
}
