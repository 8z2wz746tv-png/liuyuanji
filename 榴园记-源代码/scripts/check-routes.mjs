/**
 * 路由守门：`pages.json` 必须是合法 JSON，且每条路由都有对应的 .vue 文件。
 *
 * ⚠️ 正则删页面时遇到嵌套对象会截断、留下 `} },` 碎片，而**构建照样"成功"** ——
 *    uni-app 解析路由时错位，首页渲染成空白，且连续 4 个提交都没人发现。
 *    JSON 不合法必须在提交前拦住。
 * ⚠️ 顺带查：路由的 .vue 真的在（防止"注册了但文件没了"）、没有重复路由
 *    （重复会让后一条静默失效）。
 */
// 输入：src/pages.json + src/ 下的 .vue 文件是否存在；只读不写。
// 不过就 exit 1 并逐条列出（JSON 不合法时还会提示"别用正则改这个文件"）。
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const pjPath = path.join(root, 'src', 'pages.json')
const raw = fs.readFileSync(pjPath, 'utf8')

let pj
try {
  pj = JSON.parse(raw)
} catch (e) {
  console.error(`路由检查不通过：src/pages.json 不是合法 JSON —— ${e.message}`)
  console.error('  多半是脚本改这个文件时用了正则。请改用 JSON 解析后重新序列化。')
  process.exit(1)
}

const pages = (pj.pages ?? []).map((p) => p.path)
const subs = (pj.subPackages ?? []).flatMap((sp) =>
  (sp.pages ?? []).map((p) => `${sp.root}${p.path}`)
)
const all = [...pages, ...subs]
const problems = []

if (all.length === 0) problems.push('一条路由都没有')

// ① 文件在不在
for (const r of all) {
  const f = path.join(root, 'src', `${r}.vue`)
  if (!fs.existsSync(f)) problems.push(`路由 ${r} 没有对应的 src/${r}.vue`)
}

// ② 有没有重复
const seen = new Set()
for (const r of all) {
  if (seen.has(r)) problems.push(`路由重复：${r}（后一条会被静默忽略）`)
  seen.add(r)
}

// ③ 第一个页面就是 App 启动页。空白启动页是最难查的症状，这里点出来
if (pages.length > 0) {
  console.log(`  启动页（pages[0]）: ${pages[0]}`)
}

if (problems.length > 0) {
  console.error(`路由检查不通过：${problems.length} 个问题`)
  for (const p of problems) console.error(`  · ${p}`)
  process.exit(1)
}

console.log(`路由检查通过：${all.length} 条路由，JSON 合法、文件都在、没有重复。`)
