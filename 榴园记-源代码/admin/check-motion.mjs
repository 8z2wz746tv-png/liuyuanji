#!/usr/bin/env node
/**
 * 后台的动效守门。**跟主应用那份 `scripts/check-motion.mjs` 不是一套** ——
 * 那份是给 uni-app 写的（认 `hover-class`、`<view>`/`<text>` 那套），
 * 后台是普通浏览器应用，没有那些东西。共用一份只会两边都判不准。
 *
 * 三条判红：
 *   ① `@keyframes` 里动 layout 属性 —— 会逐帧重排，长列表直接掉帧
 *   ② 出现**不在令牌里**的时长字面量 —— 时长必须来自 `style.css` 的 `--dur-*`
 *   ③ 用了 animation 却没有 `prefers-reduced-motion` 兜底（前庭功能原因的人看不了位移）
 *
 * ⚠️ 白名单**从令牌读出来**，不在这里抄一遍数字：抄了的话改令牌这里就撒谎。
 *
 * 用法：node check-motion.mjs（在 admin/ 下）
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), 'src')
const TOKENS_FILE = join(SRC, 'style.css')

const errors = []

/** 时长白名单：`style.css` 里所有 `--dur-*` 的值。**唯一出处是令牌** */
const tokensCss = readFileSync(TOKENS_FILE, 'utf8')
const DURATIONS = new Set(
  [...tokensCss.matchAll(/--dur-[\w-]+\s*:\s*(\d+m?s)/g)].map((m) => m[1])
)
if (DURATIONS.size === 0) {
  console.error('❌ 一个 --dur-* 令牌都没读到 —— 守门会退化成"什么都放行"，先修这个')
  process.exit(1)
}

/** 允许被动画的属性。动 layout 的那些不在里面 */
const SAFE_PROPS = new Set([
  'transform', 'opacity', 'background', 'background-color', 'color',
  'border-color', 'border-radius', 'box-shadow', 'filter', 'max-height',
])
const LAYOUT_PROPS = [
  'width', 'height', 'top', 'left', 'right', 'bottom',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
]

function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(vue|css)$/.test(e)) out.push(p)
  }
  return out
}

/** 去掉注释，免得注释里的例子被判红 */
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '')

/**
 * 取所有 `@keyframes` 的**完整**块体。
 *
 * ⚠️ 不能用 `/@keyframes\s+\w+\s*\{([\s\S]*?)\n\s*\}/` 那种非贪婪匹配：
 *    它会在**第一个** `\n}` 处停住 —— 而 `@keyframes` 里 `from { … }` 自带一个 `}`，
 *    于是只扫到 `from`，`to` 里的东西**一个都看不见**。
 *    （实测：往 `to` 里塞一个 `width: 12px`，守门照样绿。）
 *    这里改成数括号配对。
 */
function keyframeBodies(css) {
  const out = []
  const re = /@keyframes\s+[\w-]+\s*\{/g
  let m
  while ((m = re.exec(css)) !== null) {
    let i = m.index + m[0].length
    let depth = 1
    const start = i
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1
      else if (css[i] === '}') depth -= 1
      i += 1
    }
    out.push(css.slice(start, i - 1))
  }
  return out
}

const files = walk(SRC)

// ③ 全局兜底：整个后台只要有动画，就必须有一处 reduce 守卫
const hasReduceGuard = files.some((f) => /prefers-reduced-motion\s*:\s*reduce/.test(readFileSync(f, 'utf8')))
if (!hasReduceGuard) {
  errors.push('整个后台没有 `prefers-reduced-motion: reduce` 兜底 —— 开了"减少动态效果"的人照样看到位移动画')
}

for (const file of files) {
  const rel = relative(SRC, file)
  const raw = readFileSync(file, 'utf8')
  const css = strip(raw)

  // ① keyframes 里不许动 layout 属性
  for (const body of keyframeBodies(css)) {
    for (const d of body.matchAll(/(^|[\s{;])([a-z-]+)\s*:/g)) {
      const base = d[2].replace(/^-(webkit|moz|ms)-/, '')
      if (LAYOUT_PROPS.includes(base)) {
        errors.push(`${rel}  @keyframes 里动了 layout 属性「${base}」→ 逐帧重排，改 transform/opacity`)
      } else if (!SAFE_PROPS.has(base) && base !== 'animation' && base !== 'from' && base !== 'to') {
        errors.push(`${rel}  @keyframes 里动了「${base}」，不在允许表里（确认过就加进 SAFE_PROPS）`)
      }
    }
  }

  // ② 时长字面量必须在令牌里
  //    ⚠️ `style.css` 自己就是定义令牌的地方，跳过它
  if (file !== TOKENS_FILE) {
    // 只看会用到时长的属性，别把 `width: 200px` 之类误判成时长
    for (const m of css.matchAll(/(animation(?:-duration|-delay)?|transition(?:-duration|-delay)?)\s*:[^;{}]*?(\d+m?s)/g)) {
      if (!DURATIONS.has(m[2])) {
        errors.push(`${rel}  「${m[0].slice(0, 40)}…」里的时长 ${m[2]} 不在令牌里（现有：${[...DURATIONS].join('/')}）`)
      }
    }
    /**
     * ⚠️ **自定义属性里的裸时长也要查**：`--x: 250ms; transition-duration: var(--x)`
     *    能整个绕过上面那条（它只认属性名后面紧跟的数字）。
     *    令牌文件自己跳过（它就是定义令牌的地方）。
     */
    for (const m of css.matchAll(/(--[\w-]+)\s*:\s*(\d+(?:\.\d+)?m?s)\s*[;}]/g)) {
      const raw = m[2]
      // `0.3s` 归一成 `300ms` 再比，否则会被当成"不在白名单"
      const norm = raw.endsWith('s') && !raw.endsWith('ms')
        ? `${Math.round(Number(raw.slice(0, -1)) * 1000)}ms`
        : raw
      if (!DURATIONS.has(norm) && !DURATIONS.has(raw)) {
        errors.push(`${rel}  自定义属性 ${m[1]} 的时长 ${raw} 不在令牌里`)
      }
    }
    /**
     * ⚠️ `calc()` 倍数：`calc(var(--dur-tap) * 3)` 里的倍数不查 —— 但**乘出来的结果**
     *    也要落在白名单里（3×120=360 不在），否则等于没有上限。
     */
    for (const m of css.matchAll(/calc\(\s*var\(--dur-[\w-]+\)\s*\*\s*(\d+(?:\.\d+)?)\s*\)/g)) {
      const mult = Number(m[1])
      // 令牌里最小/最大的时长 × 倍数；只要有一个不在白名单就提示
      const bases = [...DURATIONS].map((d) => Number(d.replace('ms', '')))
      const bad = bases.some((b) => !DURATIONS.has(`${Math.round(b * mult)}ms`))
      if (bad && mult !== 1) {
        errors.push(`${rel}  calc(var(--dur-*) × ${mult}) 的结果可能不在时长白名单里`)
      }
    }
  }
}

if (errors.length > 0) {
  console.log(`\n错误 ${errors.length} 条：`)
  for (const e of errors) console.log(`  · ${e}`)
  process.exit(1)
}
console.log(`动效守门通过：时长白名单来自令牌（${[...DURATIONS].join('/')}），keyframes 只动合成属性，有 reduce 兜底`)
