/**
 * 榴园记 · 一键测试（交互菜单 / 非交互入口）
 *
 * 逻辑在这儿而不是 .bat：.bat 在开发机上无法被真实验证（%errorlevel% 在 if 块里
 * 取旧值、choice 误判、中文乱码），所以 .bat 只负责找到 Node 24 再启动本文件。
 *
 * 用法：node scripts/test-all.mjs [--check | --run all|backend|unit|front|static|e2e]
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const BACKEND = join(ROOT, 'backend')
const ADMIN = join(ROOT, 'admin')

const NODE_MAJOR = Number(process.versions.node.split('.')[0])
const PG_PORT = 5432

/** 根 npm test 链里跑的 6 个守门（顺序跟 package.json 一致） */
const GATES_CI = [
  ['scripts/check-routes.mjs', '路由完整性'],
  ['scripts/check-copy.mjs', '上屏文案'],
  ['scripts/check-comments.mjs', '注释规范'],
  ['scripts/check-css-dup.mjs', 'CSS 类名重复'],
  ['scripts/check-motion.mjs', '动效守门'],
  ['admin/check-motion.mjs', '后台动效'],
]

/** 存在但没纳入 npm test 的 3 个守门 —— 不跑就等于没有 */
const GATES_EXTRA = [
  ['scripts/check-contrast.mjs', '对比度'],
  ['scripts/check-docs.mjs', '文档索引'],
  ['scripts/check-layers.mjs', '分层依赖'],
]

const SHARED_TESTS = ['advice', 'kb', 'risks'].map((n) => join('tests', `${n}.test.ts`))

// ───────────────────────────────────────────── 基础工具

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', red: '\x1b[31m',
  green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m', bold: '\x1b[1m',
}

/** 终端显示宽度：中文/全角占 2 列。用 length 补空格在中文下会全歪 */
function width(s) {
  let w = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    w += (cp >= 0x1100 && (cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x20000 && cp <= 0x3fffd))) ? 2 : 1
  }
  return w
}
const pad = (s, w) => s + ' '.repeat(Math.max(0, w - width(s)))

/** 子进程环境：清代理（否则某些依赖走错出口），强制 UTF-8（中文日志不乱码） */
function childEnv(extra = {}) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) {
    if (/^(http|https|all)_proxy$/i.test(k)) delete env[k]
  }
  env.PYTHONIOENCODING = 'utf-8'
  return { ...env, ...extra }
}

/**
 * 跑一个子进程，输出实时转发。
 * 返回 { code, text } —— text 用于事后解析统计，不靠人眼数。
 */
function run(cmd, args, { cwd = ROOT, env = {}, label = '', quiet = false } = {}) {
  return new Promise((done) => {
    if (label && !quiet) console.log(`\n  ${C.cyan}▸ ${label}${C.reset}\n  ${C.dim}${'─'.repeat(64)}${C.reset}`)
    const p = spawn(cmd, args, { cwd, env: childEnv(env), shell: false })
    let buf = ''
    const onData = (d) => {
      const s = d.toString('utf8')
      buf += s
      if (quiet) return
      // 进度条用 \r 刷新，整行转发会刷成瀑布，只留最后一段
      for (const line of s.split('\n')) {
        const t = line.includes('\r') ? line.split('\r').pop() : line
        if (t.trim()) process.stdout.write('  ' + t.replace(/\s+$/, '') + '\n')
      }
    }
    p.stdout.on('data', onData)
    p.stderr.on('data', onData)
    p.on('close', (code) => {
      if (label && !quiet) console.log(`  ${C.dim}${'─'.repeat(64)}${C.reset}`)
      done({ code: code ?? 1, text: buf })
    })
    p.on('error', (e) => done({ code: 1, text: `spawn 失败：${e.message}` }))
  })
}

/**
 * 解析测试统计。
 * ⚠️ Node 22 的 TAP reporter 打 `# tests 334`，Node 24 默认 spec reporter 打 `ℹ tests 334`，
 *    两种都要认，否则换了 Node 版本就统计成 0。
 */
function parseStats(text) {
  const s = { tests: 0, pass: 0, fail: 0, skipped: 0 }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:#|ℹ)\s*(tests|pass|fail|skipped)\s+(\d+)\s*$/)
    if (m) s[m[1]] = Number(m[2])
  }
  return s
}

/** 收集某目录下的 .test.ts，返回相对 BACKEND 的路径。
 *  自己 readdir 而不是让 shell 展开 `test/unit/*.test.ts`：cmd 不做 glob 展开，
 *  npm 脚本能跑只是因为 shell 不同，这里显式传文件列表才跨平台。 */
