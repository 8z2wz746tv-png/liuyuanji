/**
 * 【演示功能② · 天气与裂果预警】 后端风险计算。
 *
 * 这是"后端按天气做预警"的**权威出口**：天气由后端去 Open-Meteo 取，
 * 规则调用 `@shiliu/contracts` 的 `weatherRisks()`（与端上同一份，不复制）。
 *
 * ⚠️ 后端**不缓存**天气：缓存放端上（演示时要能一键切"有雨/没雨/没拿到"），
 *    这里只负责"取一次、算一次"。
 */
import {
  rainNext48hFromMm,
  weatherRisks,
  type StageId,
  type Weather,
  type WeatherRisk,
} from '@shiliu/contracts'

import { fetchFromOpenMeteo, mapOpenMeteo, type WeatherPayload } from '../weather/service.ts'

export interface RiskInput {
  lat: number
  lon: number
  stage: StageId
  /** 上次灌水是几天前。null = 没有记录（裂果/干旱会返回"判断不了"，不编 0） */
  irrigationDays: number | null
}

export type RiskOutcome =
  | { weather: Weather; risks: WeatherRisk[]; reason: null }
  | { weather: null; risks: WeatherRisk[]; reason: 'upstream_error' | 'bad_response' }

/** 把后端的毫米值翻译成端上规则要的布尔（阈值只有一个家：contracts 的 RAIN_NEXT48H_MM） */
function toWeather(p: WeatherPayload): Weather {
  return { ...p, rainNext48h: rainNext48hFromMm(p.rainNext48hMm) }
}

export class RiskService {
  /** 取天气 → 算八类风险。上游失败时**照样算**（未知项会返回 unknown），并带 reason */
  async evaluate(input: RiskInput, now = Date.now()): Promise<RiskOutcome> {
    const up = await fetchFromOpenMeteo(input.lat, input.lon)
    if (!up.ok) {
      return {
        weather: null,
        risks: weatherRisks(input.stage, { weather: null, lastIrrigationAt: null }, now),
        reason: 'upstream_error',
      }
    }

    const mapped = mapOpenMeteo(up.raw, now)
    if (mapped === null) {
      return {
        weather: null,
        risks: weatherRisks(input.stage, { weather: null, lastIrrigationAt: null }, now),
        reason: 'bad_response',
      }
    }

    const weather = toWeather(mapped)
    const lastIrrigationAt =
      input.irrigationDays === null ? null : now - input.irrigationDays * 86_400_000
    return {
      weather,
      risks: weatherRisks(input.stage, { weather, lastIrrigationAt }, now),
      reason: null,
    }
  }
}
