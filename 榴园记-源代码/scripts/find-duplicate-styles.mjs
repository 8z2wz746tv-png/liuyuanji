#!/usr/bin/env node
/**
 * 扫「同一件东西写了好几份」：同一个类名在多个 .vue 的 <style scoped> 里各定义一份。
 *
 * 为什么需要这个：项目每个页面都是 `<style scoped>`，同名类**互不影响**，
 * 所以复制一份不会报错、也不会露馅 —— 只会让同一个控件在不同页面长得不一样。
 * 用户已经撞到一次（首页的片区选择 vs 果园的片区选择）。
 *
 * 用法：node scripts/find-duplicate-styles.mjs [--all]
 *   --all  连「取值完全一致」的也列出来（那些是纯复制，不影响观感但该抽公共件）
 */

// 输入：src 下每个 .vue 的 <style>（页面级 scoped 各定义一份同名类）；只读不写，永远 exit 0 ——
// 它是"报告"不是"守门"：分歧项要人判断，退出码不能拿来拦构建。产出：三类计数 + 明细。
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src')
const SHOW_ALL = process.argv.includes('--all')

/**
 * 递归列 .vue。
 * @param dir 起始目录 src/
 * @returns 绝对路径数组（调用处 sort 保证输出稳定）
 */
function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.name.endsWith('.vue')) out.push(p)
  }
  return out
}

/**
 * 把 CSS 切成「顶层规则」→ [{ selector, body }]。
 *
 * ⚠️ **必须按大括号深度扫，不能用正则 `([^{}]+)\{([^{}]*)\}`** ——
 *    那个正则在注释里带大括号时会解析错位：
 *    App.vue 的 `.btn` 里嵌了一条 `/* … 全局 .btn 提供（高 54 / 圆角 14）… *​/` 注释，
 *    于是 `.btn` 的外层规则被整个丢掉，只剩了后面那条 `transition`，
 *    导致「页面只补外边距 = 正确叠加」的判别失效（实测踩过，`.btn` 被误判）。
 *    现在按深度配对，注释先剥掉。
 */
/**
 * 按大括号深度把 CSS 切成顶层规则。
 * @param css 一个 <style> 块的内容（注释会先剥掉）
 * @returns {selector, body}[]，嵌套块（媒体查询体）不单独产出
 */
function topLevelRules(css) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '') // 先剥注释，避免注释里的 {} 干扰
  const out = []
  let depth = 0
  let selStart = 0
  let bodyStart = -1
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]
    if (ch === '{') {
      if (depth === 0) {
        bodyStart = i + 1
        // 选择器是上一个 '}' 或 ';' 之后到这里的部分
      }
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0 && bodyStart >= 0) {
        const sel = stripped.slice(selStart, stripped.indexOf('{', selStart)).trim()
        out.push({ selector: sel, body: stripped.slice(bodyStart, i) })
        bodyStart = -1
        selStart = i + 1
      }
    }
  }
  return out
}

/** 抽 <style> 里「单一类名选择器」的规则 → { 类名: {属性:值} }
 *  @param file 一个 .vue 的绝对路径
 *  @returns 类名 → 属性值表；同名类的多条规则会累加，不是覆盖
 */
function classRules(file) {
  const text = readFileSync(file, 'utf8')
  const m = text.match(/<style[^>]*>([\s\S]*?)<\/style>/)
  if (!m) return {}
  const rules = {}
  for (const rule of topLevelRules(m[1])) {
    const props = {}
    for (const p of rule.body.matchAll(/([a-z-]+)\s*:\s*([^;]+)/g)) props[p[1]] = p[2].trim()
    if (!Object.keys(props).length) continue
    for (const s of rule.selector.split(',')) {
      const cm = s.trim().match(/^\.([a-z][a-z0-9_-]*)$/i)
      if (!cm) continue
      /**
       * ⚠️ **累加**，不是覆盖。同一个类名可以在一个文件里出现多条规则 ——
       * 例如 App.vue 的 `.btn` 一条给结构、另一条给 `transition`。
       */
      rules[cm[1]] = Object.assign(rules[cm[1]] || {}, props)
    }
  }
  return rules
}

const files = walk(SRC).sort()
const perFile = {}
for (const f of files) {
  const r = classRules(f)
  if (Object.keys(r).length) perFile[relative(ROOT, f)] = r
}

const byClass = {}
for (const [f, rules] of Object.entries(perFile)) {
  for (const c of Object.keys(rules)) (byClass[c] = byClass[c] || []).push(f)
}



const dup = Object.entries(byClass).filter(([, fs]) => fs.length >= 2)

