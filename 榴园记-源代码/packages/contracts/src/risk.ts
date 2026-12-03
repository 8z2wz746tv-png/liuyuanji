/**
 * 天气风险规则：期别 × 天气 × 农事记录 → 八类致灾因素（含裂果）。
 *
 * 这是**唯一出处**：前端页面、后端接口、demo 脚本都调这里的函数。
 *   - 缺值给 null，不编 0。"没查到"和"没有"是两件事。
 *   - 没算就不能说。算不出来必须返回 unknown，不许降级成"低风险"。
 *
 * ⚠️ 阈值是公开农技资料整理值，不是本站实测；改之前先问农技站。
 */
import type { AdviceRiskId } from './advice.ts'
import type { StageId } from './stages.ts'

export interface Observation {
  stage: StageId
  observedAt: number
  /** 置信度 0~1。人工指定的没有置信度，给 null */
  confidence: number | null
  /** model = 模型判的；manual = 农户自己选的，永不进评测集 */
  source: 'model' | 'manual'
  /**
   * 这条期别是**从别的片区/单株**取来的（当前作用域没拍过）。
   * ⚠️ 界面要据此说明来源，不能让人以为"这块地刚拍过"。
   */
  fromOtherScope?: boolean
}

/** 一个小时的预报 */
export interface HourPoint {
  /** ISO 时间，如 2026-10-13T15:00 */
  time: string
  tempC: number | null
  code: number | null
}

/** 一天的预报 */
export interface DayPoint {
  /** YYYY-MM-DD */
  date: string
  maxC: number | null
  minC: number | null
  code: number | null
  /** 紫外线指数上限。**上游没有这一项时给 null，不编 0** —— 0 是"没有紫外线"，那是另一个意思 */
  uvMax: number | null
  /**
   * 日出 / 日落（上游给的本地时间，如 `2026-10-15T06:42`）。
   *
   * ⚠️ **天气插画分白天版和夜晚版**，判据就是这两个时刻。
   *    ⚠️ 别拿固定钟点（6:00–19:00）顶替：本地日出 6 月约 5:30、12 月约 7:40，
   *       差两小时以上，换季时会把"天没亮"画成大太阳。
   * ⚠️ 拿不到就是 `null` —— 这时**按"白天"画**（宁可保守，也不编一个时刻）。
   */
  sunrise: string | null
  sunset: string | null
}

export interface Weather {
  rain24hMm: number | null
  tempMaxC: number | null
  /** 未来 48 小时会不会下雨。null = 没拿到，**不等于"不会下"** */
  rainNext48h: boolean | null
  /**
   * **当前**气温（℃）。null = 上游没给。
   * ⚠️ 跟 `tempMaxC`（当日最高）**不是一回事**：界面头部显示"现在多少度"用这个，
   * 裂果规则判断高温胁迫用 `tempMaxC`。
   */
  tempNowC: number | null
  /** 当前风速（km/h）。null = 上游没给 */
  windKmh: number | null
  /**
   * 逐小时预报（未来 24 条）。**上游没给就是空数组，不是 null** ——
   * 数组有"空"这个状态，不需要再用一个 null 表达"没有"。
   */
  hourly: HourPoint[]
  /** 未来 7 天 */
  daily: DayPoint[]
  /**
   * WMO 天气代码（Open-Meteo 的 `weather_code`）。
   *
   * ⚠️ null = 上游没给这一项。**不许当成"晴"** ——
   * 之前界面上那个太阳/雨图标是从 `rainNext48h` 推出来的，
   * 结果"阴天"和"晴天"长得一模一样。见 docs/交互整改计划.md §9.1。
   */
  weatherCode: number | null
}

export interface Conditions {
  /** null = 没拿到天气（无网 / 还没接天气源）。**不许当成"没雨"** */
  weather: Weather | null
  /** null = 没记录灌水。**不许当成"从没灌过"或"刚灌过"** */
  lastIrrigationAt: number | null
}

export const NO_CONDITIONS: Conditions = { weather: null, lastIrrigationAt: null }

/* ───────────────────────── 期别新鲜度 ───────────────────────── */

/**
 * 期别有效期（天）。
 *
 * ⚠️ **现在没有值，也不许编。** 本地各期哪天开始没人知道，只能等 M1 采集记录
 * 算出来（docs/需求.md §4 第 5、6 条）。在它变成数字之前，freshness() 一律
 * 返回 state='unknown'，界面上只能说"上次观察"，**不准出现"当前"这个词**
 * （docs/前端设计.md §3.4）。
 */
