#!/usr/bin/env node
/**
 * 注释守门（AGENTS.md §八：注释写"为什么"，不写"做了什么"）。禁两类：
 *
 *   ① 过程叙事：形如 `（年-月-日 修，实测踩到）` 的括注 ——
 *      记的是"谁什么时候改的"，信息在 git log 里。
 *   ② 超长块：≥ 14 行的块里通常只剩 1–2 句是约束，其余是复述和铺陈。
 *
 * ⚠️ ② 用**预算**而不是硬阈值：现存长块还多，一次改完风险大，
 *    所以记下当前数量，只许减不许增。
 */
// 什么时候跑：每次改完代码（也在 npm test 链里）。输入：src / backend/src / backend/test / admin/src /
// packages / tests / scripts 下所有 .ts .vue .mjs .js；产出："超长块数量"与"日期叙事"清单，只读不写。
// 失败：有日期叙事、或超长块超过 scripts/comment-budget.json 的预算，就 exit 1。
// ⚠️ 自己写注释时别在注释正文里出现块注释的起止符，否则下面的块扫描会把它当真的块。
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = process.cwd()
const BUDGET_FILE = 'scripts/comment-budget.json'
/** 超过这个行数就算"超长块" */
const BLOCK_LIMIT = 14

const SKIP = new Set(['node_modules', 'dist', 'unpackage', '.git', '.scratch', 'prototype'])
const ALLOWED = ['.ts', '.vue', '.mjs', '.js']

/**
 * 递归收集要扫的文件。
 * @param dir 起始目录（src / backend/src / admin/src / packages / tests / backend/test / scripts）
 * @returns 绝对路径数组；node_modules、dist、unpackage、.git、.scratch、prototype 会被跳过
 */
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (ALLOWED.some((e) => name.endsWith(e))) out.push(p)
  }
  return out
}

/**
 * 注释块：`/* *\/`、`<!-- -->`、以及连续的单行 `//`。
 *
 * ⚠️ **扫之前先剥掉字符串字面量**：`'/*'` 这种写在字符串里的片段会被
 *    当成注释开头，然后一路吃掉后面的代码，凑出一个假的长块
 *    （实测 `check-css-dup.mjs` 里 `x.startsWith('/*')` 就骗过了第一版）。
 */
function stripStrings(src) {
  return src
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``')
}

function blocks(raw) {
  const src = stripStrings(raw)
  const found = []
  for (const m of src.matchAll(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g)) {
    found.push({ text: m[0], lines: m[0].split('\n').length })
  }
  // 连续的 // 行算一块
  const lines = src.split('\n')
  let run = 0
  for (const l of lines) {
    if (l.trim().startsWith('//')) run += 1
    else {
      if (run >= BLOCK_LIMIT) found.push({ text: '(连续 // 行)', lines: run })
      run = 0
    }
  }
  if (run >= BLOCK_LIMIT) found.push({ text: '(连续 // 行)', lines: run })
  return found
}

const DATE_NOTE = /[（(]20\d\d-\d\d-\d\d[^）)]*[）)]/

/**
 * 扫描范围。⚠️ 原来是 `src / backend/src / scripts` —— 后台（admin/src）、
 * 测试（tests / backend/test）、契约（packages）全部没扫，而这些地方的注释密度最高
 * （本次会话新增的 ~1400 行测试注释就是零覆盖）。
 * ⚠️ `node_modules` / `dist` / `.shots` 由 walk() 里的忽略规则挡掉。
 */
const files = [
  ...walk(join(ROOT, 'src')),
  ...walk(join(ROOT, 'backend', 'src')),
  ...walk(join(ROOT, 'admin', 'src')),
  ...walk(join(ROOT, 'packages')),
  ...walk(join(ROOT, 'tests')),
  ...walk(join(ROOT, 'backend', 'test')),
  ...walk(join(ROOT, 'scripts')),
]

let longBlocks = 0
const dateNotes = []
const longList = []
for (const f of files) {
  const rel = relative(ROOT, f)
  const src = readFileSync(f, 'utf8')
  for (const b of blocks(src)) {
    if (b.lines >= BLOCK_LIMIT) {
      longBlocks += 1
      longList.push(`${rel}  ${b.lines} 行`)
    }
  }
  for (const m of src.matchAll(new RegExp(DATE_NOTE, 'g'))) dateNotes.push(`${rel}: ${m[0]}`)
}

const budget = existsSync(join(ROOT, BUDGET_FILE))
  ? JSON.parse(readFileSync(join(ROOT, BUDGET_FILE), 'utf8'))
  : { longBlocks: Infinity }

let bad = false

if (dateNotes.length > 0) {
  bad = true
  console.log(`\n❌ 注释里有**过程叙事**（谁什么时候改的，git log 里有，代码里不用留）：${dateNotes.length} 处`)
  for (const d of dateNotes.slice(0, 5)) console.log(`    ${d}`)
}

if (longBlocks > budget.longBlocks) {
  bad = true
  console.log(`\n❌ 超长注释块变多了：${longBlocks} > 预算 ${budget.longBlocks}`)
  console.log(`    规矩：注释写"为什么"，≥${BLOCK_LIMIT} 行的块里通常只剩 1–2 句是约束`)
  for (const l of longList.slice(0, 8)) console.log(`    ${l}`)
}

if (bad) {
  console.log('\n  注释守门：不通过')
  process.exit(1)
}

console.log(`注释守门通过：没有日期叙事；超长块 ${longBlocks} 个（预算 ${budget.longBlocks}）`)

// `--update-budget` 用来在真的减少之后把预算收紧
if (process.argv.includes('--update-budget')) {
  writeFileSync(join(ROOT, BUDGET_FILE), JSON.stringify({ longBlocks }, null, 2) + '\n')
  console.log(`  预算已更新为 ${longBlocks}`)
}
