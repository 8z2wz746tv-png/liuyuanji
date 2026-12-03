#!/usr/bin/env node
/**
 * 把 weatherArt.ts 的天气插画从 Meteocons「静态版」换成「动画版」。
 * 同图同作者同许可证，只有 data-URI 变，模板和映射都不用动。
 *
 * ⚠️ 两处不能照名字硬套（动画版目录结构变了）：
 *   freezing（WMO 56,57,66,67 冻雨）→ `sleet`，**不叫 snow**（硬套会把冻雨画成下雪）；
 *   showers （WMO 80,81,82 阵雨）  → `overcast-day-rain`。
 *
 * 用法：
 *   curl -sL https://registry.npmjs.org/@meteocons%2Fsvg/-/svg-0.1.0.tgz -o /tmp/mk2/a.tgz
 *   node scripts/switch-weather-art.mjs          # 预览要改什么（不写文件）
 *   node scripts/switch-weather-art.mjs --write  # 真写
 */

// 什么时候跑：只在换天气插画来源时手跑一次（一次性迁移脚本）。输入：/tmp/mk2/a.tgz（Meteocons 动画版包）。
// 产出：预览模式只打印每个图标的字节增量；--write 才就地改写 src/components/weatherArt.ts。
// 失败：一个键都对不上时 exit 1（说明 TARGET 或 MAP 已过时）。
import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { execSync } from 'node:child_process'

const ROOT = '/Users/husky/项目/uniapp'
const TGZ = '/tmp/mk2/a.tgz'
const TARGET = `${ROOT}/src/components/weatherArt.ts`
const WRITE = process.argv.includes('--write')

// WeatherKind → Meteocons **动画版**文件名。左边是语义来源，右边是文件。
// 语义依据：src/domain/weather.ts 的 WMO 码注释（唯一出处）。
const MAP = {
  clear: 'clear-day',                    // WMO 0
  partly: 'partly-cloudy-day',           // 1, 2
  overcast: 'overcast-day',              // 3
  fog: 'fog',                            // 45, 48
  drizzle: 'drizzle',                    // 51, 53, 55
  freezing: 'sleet',                     // 56, 57, 66, 67 —— 冻雨，不是雪
  rain: 'rain',                          // 61, 63, 65
  showers: 'overcast-day-rain',          // 80, 81, 82 —— 阵雨
  snow: 'snow',                          // 71, 73, 75, 77, 85, 86
  storm: 'thunderstorms',                // 95, 96, 99
}

// 从 tar 包里直接取出某个 svg 的文本，再（下两行）包成 data-URI —— 不落临时文件
const svgFor = (name) => execSync(`tar xzOf ${TGZ} package/fill/${name}.svg`, { maxBuffer: 8e6 }).toString()
const uriFor = (name) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgFor(name))

const before = readFileSync(TARGET, 'utf8')
let after = before
let changed = 0
let gained = 0

for (const [kind, file] of Object.entries(MAP)) {
  const uri = uriFor(file)
  // 匹配该键原来那一整行（单引号包裹的 data-URI）
  const re = new RegExp(`^(\\s*${kind}:\\s*)'data:image/svg\\+xml[^']*'(,?)$`, 'm')
  const m = after.match(re)
  if (!m) {
    console.error(`  ⚠️ 找不到键 ${kind} 的行 —— 跳过`)
    continue
  }
  const oldLen = m[0].length
  const newLine = `${m[1]}'${uri}'${m[2]}`
  const delta = newLine.length - oldLen
  const smil = (svgFor(file).match(/<animate/g) || []).length
  changed += 1
  gained += delta
  console.log(
    `  ${kind.padEnd(9)} → ${file.padEnd(24)} SMIL ${String(smil).padStart(2)}  ${delta >= 0 ? '+' : ''}${delta} B`,
  )
  after = after.replace(re, newLine)
}

// 注释里的来源路径与版本说明要跟着改，否则下次有人照注释去下静态版就又回去了
after = after.replace(
  ' * 取的是 `production/fill/svg-static/`（静态版，不带动画）。',
  ` * 取的是 **动画版** \`@meteocons/svg\` 的 \`fill/*.svg\`（带 SMIL 动画）。
 * ⚠️ 2026-10-15 从静态版（\`svg-static\`）换成动画版。换的原因：静态版把 SMIL 剥掉了，
 *    天气卡上的图标是死的；动画版同作者同许可证，只换 data-URI，模板一行都不用动。
 * ⚠️ 两处**没照名字硬套**，动画版目录结构变了：
 *    freezing（WMO 56,57,66,67 冻雨）→ \`sleet\`，不叫 snow（硬套会把冻雨画成下雪）
 *    showers （WMO 80,81,82 阵雨）  → \`overcast-day-rain\``,
)

if (after === before) {
  console.error('\n没有任何改动 —— 检查 TARGET 与 MAP 是否对得上。')
  process.exit(1)
}

console.log(`\n共 ${changed} 个图标；本文件 ${gained >= 0 ? '+' : ''}${gained} B（${(gained / 1024).toFixed(1)} KB）`)

if (WRITE) {
  writeFileSync(TARGET, after)
  console.log(`已写入 ${TARGET}（${(statSync(TARGET).size / 1024).toFixed(1)} KB）`)
} else {
  console.log('（预览模式，没写文件。加 --write 才真改。）')
}