export const STAGE_VALIDITY_DAYS: number | null = null

export type FreshnessState = 'current' | 'unknown'

export interface Freshness {
  days: number
  state: FreshnessState
  /** 给农户看的一句话 */
  label: string
}

export function freshness(o: Observation, now: number): Freshness {
  const days = Math.max(0, Math.floor((now - o.observedAt) / 86400000))
  if (STAGE_VALIDITY_DAYS === null) {
    return { days, state: 'unknown', label: `上次观察 · ${days} 天前` }
  }
  const stale = days > STAGE_VALIDITY_DAYS
  return {
    days,
    state: stale ? 'unknown' : 'current',
    label: stale ? `上次观察 · ${days} 天前` : '当前期别',
  }
}

/* ───────────────────────── 裂果风险 ───────────────────────── */

export type RiskLevel = 'low' | 'medium' | 'high' | 'unknown'

export interface Risk {
  level: RiskLevel
  /** 为什么是这个结论。unknown 也必须给出原因，不许空着 */
  reasons: string[]
}

/** 裂果高发的期别。其他期不算，但不算 ≠ 不会裂，只是不预警 */
const CRACK_PRONE: StageId[] = ['fruit_growth', 'coloring', 'ripe']

export function daysSinceIrrigation(c: Conditions, now: number): number | null {
  if (c.lastIrrigationAt === null) return null
  return Math.max(0, Math.floor((now - c.lastIrrigationAt) / 86400000))
}

export function crackRisk(stage: StageId, c: Conditions, now: number): Risk {
  if (!CRACK_PRONE.includes(stage)) {
    return { level: 'low', reasons: ['现在这个期不是裂果高发期'] }
  }

  // 缺什么就说什么，绝不拿默认值顶
  const missing: string[] = []
  if (!c.weather || c.weather.rainNext48h === null) missing.push('未来天气')
  if (c.lastIrrigationAt === null) missing.push('灌水记录')
  if (missing.length > 0) {
    return {
      level: 'unknown',
      reasons: [`缺${missing.join('和')}，判断不了`, '把这两样补上再给你结论'],
    }
  }

  const days = daysSinceIrrigation(c, now) as number
  const willRain = c.weather!.rainNext48h === true

  if (willRain && days >= 5) {
    return { level: 'high', reasons: ['久旱之后要下雨，这是最容易裂的时候', `上次灌水是 ${days} 天前`] }
  }
  if (willRain) {
    return { level: 'medium', reasons: ['未来两天有雨，注意排水', `上次灌水是 ${days} 天前`] }
  }
  if (days >= 10) {
    return { level: 'medium', reasons: [`已经 ${days} 天没灌水`, '再浇的时候别一次浇太多'] }
  }
  return { level: 'low', reasons: ['水分情况看不出明显风险'] }
}

/* ───────────────────────── 其它天气风险 ───────────────────────── */

/**
 * 除裂果之外的天气致灾因素。
 *
 * ⚠️ 阈值都是**公开农技资料整理值，不是本站实测**（和站里那 3 条观测一样要标"参考"）。
 *    改动前先确认农技站口径，别当场拍数字。
 */
// ⚠️ 词表唯一出处是 contracts 的 `ADVICE_RISK_IDS`（后端库约束也用它）
export type RiskId = AdviceRiskId

export interface WeatherRisk {
  id: RiskId
  name: string
  level: RiskLevel
  reasons: string[]
}

/** 日灼起点。果实表面温度比气温高一截，35℃ 起向阳面开始灼伤 */
export const SUNBURN_TEMP_C = 35
/** 霜冻风险的最低气温。花期 2℃ 以下就要防，0℃ 以下基本必损 */
export const FROST_MIN_C = 2
/** 大风阈值 39 km/h ≈ 6 级（果重最大时最容易落果折枝） */
export const WIND_KMH = 39
/** 干旱：这么久没灌水且近期无降水，膨大受阻 */
export const DROUGHT_DAYS = 14
/** 未来 3 天里雨日达到这个数，按连阴雨病害流行算 */
export const DISEASE_RAIN_DAYS = 2
/** WMO 天气码：96 雷暴伴小冰雹 / 99 雷暴伴大冰雹 */
export const HAIL_CODES: readonly number[] = [96, 99]

