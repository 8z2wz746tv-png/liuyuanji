/**
 * 天气映射（`mapOpenMeteo`）。
 *
 * ⚠️ **这份映射的核心不是"算对"，是"缺值不编"**：
 *    `docs/AGENTS.md` 第三节 —— "没拿到"和"是 0"是两件事。
 *    填 0 会让裂果预警把**旱天**算成雨天（那份规则读 `rainNext48h`）。
 *    所以下面的用例一半在测 null 的处理。
 *
 * ⚠️ 纯函数，不联网 —— 给一段假的 Open-Meteo 响应就能测。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { mapOpenMeteo } from '../../src/modules/weather/service.ts'

/** 一份**形状正确**的上游响应（按真实字段拼的，见 service 里的 URL） */
function upstream(over: Record<string, unknown> = {}): Record<string, unknown> {
  // 造 72 小时逐小时数据，好让"未来 48 小时"能算全
  const times: string[] = []
  const precip: number[] = []
  const temp: number[] = []
  const code: number[] = []
  for (let h = 0; h < 72; h += 1) {
    const d = new Date(Date.UTC(2026, 9, 13, h))
    const p = (n: number) => String(n).padStart(2, '0')
    times.push(`${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:00`)
    precip.push(1)     // 每小时 1mm
    temp.push(20 + h % 5)
    code.push(3)
  }
  return {
    utc_offset_seconds: 0,
    current: { weather_code: 3, temperature_2m: 17.9, wind_speed_10m: 6.8 },
    hourly: { time: times, precipitation: precip, temperature_2m: temp, weather_code: code },
    daily: {
      time: ['2026-10-13', '2026-10-14'],
      temperature_2m_max: [24.2, 23.0],
      temperature_2m_min: [15.1, 15.0],
      weather_code: [3, 61],
      uv_index_max: [5.5, 4.0],
      precipitation_sum: [0, 3],
      sunrise: ['2026-10-13T06:42', '2026-10-14T06:43'],
      sunset: ['2026-10-13T18:14', '2026-10-14T18:13'],
    },
    ...over,
  }
}

/** 2026-10-13T06:30Z —— 落在造出来的逐小时数据里 */
const NOW = Date.UTC(2026, 9, 13, 6, 30)

// 正向基线：字段一一对上。断言挂了 = 映射挪错了字段（比如 maxC 取了 min）
test('形状正确时：当前值 / 逐小时 / 逐日都对上', () => {
  const w = mapOpenMeteo(upstream(), NOW)
  assert.ok(w, '不该返回 null')
  assert.equal(w.tempNowC, 17.9)
  assert.equal(w.windKmh, 6.8)
  assert.equal(w.weatherCode, 3)
  // 索引落在 06:00，往后 24 小时 → 24mm；48 小时 → 48mm
  assert.equal(w.rain24hMm, 24)
  assert.equal(w.rainNext48hMm, 48)
  assert.equal(w.hourly.length, 24, '逐小时给 24 条')
  assert.equal(w.hourly[0]!.time, '2026-10-13T06:00')
  assert.equal(w.daily.length, 2)
  assert.equal(w.daily[0]!.uvMax, 5.5)
})

// 前提：把 72 小时砍到 36 小时。断言挂了 = 拿剩余时段的降水冒充 48 小时总量
test('⚠️ 逐小时不够 48 小时 → rainNext48hMm 给 null，**不拿"到末尾"冒充 48 小时**', () => {
  const u = upstream()
  const h = u.hourly as Record<string, unknown>
  // 只留到 06:00 之后 30 小时
  const keep = 6 + 30
  for (const k of ['time', 'precipitation', 'temperature_2m', 'weather_code']) {
    ;(h[k] as unknown[]).length = keep
  }
  const w = mapOpenMeteo(u, NOW)
  assert.ok(w)
  assert.equal(w.rainNext48hMm, null, '不够 48 小时必须给 null')
  assert.equal(w.rain24hMm, 24, '24 小时是够的，照常给')
})

