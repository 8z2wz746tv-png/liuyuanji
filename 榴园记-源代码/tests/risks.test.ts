import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  weatherRisks,
  isRainCode,
  HAIL_CODES,
  SUNBURN_TEMP_C,
  FROST_MIN_C,
  WIND_KMH,
  DROUGHT_DAYS,
  DISEASE_RAIN_DAYS,
  type Conditions,
  type Weather,
  type DayPoint,
  type RiskId,
} from '@/domain/rules'
import type { StageId } from '@/domain/stages'

/**
 * 天气风险的守门测试。
 *
 * 测的是**判据与分档**，不是实现细节：
 *   - 期别不在窗口里的风险不出现（不谈 ≠ 不会发生，只是不预警）；
 *   - 缺哪个字段就说缺哪个，**不降级成低风险**；
 *   - 每条阈值都从常量取，测试里不另抄一份数字。
 */

const NOW = Date.UTC(2026, 9, 20, 12)
const DAY = 86400000

/**
 * 造一天预报：默认晴（code 1）、20/10℃、UV 5。
 * 用例只覆盖自己关心的字段（最低温、天气码），其余走默认值保证"其他条件都不触发"。
 */
function day(p: Partial<DayPoint> = {}): DayPoint {
  return { date: '2026-10-20', maxC: 20, minC: 10, code: 1, uvMax: 5, sunrise: null, sunset: null, ...p }
}

/**
 * 造一份"什么风险都不该报"的天气底板：无雨、不热、风小、三天都是晴天。
 * ⚠️ `weatherCode: 1` 是晴 —— 想造雨日改 `daily[].code`，别改这一处。
 */
function wx(p: Partial<Weather> = {}): Weather {
  return {
    rain24hMm: 0,
    tempMaxC: 20,
    rainNext48h: false,
    tempNowC: 18,
    windKmh: 5,
    hourly: [{ time: '2026-10-20T13:00', tempC: 20, code: 1 }],
    daily: [day(), day(), day()],
    weatherCode: 1,
    ...p,
  }
}

/**
 * 把天气和灌水记录拼成规则层吃的 `Conditions`。
 * @param irrigationDaysAgo 几天前灌过水；传 `null` = 没有灌水记录（不是"今天灌过"）
 */
function cond(weather: Weather | null, irrigationDaysAgo: number | null = 3): Conditions {
  return {
    weather,
    lastIrrigationAt: irrigationDaysAgo === null ? null : NOW - irrigationDaysAgo * DAY,
  }
}

/** 取某条风险；没有就返回 undefined */
function risk(stage: StageId, c: Conditions, id: RiskId) {
  return weatherRisks(stage, c, NOW).find((r) => r.id === id)
}

// 前提：40℃ 极热的一天气。断言挂了 = 萌芽期弹日灼、成熟期弹霜冻这类错位预警
test('期别窗口：不在窗口里的风险根本不出现', () => {
  const c = cond(wx({ tempMaxC: 40 }))
  assert.equal(risk('bud_burst', c, 'sunburn'), undefined, '萌芽期不该谈日灼')
  assert.equal(risk('ripe', c, 'frost'), undefined, '成熟期不该谈霜冻')
  assert.equal(risk('flowering', c, 'drought'), undefined, '开花期不该谈膨大期干旱')
  assert.ok(risk('ripe', c, 'sunburn'), '成熟期要谈日灼')
})

// 三档卡在阈值前后各差 1℃：断言挂了 = 分档边界漂了（农户看到的等级不对）
test('日灼：35℃ 起、38℃ 升为高', () => {
  assert.equal(risk('ripe', cond(wx({ tempMaxC: SUNBURN_TEMP_C - 1 })), 'sunburn')?.level, 'low')
  assert.equal(risk('ripe', cond(wx({ tempMaxC: SUNBURN_TEMP_C })), 'sunburn')?.level, 'medium')
  assert.equal(risk('ripe', cond(wx({ tempMaxC: SUNBURN_TEMP_C + 3 })), 'sunburn')?.level, 'high')
})

// 前提：开花期 + 未来几天的最低温。末一条锁"未来两天取更冷的"，不许只看今天
test('霜冻：高发期按最低温分档', () => {
  assert.equal(risk('flowering', cond(wx({ daily: [day({ minC: FROST_MIN_C + 5 })] })), 'frost')?.level, 'low')
  assert.equal(risk('flowering', cond(wx({ daily: [day({ minC: FROST_MIN_C })] })), 'frost')?.level, 'medium')
  assert.equal(risk('flowering', cond(wx({ daily: [day({ minC: -1 })] })), 'frost')?.level, 'high')
  assert.equal(
    risk('flowering', cond(wx({ daily: [day({ minC: 10 }), day({ minC: -2 })] })), 'frost')?.level,
    'high',
    '后一天更冷也要算进未来两天'
  )
})