/**
 * ⚠️ 判别「重定义」与「叠加」，否则会把正确用法报成问题。
 *
 * 本项目每个页面是 `<style scoped>`，页面写 `.btn { margin-top: 24px }` 时：
 *   · 全局 `.btn` 的结构（高 54 / 圆角 14 / 字号 18）照常生效
 *   · 页面只补一条外边距 —— 这是**叠加**，是全局类该有的用法
 * 只有**同一个属性被写出不同值**才是真问题（那才会让同一个控件各长各的）。
 *
 * 判据：页面独有的属性集**与全局属性集无交集** → 叠加，不算分歧。
 * `App.vue` 视为全局层；其它文件与它比对。
 */
const GLOBAL_FILE = 'src/App.vue'
/**
 * 判一个类名在多文件里的重复属于哪一类。
 * @param cls 类名（不带点）
 * @param files 定义了这个类的文件（相对路径）
 * @returns 'layered' 页面只补和全局不重叠的属性 / 'identical' 取值一致 / 'diverged' 同名属性值不同
 */
function classify(cls, files) {
  const hasGlobal = files.includes(GLOBAL_FILE)
  const g = hasGlobal ? perFile[GLOBAL_FILE][cls] : null
  if (g) {
    let overlapProps = 0
    for (const f of files) {
      if (f === GLOBAL_FILE) continue
      const local = perFile[f][cls]
      for (const k of Object.keys(local)) {
        // 属性名撞上、且值与全局不同 → 真分歧
        if (k in g && local[k] !== g[k]) overlapProps += 1
      }
    }
    if (overlapProps === 0) return 'layered' // 纯叠加：全局给结构，页面补外边距/宽度
  }
  const sigs = new Set(files.map((f) => JSON.stringify(perFile[f][cls])))
  return sigs.size === 1 ? 'identical' : 'diverged'
}

const identical = []
const diverged = []
const layered = []
for (const [c, fs] of dup) {
  const kind = classify(c, fs)
  if (kind === 'identical') identical.push([c, fs])
  else if (kind === 'layered') layered.push([c, fs])
  else {
    const sigs = new Set(fs.map((f) => JSON.stringify(perFile[f][c])))
    diverged.push([c, fs, sigs.size])
  }
}

console.log(`扫了 ${files.length} 个 .vue；有类名定义的文件 ${Object.keys(perFile).length} 个`)
console.log(`同一个类名被多个文件各定义一份：${dup.length} 个`)
console.log(`  · 取值有分歧：${diverged.length} 个  ← 这些是「几个不同样式」，真要修`)
console.log(`  · 叠加（全局给结构、页面只补外边距等）：${layered.length} 个  ← 正确用法，别动`)
console.log(`  · 取值完全一致：${identical.length} 个  ← 纯复制，抽公共件即可`)

// 打印一个分类的明细：按出现文件数倒序，detail=true 时再列出"分歧的属性与取值"
const show = (list, title, detail) => {
  console.log(`\n${'─'.repeat(74)}\n${title}\n${'─'.repeat(74)}`)
  list.sort((a, b) => b[1].length - a[1].length)
  for (const [c, fs, n] of list) {
    console.log(`\n  .${c}   ${fs.length} 个文件${n ? `，${n} 种不同写法` : ''}`)
    fs.slice(0, 6).forEach((f) => console.log(`      ${f}`))
    if (fs.length > 6) console.log(`      …还有 ${fs.length - 6} 个`)
    if (!detail) continue
    const props = {}
    for (const f of fs) {
      const r = perFile[f][c]
      for (const k in r) (props[k] = props[k] || new Set()).add(r[k])
    }
    const diffs = Object.entries(props).filter(([, v]) => v.size > 1)
    if (!diffs.length) continue
    console.log('      ↳ 分歧的属性：')
    diffs.slice(0, 6).forEach(([k, v]) => {
      const vals = [...v]
      console.log(`         ${k}: ${vals.slice(0, 3).join('   |   ')}${vals.length > 3 ? `   …共 ${vals.length} 种` : ''}`)
    })
  }
}

if (diverged.length) show(diverged, '⚠️  取值有分歧（同一个控件在不同页面长得不一样）', true)
if (SHOW_ALL && identical.length) show(identical, '取值完全一致（纯复制）', false)

/** --stats：把三个桶的类名各列一行，用于核对分类（也让"注入验证"有可断言的输出） */
if (process.argv.includes('--stats')) {
  const names = (l) => l.map(([c]) => '.' + c).sort().join(' ')
  console.log(`\n分歧(${diverged.length}): ${names(diverged)}`)
  console.log(`\n叠加(${layered.length}): ${names(layered)}`)
  console.log(`\n一致(${identical.length}): ${names(identical)}`)
}

if (!SHOW_ALL) console.log('\n（加 --all 可一并列出取值完全一致的纯复制项）')
