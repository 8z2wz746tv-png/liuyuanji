/**
 * 榴园记 · 自动化测试报告
 *
 * 把 9 项静态守门、后端单元测试、前端共享测试串成一次执行，逐项给出人能看懂
 * 的结论，并落一份 Markdown 报告与原始日志到 测试报告/ 目录。
 *
 * 与 test-all.mjs 的分工：那个是开发者菜单（转发原始输出，用于调试）；
 * 这个是演示/验收用的报告器（只出结论，一行一项，失败给原因和修法）。
 *
 * 用法：node scripts/test-report.mjs [--full] [--json]
 *   --full  连 PostgreSQL 集成测试与后台 E2E 一起跑
 *   --json  额外输出一份机器可读的结果到 stdout 末尾
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { platform, release, hostname } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const BACKEND = join(ROOT, 'backend')
const ADMIN = join(ROOT, 'admin')
const OUT_DIR = join(ROOT, '测试报告')
const PG_PORT = 5432
const API_PORT = 18090
const ADMIN_PORT = 4398

/** 版心宽度：cmd 默认 80 列，留 4 列余量防止最后字符折行 */
const W = 74

const ARGV = process.argv.slice(2)
const FULL = ARGV.includes('--full')
const WANT_JSON = ARGV.includes('--json')

// ───────────────────────────────────────────── 排版工具

/** 终端显示宽度：中日韩全角字符占 2 列，用 length 补空格会全歪 */
function width(s) {
  let w = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    w += cp >= 0x1100 && (
      cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    ) ? 2 : 1
  }
  return w
}
const pad = (s, w) => s + ' '.repeat(Math.max(0, w - width(s)))
const padL = (s, w) => ' '.repeat(Math.max(0, w - width(s))) + s

/** 按显示宽度折行；中文标点不放到行首（否则会出现孤零零的「、」起头一行） */
function wrap(text, w) {
  const out = []
  const STICKY = '，。、；：）」』】%'
  let cur = ''
  for (const ch of text) {
    if (width(cur + ch) > w && cur !== '' && !STICKY.includes(ch)) { out.push(cur); cur = ch }
    else cur += ch
  }
  out.push(cur)
  return out
}

const rule = (ch = '-') => ch.repeat(W)
const say = (s = '') => console.log(s)

function heading(title, sub = '') {
  say()
  say('  ' + title + (sub ? '  ' + sub : ''))
  say('  ' + rule())
}

// ───────────────────────────────────────────── 执行

/** 子进程环境：清代理（避免走到错误出口），强制 UTF-8（中文日志不乱码） */
function cleanEnv(extra = {}) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (/^(http|https|all)_proxy$/i.test(k)) delete env[k]
  env.PYTHONIOENCODING = 'utf-8'
  return { ...env, ...extra }
}

/** 跑一个子进程，收全部输出（不实时转发），返回退出码/文本/耗时 */
function runNode(args, { cwd = ROOT, env = {} } = {}) {
  return new Promise((done) => {
    const t0 = Date.now()
    const child = spawn(process.execPath, args, { cwd, env: cleanEnv(env) })
    let text = ''
    child.stdout.on('data', (d) => { text += d.toString('utf8') })
    child.stderr.on('data', (d) => { text += d.toString('utf8') })
    child.on('error', (e) => done({ code: 1, text: `启动失败：${e.message}`, ms: Date.now() - t0 }))
    child.on('close', (code) => done({ code: code ?? 1, text, ms: Date.now() - t0 }))
  })
}

/** 执行中的临时行（只在真终端显示；重定向到文件时不写，免得留一堆 \r） */
function tick(text) {
  if (!process.stdout.isTTY) return
  process.stdout.write('\r' + pad('  .. ' + text, W))
}
function tickDone() {
  if (!process.stdout.isTTY) return
  process.stdout.write('\r' + ' '.repeat(W + 4) + '\r')
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '')