function testFiles(sub) {
  const dir = join(BACKEND, 'test', sub)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.test.ts'))
    .sort()
    .map((f) => join('test', sub, f))
}

// ───────────────────────────────────────────── 环境探测

function readBackendEnv(key) {
  const p = join(BACKEND, '.env')
  if (!existsSync(p)) return ''
  const m = readFileSync(p, 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'))
  return m ? m[1].trim() : ''
}

function superPassword() {
  const p = join(process.env.LOCALAPPDATA ?? '', 'shiliu-env', 'pg-superuser.txt')
  if (!existsSync(p)) return ''
  // 文件带 UTF-8 BOM，不剥掉密码前面会多一个字符，连接直接认证失败
  const t = readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
  const m = t.match(/^PG_SUPER_PASSWORD=(.*)$/m)
  return m ? m[1].trim() : ''
}

/** 给后端集成测试的两个连接串。缺任何一个，219 条会被静默 skip —— 结果就是假的 */
function testDbEnv() {
  const app = readBackendEnv('DATABASE_URL')
  const pass = superPassword()
  const env = {}
  if (app) env.DATABASE_URL_TEST = app
  if (pass) env.DATABASE_URL_SUPER = `postgres://postgres:${pass}@127.0.0.1:${PG_PORT}/shiliu`
  return env
}

function pgReady() {
  // ⚠️ 不能用 server.listen 探端口：listen 成功恰恰说明端口**空闲**（PG 没起），
  //    端口被占时 listen 反而报 EADDRINUSE。只有主动 connect 才知道有没有人在听。
  return new Promise((done) => {
    const s = connect(PG_PORT, '127.0.0.1')
    s.once('connect', () => { s.destroy(); done(true) })
    s.once('error', () => done(false))
    s.setTimeout(1500, () => { s.destroy(); done(false) })
  })
}

async function envInfo() {
  const db = testDbEnv()
  const unit = testFiles('unit')
  const integ = testFiles('integration')
  const contract = testFiles('contract')
  return {
    node: process.versions.node,
    nodeOk: NODE_MAJOR >= 24,
    pg: await pgReady(),
    hasApp: Boolean(db.DATABASE_URL_TEST),
    hasSuper: Boolean(db.DATABASE_URL_SUPER),
    counts: { unit: unit.length, integration: integ.length, contract: contract.length },
    shared: SHARED_TESTS.filter((f) => existsSync(join(ROOT, f))).length,
  }
}

async function check({ verbose = true } = {}) {
  const i = await envInfo()
  let ok = true
  if (verbose) console.log(`\n  ── 环境 ${'─'.repeat(50)}`)
  const nodeTag = i.nodeOk ? `${C.green}[OK]${C.reset}` : `${C.red}[X]${C.reset}`
  if (!i.nodeOk) ok = false
  if (verbose) {
    console.log(`  ${nodeTag} Node ${i.node}${i.nodeOk ? '' : '  ← 项目要求 >=24（后端靠 Node 24 的类型剥离直接跑 TS）'}`)
    const pgTag = i.pg ? `${C.green}[OK]${C.reset}` : `${C.yellow}[!]${C.reset}`
    console.log(`  ${pgTag} PostgreSQL 127.0.0.1:${PG_PORT}${i.pg ? '' : '  未监听 → 245 条集成测试会全挂，先去起库'}`)
    const appTag = i.hasApp ? `${C.green}[OK]${C.reset}` : `${C.yellow}[!]${C.reset}`
    console.log(`  ${appTag} DATABASE_URL_TEST${i.hasApp ? '（取自 backend/.env）' : '  缺失 → 219 条会被静默 skip，结果不可信'}`)
    const supTag = i.hasSuper ? `${C.green}[OK]${C.reset}` : `${C.yellow}[!]${C.reset}`
    console.log(`  ${supTag} DATABASE_URL_SUPER${i.hasSuper ? '' : '  缺失（读不到 pg-superuser.txt）'}`)
    console.log(`\n  ── 用例分布 ${'─'.repeat(46)}`)
    console.log(`  单元   ${i.counts.unit} 个文件`)
    console.log(`  集成   ${i.counts.integration} 个文件`)
    console.log(`  契约   ${i.counts.contract} 个文件${i.counts.contract === 0 ? '（故意留空，等 OpenAPI 生成链）' : ''}`)
    console.log(`  共享   ${i.shared} 个文件（根 tests/）`)
    console.log(`  守门   ${GATES_CI.length + GATES_EXTRA.length} 项脚本`)
    console.log()
  }
  return ok
}

// ───────────────────────────────────────────── 各个测试套件

async function runBackend({ unitOnly = false } = {}) {
  const subs = unitOnly ? ['unit'] : ['unit', 'integration', 'contract']
  const files = subs.flatMap(testFiles)
  if (files.length === 0) return { name: '后端', code: 1, stats: {}, skip: true }
  const label = unitOnly ? `后端单元（${files.length} 个文件）` : `后端全部（${files.length} 个文件）`
  const r = await run(process.execPath, ['--experimental-strip-types', '--test', ...files], {
    cwd: BACKEND, env: unitOnly ? {} : testDbEnv(), label,
  })
  return { name: unitOnly ? '后端单元' : '后端全部', ...r, stats: parseStats(r.text) }
}

/** 逐个跑守门，不短路。
 *  根目录 npm test 是 `check-routes && check-copy && ... && node --test`，
 *  前面任何一个红了，后面 40 条共享测试一条都不跑（实测 check-motion 一红，
 *  "前端测试通过"这件事根本没被验证过）。所以这里分组跑、各自记结果。 */
async function runGates() {
  const out = []
  for (const [script, name] of [...GATES_CI, ...GATES_EXTRA]) {
    const r = await run(process.execPath, [script], { label: `守门 · ${name}`, quiet: false })
    out.push({ name, code: r.code })
  }
  const failed = out.filter((g) => g.code !== 0)
  return { name: '静态守门', code: failed.length ? 1 : 0, gates: out, failed }
}

async function runShared() {
  // esbuild 用 JS API 而不是命令行：不经过 shell，中文路径和空格都不用管
  const { build } = await import('esbuild')
  await build({
    entryPoints: SHARED_TESTS.map((f) => join(ROOT, f)),
    bundle: true, platform: 'node', format: 'esm',
    outExtension: { '.js': '.mjs' }, outdir: join(ROOT, 'dist', 'tests'),
    logLevel: 'silent',
  })
  const files = readdirSync(join(ROOT, 'dist', 'tests')).filter((f) => f.endsWith('.mjs'))
  const r = await run(process.execPath, ['--test', ...files.map((f) => join('dist', 'tests', f))], {
    label: `前端共享逻辑（${files.length} 个文件）`,
  })
  return { name: '前端共享', ...r, stats: parseStats(r.text) }
}

async function runE2E() {
  if (!existsSync(join(ADMIN, 'test', 'e2e.mjs'))) {
    console.log('\n  [X] 找不到 admin/test/e2e.mjs')
    return { name: 'E2E', code: 1 }
  }
  const r = await run(process.execPath, [join('test', 'e2e.mjs')], { cwd: ADMIN, label: '后台 E2E' })
  return { name: 'E2E', ...r }
}

// ───────────────────────────────────────────── 汇总

function summarize(parts) {
  console.log(`\n  ${C.bold}${'═'.repeat(66)}${C.reset}`)
  console.log(`  ${C.bold}结果汇总${C.reset}`)
  console.log(`  ${C.bold}${'═'.repeat(66)}${C.reset}`)
  let tp = 0, tf = 0, ts = 0
  for (const p of parts) {
    if (p.skip) { console.log(`  ${pad(p.name, 12)} ${C.dim}跳过（没找到测试文件）${C.reset}`); continue }
    if (p.gates) {
      const okg = p.gates.length - p.failed.length
      const tag = p.code === 0 ? `${C.green}通过${C.reset}` : `${C.red}${p.failed.length} 项失败${C.reset}`
      console.log(`  ${pad(p.name, 12)} ${okg}/${p.gates.length} 项  ${tag}`)
      if (p.failed.length) for (const f of p.failed) console.log(`  ${' '.repeat(14)}${C.red}✖ ${f.name}${C.reset}`)
      continue
    }
    const s = p.stats ?? {}
    if (s.tests === 0) {
      const tag = p.code === 0 ? `${C.green}通过${C.reset}` : `${C.red}失败${C.reset}`
      console.log(`  ${pad(p.name, 12)} ${tag}（无 node:test 统计）`)
      continue
    }
    tp += s.pass; tf += s.fail; ts += s.skipped
    const rate = ((s.pass / s.tests) * 100).toFixed(1)
    const color = s.fail === 0 ? C.green : C.red
    console.log(`  ${pad(p.name, 12)} ${String(s.tests).padStart(3)} 条  ` +
      `${C.green}过 ${s.pass}${C.reset}  ${color}挂 ${s.fail}${C.reset}  ` +
      `${C.dim}跳 ${s.skipped}${C.reset}  ${color}${rate}%${C.reset}`)
  }
  if (tp + tf > 0) {
    const rate = ((tp / (tp + tf)) * 100).toFixed(1)
    console.log(`  ${C.dim}${'─'.repeat(66)}${C.reset}`)
    console.log(`  ${pad('合计', 12)} ${tp + tf + ts} 条  过 ${tp}  挂 ${tf}  跳 ${ts}  ${C.bold}${rate}%${C.reset}`)
  }
  console.log()
  return tf
}

// ───────────────────────────────────────────── 菜单

const MENU = [
  ['1', '全量测试', '后端 + 前端共享 + 9 项守门'],
  ['2', '只跑后端', '单元 + 集成（需 PG）'],
  ['3', '只跑前端', '40 条共享逻辑 + 9 项守门'],
  ['4', '只跑单元', '89 条，不连库，最快'],
  ['5', '后台 E2E', '需先起后端 18090 + admin 4398'],
  ['e', '环境自检', 'Node / PG / 连接串 / 用例分布'],
  ['0', '退出', ''],
]

function ask(q, def = '') {
  return new Promise((done) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(`  ${q}${def ? `（默认 ${def}）` : ''}：`, (a) => { rl.close(); done((a || def).trim()) })
  })
}

