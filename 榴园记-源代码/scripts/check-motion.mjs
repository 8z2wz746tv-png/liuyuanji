#!/usr/bin/env node
/**
 * 动效守门（docs/视觉规范草案.md §4）。规矩必须能被自动判红，靠人记不住。
 *
 *   1.【判红】动 layout 属性（width/height/top/left/right/bottom/margin/padding）
 *       —— 会触发布局重排掉帧。只允许 transform / opacity / background / color /
 *       border-* / box-shadow / filter / max-height
 *   2.【判红】用了 animation 但没有 prefers-reduced-motion 守卫
 *   3.【警告】时长不在白名单里
 *   4.【报告】零反馈交互数（有 @click/@tap 却既没 :active 也没 hover-class）
 */

// 输入：src 下每个 .vue 的模板与 <style>（App.vue 额外提供全局类与兜底守卫）；只读不写。
// 产出：一份统计 + 无反馈元素清单 + 警告 + 错误，有 error 就 exit 1（警告不拦）。
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src')

// 时长白名单。出处见 docs/视觉规范草案.md §4.3：
// 40 列表节奏 / 120 按压 / 200–280 状态切换 / 600 出场；1s 是循环动画（spinner）
const DURATIONS = new Set(['40ms', '120ms', '200ms', '280ms', '600ms', '1s'])

// 允许被动画的属性。凡是不在这张表里的，都要人确认过再放行。
// 为什么默认拒绝：layout 属性（宽高、方位、margin/padding）会重排，
// 在老安卓上直接掉帧；而 transform/opacity 走合成层。
const ANIMATABLE = new Set([
  'transform', 'opacity', 'background', 'background-color', 'color',
  'border-color', 'border-radius', 'box-shadow', 'filter', 'max-height',
])

const LAYOUT_PROPS = [
  'width', 'height', 'top', 'left', 'right', 'bottom',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
]

const errors = []
const warnings = []

// 自带 :active 反馈的全局类。**从 App.vue 实测，不手写清单** ——
// 手写清单会随 App.vue 改动而撒谎（这条纪律来自项目 AGENTS.md §二「取值的唯一出处」）。
const appVue = readFileSync(join(SRC, 'App.vue'), 'utf8')
const FEEDBACK_CLASSES = [...new Set(
  [...appVue.matchAll(/\.([a-z][\w-]*)[^{}]*:active/g)].map((m) => m[1]),
)].sort()

/**
 * 递归列 .vue。
 * @param dir 起始目录 src/
 * @returns 绝对路径数组（调用处会 sort，保证输出顺序稳定）
 */
function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.name.endsWith('.vue')) out.push(p)
  }
  return out
}

/** 取出所有 <style> 块，连同它的起始行号（用来报准位置）
 *  @param text 一个 .vue 的全文
 *  @returns {css, line}[]，line 是该 style 开始的行号，报错位置 = line + 块内偏移
 */
function styleBlocks(text) {
  const blocks = []
  const re = /<style[^>]*>([\s\S]*?)<\/style>/g
  let m
  while ((m = re.exec(text)) !== null) {
    const line = text.slice(0, m.index).split('\n').length
    blocks.push({ css: m[1], line })
  }
  return blocks
}

/** 从 animation/transition 声明里切出属性名与时间值
 *  @param prop 声明左边（transition / transition-property / animation / animation-name）
 *  @param value 声明右边，逗号分隔的多个片段
 *  @returns {props, times}：要动的属性名、出现的时间值（如 280ms）
 */
function parseDeclaration(prop, value) {
  const parts = value.split(',').map((s) => s.trim()).filter(Boolean)
  const props = []
  const times = []
  for (const part of parts) {
    const tokens = part.split(/\s+/)
    if (prop === 'transition') {
      // transition 简写里第一个非时间 token 是属性名
      /**
       * ⚠️ 修饰符 token 也要排除：`transition: none !important` 会把 `!important`
       *    当成"要动的属性名"，报一条假警告（实测误报，改了守卫而不是改样式）。
       */
      const nameTok = tokens.find(
        (t) =>
          !/^[\d.]+m?s$/.test(t) &&
          !/^!important$/.test(t) &&
          !/^(ease|linear|ease-in|ease-out|ease-in-out|step|steps|both|forwards|backwards|none|infinite|normal|reverse|alternate|inherit|initial|unset|revert)/.test(t)
      )
      if (nameTok) props.push(nameTok)
    } else if (prop === 'transition-property') {
      props.push(...tokens)
    }
    for (const t of tokens) if (/^[\d.]+m?s$/.test(t)) times.push(t)
  }
  return { props, times }
}