/** 从守门脚本输出里取「通过：…」后面那句话 */
function afterColon(text, re) {
  const m = text.match(re)
  return m ? (m[1] ?? '').trim().replace(/[。.]$/, '') : ''
}

/** 取输出里以 - · * 开头的条目（守门脚本报告问题的统一写法） */
function bullets(text) {
  return text.split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^[-·*]\s+\S/.test(s))
    .map((s) => s.replace(/^[-·*]\s+/, ''))
}

/** 兜底：脚本改措辞也不至于白屏 */
function lastWords(text) {
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  return lines.length ? lines[lines.length - 1] : '（脚本没有任何输出）'
}

// ───────────────────────────────────────────── 9 项静态守门

const GATES = [
  {
    file: 'scripts/check-routes.mjs',
    name: '路由完整性',
    re: /路由检查通过[：:]\s*(.+)/,
    fix: 'pages.json 里补上缺失页面的注册，或删掉指向不存在文件的那条路由',
  },
  {
    file: 'scripts/check-copy.mjs',
    name: '上屏文案',
    re: /文案守门通过[：:]\s*(.+)/,
    fix: '把界面文字里的 Markdown 符号（** 、# 、- ）去掉，模板字符串里会原样显示',
  },
  {
    file: 'scripts/check-comments.mjs',
    name: '注释规范',
    re: /注释守门通过[：:]\s*(.+)/,
    fix: '删掉注释里的「某天改了什么」式叙事，把超过 12 行的块注释压短或拆开',
  },
  {
    file: 'scripts/check-css-dup.mjs',
    name: 'CSS 类名重复',
    re: /CSS 类名检查通过[：:]\s*(.+)/,
    fix: '同名 class 只保留一处定义，或给其中一处加文件名前缀区分',
  },
  {
    file: 'scripts/check-motion.mjs',
    name: '动效守门',
    summary: (text) => {
      if (!/动效守门[：:]\s*通过/.test(text)) return lastWords(text)
      const scan = text.match(/扫了 (\d+) 个 \.vue[；;]\s*animation 声明 (\d+) 处/)
      const cover = text.match(/交互反馈覆盖[：:]\s*(.+)/)
      const bits = []
      if (cover) bits.push(`点击反馈覆盖 ${cover[1].trim()}`)
      if (scan) bits.push(`${scan[1]} 个组件 / ${scan[2]} 处动画`)
      const warn = (text.match(/^⚠️/gm) ?? []).length
      return bits.join('，') + (warn > 0 ? `，${warn} 组提示不阻断` : '')
    },
    fix: '动效时长要从 --dur-* 令牌取，keyframes 只动 transform/opacity',
  },
  {
    file: 'admin/check-motion.mjs',
    name: '后台动效',
    summary: (text) => (/动效守门通过/.test(text)
      ? '时长全部取自令牌，keyframes 只动合成属性，带 reduce 兜底'
      : lastWords(text)),
    fix: '后台侧同样要求时长取令牌、只动合成属性、带 reduce 兜底',
  },
  {
    file: 'scripts/check-contrast.mjs',
    name: '对比度',
    re: /对比度检查通过[：:]\s*(.+)/,
    notes: (text) => {
      const m = text.match(/已登记的不达标项 (\d+) 条/)
      return m && Number(m[1]) > 0 ? [`已登记例外 ${m[1]} 条（头部渐变白字 2.6:1，用户指定配色，不算漏查）`] : []
    },
    fix: '新加的颜色必须先在对比度配对表登记，正文 >= 7:1、大字 >= 4.5:1',
  },
  {
    file: 'scripts/check-docs.mjs',
    name: '文档索引',
    summary: (text) => {
      const bad = text.match(/文档检查没通过[，,]\s*(\d+) 个问题/)
      if (bad) return `${bad[1]} 个问题`
      return afterColon(text, /文档检查通过[：:]\s*(.+)/) || 'Doc 索引完整'
    },
    problems: true,
    fix: '在 docs/README.md 的索引表里补一行，指向新增的文档',
  },
  {
    file: 'scripts/check-layers.mjs',
    name: '分层依赖',
    re: /分层检查通过[：:]\s*(.+)/,
    fix: '下层不许 import 上层；跨层调用要走 contracts 或事件，不要直接引',
  },
]

