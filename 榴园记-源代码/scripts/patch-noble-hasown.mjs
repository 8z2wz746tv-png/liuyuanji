/**
 * 把 `@noble/hashes` 里的 `Object.hasOwn(...)` 换成等价的 `Object.prototype.hasOwnProperty.call(...)`。
 *
 * ⚠️ 为什么必须改依赖源码：uni-app 的 **App 端**自带 V8 比浏览器旧，没有 ES2022 的
 *    `Object.hasOwn`，而 `@noble/hashes` 在模块初始化/早期调用里就用了它 ——
 *    安卓 App 一启动就白屏，logcat：`Uncaught TypeError: Object.hasOwn is not a function`。
 *    H5 端没事，所以只有打 App 包才暴露。
 * ⚠️ 试过的路子都不行：`import './polyfills'` 排第一（打包器把依赖排在入口前）、
 *    vite `rollupOptions.output.banner`（uni 的 App 构建不吃这个配置）。
 *    改依赖文本是唯一能保证在**它自己的调用点**之前生效的办法。
 * ⚠️ 语义完全等价，只换写法；**幂等**，跑多少遍都一样；由 `postinstall` 自动执行。
 */
// 什么时候跑：npm install 之后（挂 postinstall），也可手动跑。幂等：没有 Object.hasOwn 就什么都不改。
// 输入：node_modules/@noble/hashes 下的 utils.js 与 src/utils.ts；产出：就地替换文本。
// 失败：文件不存在就跳过（不把安装搞挂），找得到就写回。
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const files = [
  'node_modules/@noble/hashes/utils.js',
  'node_modules/@noble/hashes/src/utils.ts',
]

let changed = 0
for (const rel of files) {
  const p = join(root, rel)
  let s
  try {
    s = readFileSync(p, 'utf8')
  } catch {
    continue // 没装这个包就跳过（别把安装搞挂）
  }
  if (!s.includes('Object.hasOwn')) continue
  const next = s.replaceAll('Object.hasOwn(', 'Object.prototype.hasOwnProperty.call(')
  writeFileSync(p, next)
  changed += 1
}
console.log(changed > 0 ? `[patch] @noble/hashes 已改写 ${changed} 个文件（Object.hasOwn → hasOwnProperty.call）` : '[patch] @noble/hashes 无需改写')