const files = walk(SRC).sort()
const rel = (f) => relative(ROOT, f)
let hasReducedMotion = false
// 全局兜底必须在 App.vue 里。为什么不能"任意文件有就算有"：
// 页面级 <style scoped> 里的守卫是随页面加载的，页面走了就没了；
// 而 App.vue 的全局动画在任何页面都会跑。全局动画的兜底放在页面里等于没有。
let hasGlobalReducedMotion = false
let animDeclCount = 0
// 交互反馈：**逐元素计数，不是逐文件**。
// 文件级判据会漏掉真实问题：实测 124 个 @click 只有 18 个 hover-class，
// 但每个文件都至少有一处反馈，于是「零反馈文件 = 0」看着很健康 ——
// 与用户的抱怨（"网站不灵动"）方向完全相反，是假阴性。
let clickTotal = 0
let hoverClassTotal = 0
let globalFeedbackTotal = 0
let clickNoFeedback = 0
const noFeedbackList = []

/** 取元素开标签上的静态 class（不含 :class 绑定）
 *  @param tag 一个开标签字符串
 *  @returns class 名数组
 */
function staticClasses(tag) {
  const m = tag.match(/\sclass="([^"]*)"/)
  return m ? m[1].split(/\s+/).filter(Boolean) : []
}
const FEEDBACK_CLASSES_RE = new RegExp(`\\b(${FEEDBACK_CLASSES.join('|')})\\b`)

/**
 * 这个文件（含 App.vue 全局样式）定义了哪些类。
 *
 * ⚠️ 光看元素上有没有 `hover-class=` **属性**不够 —— 得看它指向的类存不存在。
 *    实测 `hover-class="pressed"` 用了 13 处而 `.pressed` 从没定义过，
 *    按下去什么都不发生，守门却算成"有反馈"（同类合计 15 处假反馈）。
 */
/**
 * 从一段 CSS 里列出定义过的类名（先剥掉注释，免得把注释里的 .foo 算进来）。
 * @param css 单个 <style> 块的内容
 * @returns 类名数组（不带点）
 */
function definedClasses(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  return [...clean.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1])
}
const GLOBAL_CLASSES = new Set(
  styleBlocks(appVue)
    .flatMap((b) => definedClasses(b.css))
)
/** hover-class 用了但没定义的类名（去重后报告用） */
const undefinedHover = new Set()
/** hover-class 挂到了不支持它的标签上（`<text>` 这种），按下去不会有反应 */
const unsupportedHover = new Set()