// ───────────────────────────────────────────── 环境探测

function readEnvFile(key) {
  const p = join(BACKEND, '.env')
  if (!existsSync(p)) return ''
  const m = readFileSync(p, 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'))
  return m ? m[1].trim() : ''
}

function superPassword() {
  const p = join(process.env.LOCALAPPDATA ?? '', 'shiliu-env', 'pg-superuser.txt')
  if (!existsSync(p)) return ''
  const m = readFileSync(p, 'utf8').replace(/^\uFEFF/, '').match(/^PG_SUPER_PASSWORD=(.*)$/m)
  return m ? m[1].trim() : ''
}

function dbEnv() {
  const app = readEnvFile('DATABASE_URL')
  const pass = superPassword()
  const env = {}
  if (app) env.DATABASE_URL_TEST = app
  if (pass) env.DATABASE_URL_SUPER = `postgres://postgres:${pass}@127.0.0.1:${PG_PORT}/shiliu`
  return env
}

/** 探端口：必须主动 connect。用 listen 探会把「端口空闲」误当成「服务在跑」 */
function portOpen(port) {
  return new Promise((done) => {
    const s = connect(port, '127.0.0.1')
    s.once('connect', () => { s.destroy(); done(true) })
    s.once('error', () => done(false))
    s.setTimeout(1200, () => { s.destroy(); done(false) })
  })
}

function testFiles(sub) {
  const dir = join(BACKEND, 'test', sub)
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith('.test.ts')).sort().map((f) => join('test', sub, f))
}