/** 这个 WMO 码算不算"下雨"（不含雪）。用来数雨日 */
export function isRainCode(code: number | null): boolean {
  if (code === null) return false
  return (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || (code >= 95 && code <= 99)
}

/** 期别窗口。不在窗口里的风险不谈（不谈 ≠ 不会发生，只是不预警） */
const RISK_STAGES: Record<RiskId, StageId[]> = {
  crack: ['fruit_growth', 'coloring', 'ripe'],
  sunburn: ['fruit_growth', 'coloring', 'ripe'],
  frost: ['bud_burst', 'squaring', 'flowering', 'fruit_set'],
  disease_rain: ['fruit_set', 'fruit_growth', 'coloring'],
  bloom_rain: ['flowering'],
  wind: ['coloring', 'ripe'],
  drought: ['fruit_set', 'fruit_growth'],
  hail: ['fruit_growth', 'coloring', 'ripe'],
}

/** 缺数据时的统一说法：**说清缺什么**，不降级成"低风险" */
function need(keys: string[]): WeatherRisk['reasons'] {
  return [`缺${keys.join('、')}，判断不了`]
}

/**
 * 算全部天气风险。**返回数组里包含 unknown**，由调用方决定显不显示
 * （首页横幅按用户要求只显示 high/medium，unknown 不打扰）。
 *
 * ⚠️ 裂果仍走 `crackRisk()`（唯一出处），这里只是把它并进同一个列表。
 */
export function weatherRisks(stage: StageId, c: Conditions, now: number): WeatherRisk[] {
  const out: WeatherRisk[] = []
  const w = c.weather

  const push = (id: RiskId, name: string, level: RiskLevel, reasons: string[]) => {
    out.push({ id, name, level, reasons })
  }
  const applies = (id: RiskId) => RISK_STAGES[id].includes(stage)

  // ① 裂果：沿用原规则，不在这里重写判据
  if (applies('crack')) {
    const r = crackRisk(stage, c, now)
    push('crack', '裂果', r.level, r.reasons)
  }

  if (w === null) {
    // 天气没拿到：除了裂果（它自己已返回 unknown），其余全按 unknown 记一次
    for (const id of ['sunburn', 'frost', 'disease_rain', 'bloom_rain', 'wind', 'drought', 'hail'] as RiskId[]) {
      if (applies(id)) push(id, RISK_NAME[id], 'unknown', need(['天气']))
    }
    return out
  }

  const days = w.daily ?? []
  const hours = w.hourly ?? []

  // ② 日灼：高温 + 强紫外
  if (applies('sunburn')) {
    if (w.tempMaxC === null) push('sunburn', RISK_NAME.sunburn, 'unknown', need(['当日最高温']))
    else if (w.tempMaxC >= SUNBURN_TEMP_C) {
      const uv = days[0]?.uvMax ?? null
      push(
        'sunburn',
        RISK_NAME.sunburn,
        w.tempMaxC >= SUNBURN_TEMP_C + 3 ? 'high' : 'medium',
        [
          `今天最高 ${w.tempMaxC}℃，向阳面的果子容易被灼伤`,
          uv === null ? '紫外线指数没拿到' : `紫外线指数上限 ${uv}`,
        ]
      )
    } else push('sunburn', RISK_NAME.sunburn, 'low', [`最高温 ${w.tempMaxC}℃，不到灼伤线`])
  }

  // ③ 霜冻：未来两天最低温
  if (applies('frost')) {
    const mins = days.slice(0, 2).map((d) => d.minC).filter((x): x is number => x !== null)
    if (mins.length === 0) push('frost', RISK_NAME.frost, 'unknown', need(['最低温']))
    else {
      const min = Math.min(...mins)
      if (min <= 0) {
        push('frost', RISK_NAME.frost, 'high', [`未来两天最低 ${min}℃，已经到冻害程度`])
      } else if (min <= FROST_MIN_C) {
        push('frost', RISK_NAME.frost, 'medium', [`未来两天最低 ${min}℃，注意防霜`])
      } else push('frost', RISK_NAME.frost, 'low', [`未来两天最低 ${min}℃，没有霜冻风险`])
    }
  }

  // ④ 连阴雨病害：未来 3 天雨日
  if (applies('disease_rain')) {
    const next3 = days.slice(0, 3)
    if (next3.length === 0) push('disease_rain', RISK_NAME.disease_rain, 'unknown', need(['逐日预报']))
    else {
      const rainDays = next3.filter((d) => isRainCode(d.code)).length
      if (rainDays >= DISEASE_RAIN_DAYS) {
        push('disease_rain', RISK_NAME.disease_rain, 'medium', [
          `未来三天有 ${rainDays} 天雨`,
          '高温高湿时干腐病、炭疽病容易流行',
        ])
      } else push('disease_rain', RISK_NAME.disease_rain, 'low', ['未来三天雨天不多'])
    }
  }

  // ⑤ 花期降雨：影响授粉坐果
  if (applies('bloom_rain')) {
    if (w.rain24hMm === null && w.rainNext48h === null) {
      push('bloom_rain', RISK_NAME.bloom_rain, 'unknown', need(['降水']))
    } else if ((w.rain24hMm ?? 0) > 0 || w.rainNext48h === true) {
      push('bloom_rain', RISK_NAME.bloom_rain, 'medium', [
        '花期遇雨会影响授粉',
        '雨停后趁晴检查坐果情况',
      ])
    } else push('bloom_rain', RISK_NAME.bloom_rain, 'low', ['花期没有降雨'])
  }

  // ⑥ 大风：落果折枝
  if (applies('wind')) {
    if (w.windKmh === null) push('wind', RISK_NAME.wind, 'unknown', need(['风速']))
    else if (w.windKmh >= WIND_KMH) {
      push('wind', RISK_NAME.wind, 'medium', [`当前风速 ${Math.round(w.windKmh)} km/h`, '风大时果重容易落果折枝'])
    } else push('wind', RISK_NAME.wind, 'low', ['风力不大'])
  }

  // ⑦ 干旱：膨大期长时间没灌水且近期无雨
  if (applies('drought')) {
    const last = c.lastIrrigationAt
    if (last === null || w.rain24hMm === null) {
      push('drought', RISK_NAME.drought, 'unknown', need([...new Set([last === null ? '灌水记录' : '', w.rain24hMm === null ? '降水' : ''])].filter(Boolean)))
    } else {
      const d = Math.max(0, Math.floor((now - last) / 86400000))
      if (d >= DROUGHT_DAYS && w.rain24hMm === 0) {
        push('drought', RISK_NAME.drought, 'medium', [`已经 ${d} 天没灌水，近期也没下雨`, '膨大期缺水会直接影响果个'])
      } else push('drought', RISK_NAME.drought, 'low', ['水分状况看不出明显风险'])
    }
  }

  // ⑧ 冰雹：WMO 96/99（雷暴伴冰雹）
  if (applies('hail')) {
    const hazy = [...days.slice(0, 2).map((d) => d.code), ...hours.map((h) => h.code)]
    const hasCode = hazy.some((x) => x !== null)
    if (!hasCode) push('hail', RISK_NAME.hail, 'unknown', need(['天气码']))
    else if (hazy.some((x) => x !== null && HAIL_CODES.includes(x))) {
      push('hail', RISK_NAME.hail, 'high', ['预报有雷暴伴冰雹', '冰雹会直接打伤果子，来不及防也要先知道'])
    } else push('hail', RISK_NAME.hail, 'low', ['预报里没有冰雹'])
  }

  return out
}

const RISK_NAME: Record<RiskId, string> = {
  crack: '裂果',
  sunburn: '日灼',
  frost: '霜冻',
  disease_rain: '连阴雨病害',
  bloom_rain: '花期降雨',
  wind: '大风落果',
  drought: '干旱',
  hail: '冰雹',
}

/* ───────────────────────── 天气阈值 ───────────────────────── */

/**
 * 未来 48 小时累计降水达到多少毫米，才算"要下雨"。
 *
 * ⚠️ **1mm 是草案值，没有依据**——这是气象口径，不是能拍脑袋定的。
 * 前端、后端都从这里取，**只此一处**（后端不许自己再写一个 1）。
 * 等有田间反馈或者问了农技站再调。
 */
export const RAIN_NEXT48H_MM = 1.0

/**
 * 降水总量 → "会不会下雨"。
 * **mm 给 null 就返回 null**，不许把"没拿到"折成 false（docs/AGENTS.md 第三节）。
 */
export function rainNext48hFromMm(mm: number | null): boolean | null {
  if (mm === null || !Number.isFinite(mm)) return null
  return mm >= RAIN_NEXT48H_MM
}