// 断言挂了 = 缺字段被填成 0，界面上会显示"当天没有紫外线"（假结论）
test('⚠️ 紫外线字段整个不在 → 每天给 null，**不编 0**（0 是"真的没有紫外线"）', () => {
  const u = upstream()
  delete (u.daily as Record<string, unknown>).uv_index_max
  const w = mapOpenMeteo(u, NOW)
  assert.ok(w)
  assert.equal(w.daily.length, 2, '别因为缺一项就把整段丢掉')
  assert.equal(w.daily[0]!.uvMax, null)
  assert.equal(w.daily[0]!.maxC, 24.2, '其它项照常给')
})

// 时区是唯一"必须整段拒"的字段：缺了就算不出当前整点，只能返回 null
test('⚠️ 缺 utc_offset_seconds → 整个映射返回 null（算不出"当前整点"，不要瞎猜）', () => {
  const u = upstream()
  delete u.utc_offset_seconds
  assert.equal(mapOpenMeteo(u, NOW), null)
})

// 六种畸形输入都必须是 null 而不是 throw：调用方只处理 null，抛了会变成 500
test('连对象都不是 / 缺时区 → null，不抛', () => {
  for (const bad of [null, undefined, 'x', 42, {}, { utc_offset_seconds: 'x' }]) {
    assert.equal(mapOpenMeteo(bad, NOW), null, `${JSON.stringify(bad)} 该判 null`)
  }
})

// 契约分界线："上游回空壳"要给逐项 null 的壳，"读不懂"才整段 null
test('⚠️ 有合法时区但数据段全缺 → 返回**逐项 null**，不是 bad_response', () => {
  /**
   * ⚠️ 这一条是**契约**，别改反了：
   *    "上游回了个空壳"和"上游回的东西读不懂"对用户是两件事 ——
   *    前者界面能逐项说"没拿到"（诚实），后者只能说"天气数据读不懂"（含糊）。
   *    所以只要时区是合法的，就把每一项如实报成 null，**不要整段判成坏响应**。
   */
  const w = mapOpenMeteo({ utc_offset_seconds: 0, hourly: 'x' }, NOW)
  assert.ok(w, '合法时区 + 坏数据段 → 给一个逐项 null 的壳，而不是 null')
  assert.equal(w.tempNowC, null)
  assert.equal(w.windKmh, null)
  assert.equal(w.weatherCode, null)
  assert.equal(w.rain24hMm, null)
  assert.equal(w.rainNext48hMm, null)
  assert.deepEqual(w.hourly, [])
  assert.deepEqual(w.daily, [])
})

// 前提：拿 2027 年的时间去算 2026 的数据。断言挂了 = "没拿到"被折成 0 → 旱天判成雨天
test('⚠️ 当前整点不在逐小时里 → 逐小时空数组、降雨 null（不是 0）', () => {
  const w = mapOpenMeteo(upstream(), Date.UTC(2027, 0, 1))
  assert.ok(w)
  assert.equal(w.rain24hMm, null, '"没拿到"不能折成 0')
  assert.equal(w.rainNext48hMm, null)
  assert.deepEqual(w.hourly, [], '逐小时给空数组，不是 null')
})

// 下游是 `weatherArt(kind, night)`：日落丢了就会在凌晨画大太阳
test('日出日落要带出来 —— 天气插画靠它分白天/夜晚', () => {
  const w = mapOpenMeteo(upstream(), NOW)
  assert.ok(w)
  assert.equal(w.daily[0]!.sunrise, '2026-10-13T06:42')
  assert.equal(w.daily[0]!.sunset, '2026-10-13T18:14')
  assert.equal(w.daily[1]!.sunrise, '2026-10-14T06:43')
})

// 断言挂了 = 缺值被补成某个默认时刻，昼夜判断全错
test('⚠️ 上游没给日出日落 → 给 null，**不编一个时刻**（编了会在错误的时间画错图标）', () => {
  const u = upstream()
  delete (u.daily as Record<string, unknown>).sunrise
  delete (u.daily as Record<string, unknown>).sunset
  const w = mapOpenMeteo(u, NOW)
  assert.ok(w)
  assert.equal(w.daily[0]!.sunrise, null)
  assert.equal(w.daily[0]!.sunset, null)
  assert.equal(w.daily[0]!.maxC, 24.2, '其它项照常给')
})