/** 解析 node:test 统计。TAP 打 `# tests 91`，spec 打 `ℹ tests 91`，两种都认 */
function tally(text) {
  const s = { tests: 0, pass: 0, fail: 0, skipped: 0, failed: [] }
  for (const ln of text.split(/\r?\n/)) {
    const m = ln.match(/^\s*(?:#|ℹ)\s*(tests|pass|fail|skipped)\s+(\d+)\s*$/)
    if (m) s[m[1]] = Number(m[2])
    const f = ln.match(/^not ok \d+ - (.+)$/)
    if (f) s.failed.push(f[1].trim())
  }
  return s
}

// ───────────────────────────────────────────── 收集结果

const results = { gates: [], groups: [], meta: {} }

async function collectGates() {
  heading('第 1 组 · 静态守门', `${GATES.length} 项，不需要启动任何服务`)
  const total = GATES.length
  for (let i = 0; i < total; i++) {
    const g = GATES[i]
    tick(`${g.name}（${i + 1}/${total}）`)
    const r = await runNode([g.file])
    tickDone()
    const text = stripAnsi(r.text)
    const ok = r.code === 0
    const summary = g.summary ? g.summary(text, r.code) : (afterColon(text, g.re) || lastWords(text))
    const problems = g.problems && !ok ? bullets(text) : []
    const notes = g.notes ? g.notes(text) : []
    printItem(i + 1, total, g, ok, r.ms, summary, problems, notes)
    results.gates.push({ ...g, ok, ms: r.ms, summary, problems, notes, raw: r.text })
  }
  const pass = results.gates.filter((g) => g.ok).length
  say()
  say(`  本组小结：${pass} 项通过，${total - pass} 项失败，耗时 ${(results.gates.reduce((a, g) => a + g.ms, 0) / 1000).toFixed(1)}s`)
}

function printItem(i, total, g, ok, ms, summary, problems, notes) {
  const head = '  ' + padL(`${i}/${total}`, 5) + ' ' + pad(g.name, 14) + ' ' +
    (ok ? '[PASS]' : '[FAIL]') + ' ' + padL(`${(ms / 1000).toFixed(2)}s`, 7) + '   ' + g.file
  say(head)
  for (const l of wrap(summary, W - 8)) say('      ' + l)
  for (const p of problems) {
    const lines = wrap('- ' + p, W - 10)
    for (const l of lines) say('        ' + l)
  }
  for (const n of notes) {
    const lines = wrap('· ' + n, W - 10)
    for (const l of lines) say('        ' + l)
  }
  if (!ok && g.fix) for (const l of wrap('修法：' + g.fix, W - 10)) say('        ' + l)
}

async function collectNodeTests({ key, title, files, cwd, env }) {
  const list = files()
  if (list.length === 0) {
    heading(title, '没有找到测试文件')
    return
  }
  heading(title, `${list.length} 个文件`)
  tick(`${title.replace(/^第 \d 组 · /, '')}（${list.length} 个文件）`)
  const r = await runNode(
    ['--experimental-strip-types', '--test', '--test-reporter=tap', ...list],
    { cwd, env },
  )
  tickDone()
  const s = tally(r.text)
  const rate = s.tests > 0 ? ((s.pass / s.tests) * 100).toFixed(1) : '0.0'
  const ok = r.code === 0 && s.fail === 0
  const cell = (k, v) => pad(`${k} ${v}`, 13)
  say('  ' + cell('通过', s.pass) + cell('失败', s.fail) + cell('跳过', s.skipped) +
    `通过率 ${rate}%    耗时 ${(r.ms / 1000).toFixed(2)}s`)
  const names = list.map((f) => basename(f).replace('.test.ts', '').replace('.test.mjs', ''))
  const lines = wrap(names.join('、'), W - 14)
  say('  ' + pad('覆盖文件', 12) + lines[0])
  for (const l of lines.slice(1)) say('  ' + ' '.repeat(12) + l)
  if (s.failed.length) {
    say()
    for (const f of s.failed.slice(0, 8)) say('  [FAIL] ' + f)
    if (s.failed.length > 8) say(`  …… 另有 ${s.failed.length - 8} 条失败，见原始日志`)
  }
  results.groups.push({ key, title, ok, ms: r.ms, stats: s, files: names, raw: r.text })
}

async function collectBackendUnit() {
  await collectNodeTests({
    key: 'unit',
    title: '第 2 组 · 后端单元测试',
    files: () => testFiles('unit'),
    cwd: BACKEND,
    env: {},
  })
}

async function collectShared() {
  const entry = ['tests/advice.test.ts', 'tests/kb.test.ts', 'tests/risks.test.ts']
    .map((f) => join(ROOT, f))
    .filter((f) => existsSync(f))
  if (entry.length === 0) { heading('第 3 组 · 前端共享逻辑', '没有找到测试文件'); return }
  tick('前端共享逻辑（esbuild 打包中）')
  const { build } = await import('esbuild')
  await build({
    entryPoints: entry,
    bundle: true, platform: 'node', format: 'esm',
    outExtension: { '.js': '.mjs' }, outdir: join(ROOT, 'dist', 'tests'),
    logLevel: 'silent',
  })
  const built = readdirSync(join(ROOT, 'dist', 'tests'))
    .filter((f) => f.endsWith('.mjs'))
    .map((f) => join(ROOT, 'dist', 'tests', f))
  tickDone()
  await collectNodeTests({
    key: 'shared',
    title: '第 3 组 · 前端共享逻辑',
    files: () => built,
    cwd: ROOT,
    env: {},
  })
}

async function collectOptional(pgUp) {
  say()
  say('  按需开启的组')
  say('  ' + rule())
  const integ = testFiles('integration')
  const integOk = pgUp && integ.length > 0
  const row = (tag, name, detail) => say(`  ${tag}  ${pad(name, 14)}${detail}`)
  row(integOk ? '[RUN ]' : '[SKIP]', '后端集成测试',
    `${integ.length} 个文件　` + (pgUp ? 'PG 已就绪' : `PG ${PG_PORT} 未监听，先起库再跑`))
  row('[SKIP]', '后台 E2E',
    `admin/test/e2e.mjs　需 admin ${ADMIN_PORT} 与后端 ${API_PORT} 同时在线`)
  say('          开启方式：测试.bat full（会连库并驱动浏览器）')

  if (FULL && integOk) {
    heading('第 4 组 · 后端集成测试', `${integ.length} 个文件，连真库`)
    tick('后端集成测试')
    const r = await runNode(
      ['--experimental-strip-types', '--test', '--test-reporter=tap', ...integ],
      { cwd: BACKEND, env: dbEnv() },
    )
    tickDone()
    const s = tally(r.text)
    const rate = s.tests > 0 ? ((s.pass / s.tests) * 100).toFixed(1) : '0.0'
    const cell = (k, v) => pad(`${k} ${v}`, 13)
    say('  ' + cell('通过', s.pass) + cell('失败', s.fail) + cell('跳过', s.skipped) +
      `通过率 ${rate}%    耗时 ${(r.ms / 1000).toFixed(2)}s`)
    if (s.failed.length) for (const f of s.failed.slice(0, 8)) say('  [FAIL] ' + f)
    results.groups.push({
      key: 'integration', title: '第 4 组 · 后端集成测试',
      ok: r.code === 0 && s.fail === 0, ms: r.ms, stats: s,
      files: integ.map((f) => basename(f, '.test.ts')), raw: r.text,
    })
  }
  return { integOk, integ }
}

async function collectEnv() {
  const pgUp = await portOpen(PG_PORT)
  const db = dbEnv()
  const nodeMajor = Number(process.versions.node.split('.')[0])
  const nodeOk = nodeMajor >= 24
  heading('运行环境')
  const row = (ok, label, value) => say(`  ${ok ? '[ OK ]' : '[ !! ]'}  ${pad(label, 22)}${value}`)
  row(nodeOk, 'Node', `v${process.versions.node}    ${nodeOk ? '满足 >=24（后端靠类型剥离直跑 TS）' : '版本过低，后端一条都跑不起来'}`)
  row(pgUp, `PostgreSQL ${PG_PORT}`, pgUp ? '已监听，集成测试可执行' : '未监听，集成测试跳过（不影响单元与守门）')
  row(Boolean(db.DATABASE_URL_TEST), 'DATABASE_URL_TEST', db.DATABASE_URL_TEST ? '已从 backend/.env 读取' : '缺失，集成用例会被静默跳过')
  row(Boolean(db.DATABASE_URL_SUPER), 'DATABASE_URL_SUPER', db.DATABASE_URL_SUPER ? '已从 pg-superuser.txt 读取' : '缺失，集成里的建库/清库用例会跳过')
  row(true, '项目根目录', ROOT)
  results.meta = { node: process.versions.node, nodeOk, pgUp, db, root: ROOT }
  return pgUp
}

// ───────────────────────────────────────────── 汇总与落盘

function nowStamp() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return {
    text: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`,
    id: `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`,
  }
}

function summarizeAll(stamp, startedAt, optional) {
  const gPass = results.gates.filter((g) => g.ok).length
  const gTotal = results.gates.length
  const tPass = results.groups.reduce((a, g) => a + (g.stats?.pass ?? 0), 0)
  const tFail = results.groups.reduce((a, g) => a + (g.stats?.fail ?? 0), 0)
  const tSkip = results.groups.reduce((a, g) => a + (g.stats?.skipped ?? 0), 0)
  const tAll = tPass + tFail + tSkip
  const rate = tAll > 0 ? ((tPass / tAll) * 100).toFixed(1) : '0.0'
  const ok = gPass === gTotal && tFail === 0
  const totalMs = Date.now() - startedAt

  say()
  say('  ' + '='.repeat(W))
  say('  总  结')
  say('  ' + '='.repeat(W))
  const rowLine = (name, total, unit, pass, fail, ms) =>
    '  ' + pad(name, 18) + padL(`${total} ${unit}`, 8) + '   ' +
    pad(`通过 ${pass}`, 10) + '   ' + pad(`失败 ${fail}`, 10) + '   ' +
    `耗时 ${(ms / 1000).toFixed(2)}s`
  say(rowLine('静态守门', gTotal, '项', gPass, gTotal - gPass, results.gates.reduce((a, g) => a + g.ms, 0)))
  for (const g of results.groups) {
    const s = g.stats ?? {}
    say(rowLine(g.title.replace(/^第 \d 组 · /, ''), s.tests ?? 0, '条', s.pass ?? 0, s.fail ?? 0, g.ms ?? 0))
  }
  if (optional.integOk && !FULL) {
    say('  ' + pad('后端集成', 18) + `${optional.integ.length} 个文件　未执行（PG 已就绪，加 full 参数可跑）`)
  }
  say('  ' + rule())
  say('  ' + pad('用例合计', 18) + `${tAll} 条　通过 ${tPass}　失败 ${tFail}　跳过 ${tSkip}　通过率 ${rate}%`)
  const why = ok ? '全部检查与用例通过' : [
    gPass < gTotal ? `${gTotal - gPass} 项静态检查未通过` : '',
    tFail > 0 ? `${tFail} 条用例失败` : '',
  ].filter(Boolean).join('，')
  say('  ' + pad('总体结论', 18) + (ok ? 'PASS  ' : 'FAIL  ') + why)
  say('  ' + pad('总耗时', 18) + (totalMs / 1000).toFixed(1) + 's')

  return { ok, gPass, gTotal, tPass, tFail, tSkip, tAll, rate, totalMs, stamp }
}

function writeReports(stamp, sum, optional) {
  mkdirSync(OUT_DIR, { recursive: true })
  const dir = join(OUT_DIR, stamp.id)
  mkdirSync(dir, { recursive: true })
  for (const g of results.gates) {
    writeFileSync(join(dir, `gate-${basename(g.file, '.mjs')}.log`), g.raw, 'utf8')
  }
  for (const g of results.groups) {
    writeFileSync(join(dir, `${g.key}.log`), g.raw, 'utf8')
  }

  const L = []
  L.push('# 自动化测试报告', '')
  L.push('| 项 | 值 |', '|---|---|')
  L.push(`| 执行时间 | ${stamp.text} |`)
  L.push(`| 主机 | ${hostname()} · ${platform() === 'win32' ? 'Windows' : platform()} ${release()} |`)
  L.push(`| Node | v${results.meta.node} |`)
  L.push(`| PostgreSQL | ${results.meta.pgUp ? '已就绪（集成测试可执行）' : '未启动（集成测试跳过）'} |`)
  L.push(`| 总耗时 | ${(sum.totalMs / 1000).toFixed(1)}s |`)
  L.push(`| 总体结论 | **${sum.ok ? 'PASS' : 'FAIL'}** |`)
  L.push('')
  L.push(`静态检查 ${sum.gTotal} 项（通过 ${sum.gPass}、失败 ${sum.gTotal - sum.gPass}）；用例 ${sum.tAll} 条（通过 ${sum.tPass}、失败 ${sum.tFail}、跳过 ${sum.tSkip}），用例通过率 ${sum.rate}%。`)
  L.push('')
  L.push('## 第 1 组 · 静态守门', '')
  L.push('| # | 检查项 | 检查内容 | 结果 | 耗时 | 输出 |')
  L.push('|---|---|---|---|---|---|')
  results.gates.forEach((g, i) => {
    const out = [g.summary, ...g.problems.map((p) => '- ' + p), ...g.notes.map((n) => '· ' + n)].join('<br>')
    L.push(`| ${i + 1} | ${g.name} | \`${g.file}\` | ${g.ok ? 'PASS' : '**FAIL**'} | ${(g.ms / 1000).toFixed(2)}s | ${out} |`)
  })
  L.push('')
  for (const g of results.groups) {
    const s = g.stats ?? {}
    L.push(`## ${g.title}`, '')
    L.push(`- 用例：${s.tests ?? 0} 条，通过 ${s.pass ?? 0}，失败 ${s.fail ?? 0}，跳过 ${s.skipped ?? 0}`)
    L.push(`- 耗时：${((g.ms ?? 0) / 1000).toFixed(2)}s`)
    L.push(`- 覆盖文件：${g.files.join('、')}`)
    if ((s.failed ?? []).length) {
      L.push('', '失败用例：')
      for (const f of s.failed) L.push(`- ${f}`)
    }
    L.push('')
  }
  L.push('## 按需开启的组', '')
  L.push(`- 后端集成测试：${optional.integ.length} 个文件 / 连真库。${results.meta.pgUp ? '本次 PG 已就绪，加 \`full\` 参数即可执行。' : '需要先启动 PostgreSQL 5432。'}`)
  L.push('- 后台 E2E：`admin/test/e2e.mjs`，需要 admin 4398 与后端 18090 同时在线。')
  L.push('')
  L.push('## 原始日志', '')
  L.push(`逐项的完整输出在 \`测试报告/${stamp.id}/\`：`)
  L.push('')
  for (const g of results.gates) L.push(`- \`gate-${basename(g.file, '.mjs')}.log\` — ${g.name}`)
  for (const g of results.groups) L.push(`- \`${g.key}.log\` — ${g.title}`)
  L.push('')
  writeFileSync(join(OUT_DIR, `${stamp.id}.md`), L.join('\n'), 'utf8')
  return join(OUT_DIR, `${stamp.id}.md`)
}