// 两个天气码是雨 + 一个晴 → 中；只有一个雨 → 低。断言挂了 = 雨日没累计或阈值被改小
test('连阴雨病害：雨日数达到阈值才报', () => {
  const wet = wx({ daily: [day({ code: 61 }), day({ code: 63 }), day({ code: 3 })] })
  assert.equal(risk('fruit_growth', cond(wet), 'disease_rain')?.level, 'medium')
  const dry = wx({ daily: [day({ code: 61 }), day({ code: 3 }), day({ code: 3 })] })
  assert.equal(risk('fruit_growth', cond(dry), 'disease_rain')?.level, 'low')
  assert.ok(DISEASE_RAIN_DAYS >= 2, '阈值不该低于 2 天')
})

// WMO 96/99 既是雷暴也是冰雹：断错这一条，暴雨与冰雹两条判据会一起歪
test('天气码：96/99 算雨日，冰雹码在名单里', () => {
  assert.equal(isRainCode(96), true)
  assert.equal(isRainCode(99), true)
  assert.equal(isRainCode(0), false, '晴不算雨日')
  assert.equal(isRainCode(null), false)
  assert.deepEqual([...HAIL_CODES].sort(), [96, 99])
})

// 前提：未来逐小时里只有一小时是 96。断言挂了 = 冰雹漏报，或没冰雹也报高
test('冰雹：预报出现 96/99 就报高', () => {
  const hail = wx({ hourly: [{ time: '2026-10-20T15:00', tempC: 25, code: 96 }] })
  assert.equal(risk('ripe', cond(hail), 'hail')?.level, 'high')
  assert.equal(risk('ripe', cond(wx()), 'hail')?.level, 'low')
})

// 阈值前后各差 1：断言挂了 = 风速分档边界错了
test('大风：39 km/h 起报中', () => {
  assert.equal(risk('ripe', cond(wx({ windKmh: WIND_KMH - 1 })), 'wind')?.level, 'low')
  assert.equal(risk('ripe', cond(wx({ windKmh: WIND_KMH })), 'wind')?.level, 'medium')
})

// 三个前提：久没灌 + 没雨 → 中；久没灌但刚下雨 → 低。断言挂了 = 忘了看当天降水
test('干旱：久了没灌水且当天没雨', () => {
  assert.equal(
    risk('fruit_growth', cond(wx({ rain24hMm: 0 }), DROUGHT_DAYS + 1), 'drought')?.level,
    'medium'
  )
  assert.equal(
    risk('fruit_growth', cond(wx({ rain24hMm: 0 }), DROUGHT_DAYS - 1), 'drought')?.level,
    'low'
  )
  assert.equal(
    risk('fruit_growth', cond(wx({ rain24hMm: 5 }), DROUGHT_DAYS + 1), 'drought')?.level,
    'low',
    '下过雨就不算干旱'
  )
})

// 这是**诚实性**守门：缺天气/缺单个字段/缺灌水记录都必须是 unknown + 说明缺什么
test('缺数据：说清缺什么，绝不降级成低风险', () => {
  const r = weatherRisks('ripe', cond(null), NOW)
  assert.ok(r.length > 0, '天气没拿到也要返回条目')
  for (const x of r) {
    assert.equal(x.level, 'unknown', `${x.id} 缺天气时必须是 unknown`)
    assert.ok(x.reasons[0].includes('缺'), `${x.id} 的说明要写清缺什么`)
  }
  // 单字段缺失
  assert.equal(risk('ripe', cond(wx({ tempMaxC: null })), 'sunburn')?.level, 'unknown')
  assert.equal(risk('ripe', cond(wx({ windKmh: null })), 'wind')?.level, 'unknown')
  assert.equal(risk('fruit_growth', cond(wx(), null), 'drought')?.level, 'unknown', '没有灌水记录时不能说低风险')
})

// 裂果原来单独算，后来并进 weatherRisks：断言挂了 = 合并时把它弄丢或改错了判据
test('裂果仍在同一个列表里，且沿用原判据', () => {
  const c = cond(wx({ rainNext48h: true }), 6)
  const r = risk('fruit_growth', c, 'crack')
  assert.ok(r, '裂果要出现在 weatherRisks 里')
  assert.equal(r?.level, 'high')
})