async function banner() {
  const i = await envInfo()
  console.log(`\n${C.bold}${'═'.repeat(66)}${C.reset}`)
  console.log(`  ${C.bold}榴园记 · 一键测试${C.reset}`)
  console.log(`${C.bold}${'═'.repeat(66)}${C.reset}`)
  const nodeTag = i.nodeOk ? `${C.green}Node ${i.node}${C.reset}` : `${C.red}Node ${i.node}（要 24+）${C.reset}`
  const pgTag = i.pg ? `${C.green}PG 就绪${C.reset}` : `${C.yellow}PG 未起${C.reset}`
  const envTag = i.hasApp && i.hasSuper ? `${C.green}连接串齐${C.reset}` : `${C.yellow}连接串缺${C.reset}`
  console.log(`  ${nodeTag} · ${pgTag} · ${envTag}`)
  console.log(`  ${C.dim}单元 ${i.counts.unit} 文件 · 集成 ${i.counts.integration} 文件 · 共享 ${i.shared} 文件 · 守门 ${GATES_CI.length + GATES_EXTRA.length} 项${C.reset}`)
  console.log(`${C.bold}${'═'.repeat(66)}${C.reset}`)
}

async function menu() {
  for (;;) {
    await banner()
    for (const [k, t, n] of MENU) console.log(`   ${k}) ${pad(t, 18)}${C.dim}${n}${C.reset}`)
    console.log()
    const c = (await ask('请选择', '0')).toLowerCase()
    if (c === '0') { console.log('  再见。\n'); return }

    const parts = []
    if (c === '1') {
      if (!(await check({ verbose: false }))) { console.log(`\n  ${C.yellow}[!] 环境没齐，先看「e) 环境自检」${C.reset}`) }
      parts.push(await runBackend())
      parts.push(await runShared())
      parts.push(await runGates())
    } else if (c === '2') {
      parts.push(await runBackend())
    } else if (c === '3') {
      parts.push(await runShared())
      parts.push(await runGates())
    } else if (c === '4') {
      parts.push(await runBackend({ unitOnly: true }))
    } else if (c === '5') {
      parts.push(await runE2E())
    } else if (c === 'e') {
      await check({ verbose: true })
    } else {
      console.log('  [X] 没这个选项')
    }
    if (parts.length) summarize(parts)
    await ask('回车继续', '')
  }
}

// ───────────────────────────────────────────── 入口

async function main() {
  const argv = process.argv.slice(2)
  const get = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined }

  if (argv.includes('--check')) {
    const ok = await check({ verbose: true })
    process.exit(ok ? 0 : 1)
  }
  const which = get('--run')
  if (which) {
    const parts = []
    if (which === 'all') {
      parts.push(await runBackend(), await runShared(), await runGates())
    } else if (which === 'backend') parts.push(await runBackend())
    else if (which === 'unit') parts.push(await runBackend({ unitOnly: true }))
    else if (which === 'front') parts.push(await runShared())
    else if (which === 'static') parts.push(await runGates())
    else if (which === 'e2e') parts.push(await runE2E())
    else { console.error(`未知套件：${which}（all|backend|unit|front|static|e2e）`); process.exit(2) }
    const fails = summarize(parts)
    process.exit(fails > 0 ? 1 : 0)
  }
  await menu()
}

if (NODE_MAJOR < 24) {
  console.error(`\n  需要 Node 24 及以上，当前 ${process.versions.node}。\n  bat 会优先用 %LOCALAPPDATA%\\shiliu-env\\node\\node.exe\n`)
  process.exit(1)
}

main()