for (const file of files) {
  const text = readFileSync(file, 'utf8')
  const blocks = styleBlocks(text)
  // 必须是「真的会生效的」守卫：媒体查询值要落在 reduce。
  // 只匹配 prefers-reduced-motion 这个子串是不够的 ——
  // 注入验证时把 reduce 改成 DISABLED，守门照样报「有守卫」（假阴性）。
  // 那样代码看着有兜底，实际永远不触发。
  /** 本文件 + 全局定义了哪些类（判 hover-class 指得准不准） */
  const fileClasses = new Set([...GLOBAL_CLASSES, ...blocks.flatMap((b) => definedClasses(b.css))])
  /** 本文件里哪些类自带 `:active`（写在自己样式里的按压反馈） */
  const fileActive = new Set(
    blocks.flatMap((b) =>
      [...b.css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.([a-z][\w-]*)[^{}]*:active/g)].map((m) => m[1])
    )
  )

  const guarded = blocks.some((b) => /prefers-reduced-motion\s*:\s*reduce/.test(b.css))
  if (guarded) hasReducedMotion = true
  /**
   * ⚠️ 比较前必须把路径分隔符统一成 `/`：Windows 上 `relative()` 给的是
   *    `src\App.vue`，直接跟 `src/App.vue` 比**永远不相等** ——
   *    结果是 App.vue 明明有全局守卫，却被报成"没有"（假阳性，且只在 Windows 上）。
   */
  if (guarded && rel(file).split('\\').join('/') === 'src/App.vue') hasGlobalReducedMotion = true

  // 逐元素扫交互。三层判据，任一命中就算有反馈：
  //   ① 元素自己写了 hover-class（uni 官方跨端机制）
  //   ② 元素挂的类里有一个「自带 :active 的全局类」（.btn/.chip 等，定义在 App.vue）
  const tagRe = /<(view|text|image|button|input|navigator)\b[^>]*>/g
  let m
  while ((m = tagRe.exec(text)) !== null) {
    const tag = m[0]
    if (!/@(click|tap)\s*=/.test(tag)) continue
    clickTotal += 1
    /**
     * ⚠️ **`hover-class` 只在这三种标签上生效**。
     *    uni-h5 的源码里只有 `View` / `Button` / `Navigator` 用了 `useHover`，
     *    **`Text` 没有这个 prop** —— 挂在 `<text>` 上是个**静默无效**的属性。
     *    ⚠️ 我正是这么栽的：批量补反馈时给一批 `<text>` 加了 `hover-class`，
     *       按下去什么都不发生，而守门把它算成"有反馈"。
     *    `<text>` 想要反馈，得在它自己的类上写 `:active`（CSS，各端都认）。
     */
    const HOVER_TAGS = new Set(['view', 'button', 'navigator'])
    const tagName = m[1]
    const hc = tag.match(/hover-class\s*=\s*"([^"]*)"/)
    if (hc && !HOVER_TAGS.has(tagName)) {
      unsupportedHover.add(`<${tagName}>`)
    } else if (hc) {
      // ⚠️ 光有属性不算 —— 指向的类必须真的存在（本文件或全局）
      const missing = hc[1]
        .split(/\s+/)
        .filter(Boolean)
        .filter((c) => !fileClasses.has(c) && !GLOBAL_CLASSES.has(c))
      if (missing.length === 0) {
        hoverClassTotal += 1
        continue
      }
      for (const c of missing) undefinedHover.add(c)
    }
    /**
     * ⚠️ **本文件自己的 `:active` 也算反馈**。
     *    原来只认 App.vue 里的全局类，于是页面里写的
     *      `.more:active { opacity: .6 }`
     *    明明生效，守门却报"没有反馈"。
     *    scoped 的 `:active` 在 H5 和 App 的 webview 里都正常触发 —— 它是 CSS 特性，
     *    不依赖 uni 的 `hover-class`（那个只认 view/button/navigator）。
     */
    const cls = staticClasses(tag)
    if (cls.some((c) => FEEDBACK_CLASSES_RE.test(c)) || cls.some((c) => fileActive.has(c))) {
      globalFeedbackTotal += 1
      continue
    }
    clickNoFeedback += 1
    const line = text.slice(0, m.index).split('\n').length
    // ⚠️ 不截断：这份清单是拿来照着改的，截断等于让人改不全
    noFeedbackList.push(`  ${rel(file)}:${line}  class="${staticClasses(tag).join(' ') || '(无)'}"`)
  }

  for (const { css, line } of blocks) {
    const lines = css.split('\n')
    lines.forEach((raw, i) => {
      const at = `${rel(file)}:${line + i}`
      const decl = raw.match(/(^|[;{\s])(transition|transition-property|animation|animation-name)\s*:\s*([^;}]+)/)
      if (!decl) return
      const prop = decl[2]
      const value = decl[3].trim()
      // animation 简写里第一个 token 是 keyframes 名，不是属性名；它动什么由 keyframes 决定，
      // 所以这里对 animation 只查时长，属性名交给 keyframes 段查。
      const isAnim = prop === 'animation' || prop === 'animation-name'
      if (isAnim) animDeclCount += 1
      const { props, times } = parseDeclaration(isAnim ? 'animation' : prop, value)

      if (!isAnim) {
        for (const p of props) {
          const base = p.replace(/^-(webkit|moz|ms)-/, '')
          if (LAYOUT_PROPS.includes(base)) {
            errors.push(`${at}  动 layout 属性「${base}」→ 会重排掉帧，改 transform/opacity`)
          } else if (!ANIMATABLE.has(base) && base !== 'all' && base !== 'none') {
            warnings.push(`${at}  属性「${base}」不在白名单，确认过再放行（ANIMATABLE）`)
          }
        }
      }
      for (const t of times) {
        if (!DURATIONS.has(t)) warnings.push(`${at}  时长 ${t} 不在白名单 ${[...DURATIONS].join('/')}`)
      }
    })
  }

  // 四个 transform/opacity/max-height 之外的 keyframes 帧属性也要查
  for (const { css, line } of blocks) {
    const kfRe = /@keyframes\s+[\w-]+\s*\{([\s\S]*?)\n\s*\}/g
    let m
    while ((m = kfRe.exec(css)) !== null) {
      const body = m[1]
      const lineNo = line + css.slice(0, m.index).split('\n').length - 1
      for (const p of [...LAYOUT_PROPS, 'font-size', 'line-height', 'border-width']) {
        if (new RegExp(`(^|[;{\\s])${p}\\s*:`, 'm').test(body)) {
          errors.push(`${rel(file)}:${lineNo}  @keyframes 里动了「${p}」→ 会重排掉帧`)
        }
      }
    }
  }

  // （原来的「文件级零反馈」判据已删除：它看不见 124 个点击里 106 个没反馈的真实问题。
  //   现在改成上面循环里的逐元素计数。）
}


if (animDeclCount > 0 && !hasGlobalReducedMotion) {
  errors.push(
    'App.vue 里没有 prefers-reduced-motion: reduce 的全局守卫 → ' +
      '全局动画（.enter/.body/.enter-list）的兜底必须放在 App.vue，' +
      '放页面里等于没有：页面级样式随页面销毁',
  )
}

