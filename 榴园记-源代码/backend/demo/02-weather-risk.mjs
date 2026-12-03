/**
 * 【演示功能② · 天气与裂果预警】只做 IO 与打印：拼参数 → 调 contracts 的判定 → 打表。
 *
 * ⚠️ **判定全在 `@shiliu/contracts` 的 `risk.ts`**：阈值、期别窗口、分档、话术都在那儿。
 *    这个文件里**一行阈值都没有、一个 `if (温度 >= …)` 都没有** —— 那是故意的：
 *    demo 抄一份阈值，改规则后它会继续打印旧结论，比没有 demo 更坏。
 * ⚠️ 裂果不单独调 `crackRisk()`：`weatherRisks()` 内部就是调它（唯一出处），
 *    再调一次那张表会出现两行裂果。
 * ⚠️ 阈值是**公开农技资料整理值，不是本站实测**；改之前先问农技站。
 *
 * 跑法（在 `backend/` 目录下，不需要联网）：
 *   node --experimental-strip-types demo/02-weather-risk.mjs --stage fruit_growth --temp 36.5 --rain-48h 30 --irrigation-days 13
 *   node --experimental-strip-types demo/02-weather-risk.mjs --stage flowering --temp 10 --min 1 --rain-48h 0
 *
 * 想用真实天气加 `--live`（要联网；现场没网就别加，用参数演示）。
 */
import { STAGES, rainNext48hFromMm, stageShort, weatherRisks } from '@shiliu/contracts'

import { mapOpenMeteo } from '../src/modules/weather/service.ts'

const DAY = 86400000

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  if (i < 0) return fallback
  const v = process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? true : v
}
const num = (v) => (v === null || v === undefined || v === true ? null : Number(v))

const stage = String(arg('stage', 'fruit_growth'))
if (!STAGES.some((s) => s.id === stage)) {
  console.error(`不认识的期别「${stage}」。可选：${STAGES.map((s) => s.id).join(' / ')}`)
  process.exit(1)
}

const now = Date.now()
const date = new Date(now).toISOString().slice(0, 10)

/**
 * 把命令行参数拼成 contracts 认的 `Weather`。**只做形状转换，不做任何判断**。
 *
 * ⚠️ 逐日只造 3 天：连阴雨病害看的就是"未来三天雨日数"，前 `--rain-days` 天给雨码 61。
 * ⚠️ 冰雹放在**逐小时**里（`--hail` → 96）：放逐日会把雨日数一起带偏，
 *    两条判据就互相污染了。
 */
function weatherFromArgs() {
  const tempMaxC = num(arg('temp', 36.5))
  const minC = num(arg('min', 12))
  const rainDays = num(arg('rain-days', 2))
  const hail = Boolean(arg('hail', false))
  const uvMax = num(arg('uv', null))
  const daily = [0, 1, 2].map((i) => ({
    date,
    maxC: tempMaxC,
    minC,
    code: i < rainDays ? 61 : 3,
    uvMax,
    sunrise: null,
    sunset: null,
  }))
  return {
    rain24hMm: num(arg('rain-today', 0)),
    tempMaxC,
    // 后端只给毫米，"会不会下雨"按 contracts 的阈值换算（唯一出处）
    rainNext48h: rainNext48hFromMm(num(arg('rain-48h', 30))),
    tempNowC: null,
    windKmh: num(arg('wind', 46)),
    hourly: [{ time: `${date}T12:00`, tempC: tempMaxC, code: hail ? 96 : 1 }],
    daily,
    weatherCode: 61,
  }
}

/** 天气事实。`--live` 时走真实现 `mapOpenMeteo()`（后端只给事实，不判"会不会下雨"） */
let weather
/** 打印用的 48h 降水（毫米）。**只是回显输入**，不参与判定 */
let rain48Display = null
if (arg('live', false)) {
  const url =
    'https://api.open-meteo.com/v1/forecast?latitude=34.37&longitude=109.21' +
    '&current=temperature_2m,weather_code,wind_speed_10m' +
    '&hourly=precipitation,weather_code' +
    '&daily=temperature_2m_max,temperature_2m_min,weather_code,uv_index_max&timezone=Asia%2FShanghai'
  const payload = mapOpenMeteo(await (await fetch(url)).json(), now)
  if (payload === null) {
    console.error('上游形状不对，拿不到天气（这一步失败就别硬编一个出来）')
    process.exit(1)
  }
  weather = {
    rain24hMm: payload.rain24hMm,
    tempMaxC: payload.tempMaxC,
    rainNext48h: rainNext48hFromMm(payload.rainNext48hMm),
    tempNowC: payload.tempNowC,
    windKmh: payload.windKmh,
    hourly: payload.hourly,
    daily: payload.daily,
    weatherCode: payload.weatherCode,
  }
  rain48Display = payload.rainNext48hMm
  console.log('（天气来自 Open-Meteo 实时接口）')
} else {
  weather = weatherFromArgs()
  rain48Display = num(arg('rain-48h', 30))
}

const irrigationDays = num(arg('irrigation-days', 13))
const conditions = {
  weather,
  // 没给天数就是"没有灌水记录"（null），**不是"今天灌过"**
  lastIrrigationAt: irrigationDays === null ? null : now - irrigationDays * DAY,
}

// 判定只有这一句：全部风险（含裂果）都从 contracts 出
const risks = weatherRisks(stage, conditions, now)

/* ── 输出 ── */
const LV = { high: '高', medium: '中', low: '低', unknown: '判断不了' }
console.log(`\n期别   ${stage}（${stageShort(stage)}）`)
console.log(
  `天气   最高 ${weather.tempMaxC}℃ / 最低 ${weather.daily[0]?.minC ?? '—'}℃ / 未来48h 降水 ${rain48Display}mm / 风 ${weather.windKmh}km/h`
)
console.log(`灌水   ${irrigationDays === null ? '没有记录' : `${irrigationDays} 天前`}\n`)
console.log('风险        等级      原因')
for (const r of risks) console.log(`${r.name.padEnd(10)}  ${LV[r.level].padEnd(6)}  ${r.reasons[0]}`)
const bad = risks.filter((r) => r.level === 'high' || r.level === 'medium')
console.log(`\n需要提醒的：${bad.length} 条${bad.length ? ' → ' + bad.map((r) => `${r.name}(${LV[r.level]})`).join('、') : ''}`)
process.exit(0)
