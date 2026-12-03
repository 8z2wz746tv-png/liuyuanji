#!/usr/bin/env node
// 分层守门：依赖只能向下，禁止环；src 下每个顶层目录都要在 layers.ts 里登记。
//
// 为什么要有它：分层只能靠约定的话，第一次赶工就会被破。破了之后没人发现，
// 直到某天 domain 里出现了 uni.showToast。
//
// 用法：node scripts/check-layers.mjs
// 退出码：0 通过，1 有错

// 守的规矩三条：① src/ 每个顶层目录都要在 src/layers.ts 登记层号；
// ② 依赖只能向下（@/x 的层号不许大于当前文件的层号）；
// ③ server/ 只许 import @/domain/。只读不写，不过就 exit 1 并列出每一条越界依赖。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src')

/** 从 layers.ts 里读登记表。单一出处，不在这里抄第二份。
 *  @returns 目录名 → 层号的映射；表缺失或为空时直接抛错（宁可崩，不许静默放行）
 */
function readLayers() {
  const text = readFileSync(join(SRC, 'layers.ts'), 'utf8')
  const body = text.match(/LAYERS[^{]*\{([\s\S]*?)\}/)
  if (!body) throw new Error('layers.ts 里没找到 LAYERS 表')
  const out = {}
  for (const m of body[1].matchAll(/(\w+)\s*:\s*(\d+)/g)) out[m[1]] = Number(m[2])
  if (Object.keys(out).length === 0) throw new Error('LAYERS 表是空的')
  return out
}

/**
 * 递归列出 src/ 或 server/ 下的 .ts / .vue。
 * @param dir 起始目录
 * @returns 绝对路径数组
 */
function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (/\.(ts|vue)$/.test(name)) out.push(p)
  }
  return out
}

const LAYERS = readLayers()
const errors = []

/**
 * 抓 `@/xxx` 的 import。**只此一份正则**，src 和 server 两处共用。
 *
 * ⚠️ 必须同时覆盖两种写法：
 *   `import { x } from '@/store'`  ← 有 from
 *   `import '@/store'`             ← **副作用导入，没有 from**
 * 前一版只写了 `from\s+['"]@/...`，第二种**完全扫不到**——我注入
 * `import '@/store'` 它照样报绿，是注入验证抓出来的。
 */
const IMPORT_RE = /(?:\bfrom\s+|\bimport\s+)['"]@\/([a-zA-Z0-9_-]+)(?:\/|['"])/g
/**
 * 抽出文件里所有 @/xxx 的顶层模块名。
 * @param text 文件全文
 * @returns 模块名数组（如 'store'、'domain'），供与 LAYERS 比层号
 */
const importsOf = (text) => [...text.matchAll(IMPORT_RE)].map((m) => m[1])

// 1) src 下每个顶层目录都必须在 LAYERS 里登记
for (const name of readdirSync(SRC)) {
  if (!statSync(join(SRC, name)).isDirectory()) continue
  if (!(name in LAYERS)) errors.push(`src/${name}/ 没有在 layers.ts 登记层号`)
}

// 2) 依赖只能向下
const files = walk(SRC)
for (const file of files) {
  const text = readFileSync(file, 'utf8')
  const from = relative(ROOT, file)
  const fromTop = from.split('/')[1]
  const fromLayer = LAYERS[fromTop]
  if (fromLayer === undefined) continue

  // 注意这个正则：必须同时匹配 `@/store`（目录入口，没有斜杠）和 `@/domain/x`。
  // 第一版只写了带斜杠的写法，结果 `import ... from '@/store'` 这种最常见的
  // 向上依赖扫不出来——注入验证时发现的。
  for (const toTop of importsOf(text)) {
    const toLayer = LAYERS[toTop]
    if (toLayer === undefined) {
      errors.push(`${from}: import 了没登记层号的模块 @/${toTop}/`)
      continue
    }
    if (toLayer > fromLayer) {
      errors.push(`${from}: 向上依赖 @/${toTop}/（${fromTop}=${fromLayer} → ${toTop}=${toLayer}）`)
    }
  }
}

// 3) server/ 只许引用 domain。
//    后端要跟前端共用同一份词表和形状，但**只能往下拿**——不许 import 组件、页面、store。
//    这不是洁癖：server 被打包进 Node 跑，一旦 import 了 UI 层，打包会连带把 uni 的代码拖进来。
const SERVER = join(ROOT, 'server')
if (existsSync(SERVER)) {
  for (const file of walk(SERVER)) {
    const text = readFileSync(file, 'utf8')
    const from = relative(ROOT, file)
    for (const toTop of importsOf(text)) {
      if (toTop !== 'domain') {
        errors.push(`${from}: server 只许引用 @/domain/，不许引用 @/${toTop}/`)
      }
    }
  }
}

if (errors.length) {
  console.error(`分层检查没通过，${errors.length} 个问题：`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log(
  `分层检查通过：${files.length} 个文件，${Object.keys(LAYERS).length} 层，依赖全向下` +
    (existsSync(SERVER) ? '；server/ 只引用了 domain。' : '。')
)