// ── 死变量检查：引用了但从未定义的 CSS 变量 ──
// 为什么必须有这一条：实测发现 9 个动效令牌被删掉但引用还在，
// 37 处声明受影响。CSS 里 var() 解析不到值时整条声明是
// "invalid at computed-value time" —— `animation: rise var(--dur-enter)`
// 的 animation-name 直接变成 none，**动画完全被丢弃**。
// 这种失效是静默的：构建通过、类型检查通过、页面看着正常，只是不动。
// 实测证据见 .scratch/var-test.html。
const definedVars = new Set()
const usedVars = new Map()
for (const file of files) {
  /**
   * ⚠️ **必须先去注释**：注释里写 "之前写成 var(--card-pad-x)" 会被当成真引用，
   *    于是守卫报"这个变量没定义"——而它只是**被删掉的旧写法的说明**（实测误报）。
   */
  const raw = readFileSync(file, 'utf8')
  const text = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '')
  for (const m of text.matchAll(/(--[a-z0-9-]+)\s*:/g)) definedVars.add(m[1])
    /**
     * ⚠️ 要区分有没有兜底值：`var(--x)` 没定义时**整条声明失效**，
     *    而 `var(--x, #abc)` 会用兜底值、照常生效。
     *    当成一回事会误报（`var(--accent-ink, #8a5510)` 其实一直能用），
     *    而假阳性会把真的警告淹掉。
     */
    for (const m of text.matchAll(/var\(\s*(--[a-z0-9-]+)\s*(,|\))/g)) {
      const name = m[1]
      const hasFallback = m[2] === ','
      if (!usedVars.has(name)) usedVars.set(name, { where: new Set(), noFallback: false })
      const rec = usedVars.get(name)
      rec.where.add(rel(file))
      // 只要**有一处**不带兜底，这条变量就真的会失效 → 记成危险
      if (!hasFallback) rec.noFallback = true
    }
}
const MOTION_PREFIXES = ['--dur-', '--ease', '--move-']
for (const [name, rec] of [...usedVars].sort()) {
  if (definedVars.has(name)) continue
  /**
   * ⚠️ **带兜底值的不算问题**。
   *    `var(--x, #abc)` 变量没定义也会走兜底值，声明**照常生效** ——
   *    说它"整条声明失效"是错的。这是**有意的降级**，不是 bug。
   */
  if (!rec.noFallback) continue
  const isMotion = MOTION_PREFIXES.some((p) => name.startsWith(p))
  const msg = `${name} 被 var() 引用但全项目没有定义 → 整条声明失效${
    isMotion ? '，动画会被整个丢弃（animation-name 变 none）' : ''
  }；引用处：${[...rec.where].join(', ')}`
  if (isMotion) errors.push(msg)
  else warnings.push(msg)
}


// ── 输出 ──
const ok = errors.length === 0
const coverage = clickTotal ? Math.round(((clickTotal - clickNoFeedback) / clickTotal) * 100) : 100
console.log('动效守门：' + (ok ? '通过' : '不通过'))
console.log(`  扫了 ${files.length} 个 .vue；animation 声明 ${animDeclCount} 处`)
console.log(`  reduced-motion 守卫：全局 ${hasGlobalReducedMotion ? '有' : '没有'}；任意文件 ${hasReducedMotion ? '有' : '没有'}`)
console.log(`  交互反馈覆盖：${clickTotal - clickNoFeedback}/${clickTotal} = ${coverage}%`)
console.log(`    其中 hover-class ${hoverClassTotal} 个、靠全局类 ${globalFeedbackTotal} 个、无反馈 ${clickNoFeedback} 个`)

if (noFeedbackList.length) {
  if (unsupportedHover.size > 0) {
    console.log(
      `\n⚠️ hover-class 挂在了**不支持它的标签**上（按下去不会有反应）：${[...unsupportedHover].join(' ')}`
    )
    console.log(`    只有 view / button / navigator 认这个属性；<text> 要在自己的类上写 :active`)
  }
  if (undefinedHover.size > 0) {
    console.log(`\n⚠️ hover-class 指向了**没定义**的类（按下去不会有任何反应）：`)
    for (const c of [...undefinedHover].sort()) console.log(`    .${c}`)
  }
  console.log(`\n没有反馈的可点元素（共 ${clickNoFeedback} 个）：`)
  console.log(noFeedbackList.join('\n'))
}
if (warnings.length) {
  console.log(`\n警告 ${warnings.length} 条：`)
  for (const w of warnings) console.log('  ' + w)
}
if (errors.length) {
  console.log(`\n错误 ${errors.length} 条：`)
  for (const e of errors) console.log('  ' + e)
}

process.exit(ok ? 0 : 1)