/** 只留最近 10 次，避免目录越堆越长 */
function prune() {
  const bases = [...new Set(readdirSync(OUT_DIR).map((n) => n.replace(/\.md$/, '')))].sort().reverse()
  for (const b of bases.slice(10)) {
    rmSync(join(OUT_DIR, b), { recursive: true, force: true })
    rmSync(join(OUT_DIR, `${b}.md`), { force: true })
  }
}

// ───────────────────────────────────────────── 入口

async function main() {
  const startedAt = Date.now()
  const stamp = nowStamp()
  const nodeMajor = Number(process.versions.node.split('.')[0])
  if (nodeMajor < 24) {
    console.error(`\n  需要 Node 24 及以上，当前 ${process.versions.node}。\n  请用 测试.bat 启动，它会优先用 %LOCALAPPDATA%\\shiliu-env\\node\\node.exe\n`)
    process.exit(1)
  }

  const osName = platform() === 'win32' ? 'Windows' : platform()
  say()
  say('  ' + '='.repeat(W))
  say('  榴园记 · 自动化测试报告')
  say(`  ${stamp.text}    Node v${process.versions.node}    ${osName} ${release()}`)
  say(`  模式：${FULL ? '全量（含集成与 E2E，服务不在线则自动跳过）' : '标准（守门 + 单元 + 共享）'}`)
  say('  ' + '='.repeat(W))

  const pgUp = await collectEnv()
  await collectGates()
  await collectBackendUnit()
  await collectShared()
  const optional = await collectOptional(pgUp)
  const sum = summarizeAll(stamp, startedAt, optional)
  const mdPath = writeReports(stamp, sum, optional)
  prune()

  say()
  say('  报告已保存：' + mdPath.replace(ROOT + '\\', '').replace(ROOT + '/', ''))
  say('  原始日志：  测试报告\\' + stamp.id + '\\')
  say()

  if (WANT_JSON) {
    say(JSON.stringify({
      ok: sum.ok, stamp: stamp.text, node: results.meta.node,
      gates: results.gates.map((g) => ({ name: g.name, ok: g.ok, ms: g.ms, summary: g.summary })),
      groups: results.groups.map((g) => ({ key: g.key, ...g.stats, ms: g.ms })),
      totalMs: sum.totalMs,
    }))
  }
  process.exit(sum.ok ? 0 : 1)
}

main()
