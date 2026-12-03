/**
 * H5 构建包装：**注入地图 key → 构建 → 还原 manifest**。
 *
 * ⚠️ **为什么必须还原**：uni-app 只从 `manifest.json` 读地图 key，所以构建时
 *    非写进去不可；但 `manifest.json` 是**进仓库**的 —— 不还原的话
 *    一次构建就把 key 提交了（我第一版就是这么写的，实测 `git diff` 立刻变脏）。
 *
 * ⚠️ 用 `finally` 还原：**构建失败也要还原**，不然下一次提交照样带 key。
 * ⚠️ 还原用**字节比对**，不是"重新序列化一遍" —— JSON.stringify 会重排格式，
 *    把一个没动的文件写出一堆假 diff。这里存的是原文，原样写回。
 */
// 什么时候跑：出 H5 产物时（npm run build:h5）。输入：src/manifest.json 原文 + 环境里的地图 key；
// 产出：dist 下的构建产物，且把 manifest.json 逐字节还原。任一步失败都会先还原再抛出去。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const mf = path.join(root, 'src', 'manifest.json')

// 存原文（不是解析后的对象）——还原时逐字节写回
const original = fs.readFileSync(mf)

try {
  /**
   * ⚠️ **先备好离线推理资源**（ONNX 模型 + onnxruntime 的 wasm）。
   *    这两样是"后端连不上时本地兜底"要用的 —— 缺了的话 B 方案静默 404，
   *    现场才发现就晚了。所以放进构建链，不靠人记得手动跑。
   */
  execFileSync(process.execPath, [path.join(root, 'scripts', 'vision-assets.mjs')], {
    stdio: 'inherit',
  })
  execFileSync(process.execPath, [path.join(root, 'scripts', 'inject-map-key.mjs')], {
    stdio: 'inherit',
  })
  // ⚠️ 不用 `npx`：Windows 上 npx 是 npx.cmd，spawn 不开 shell 就报 ENOENT（构建直接失败）。
  //    直接拿 uni 的 CLI 入口，跨平台一致，也不依赖 PATH。
  execFileSync(
    process.execPath,
    [path.join(root, 'node_modules', '@dcloudio', 'vite-plugin-uni', 'bin', 'uni.js'), 'build'],
    { cwd: root, stdio: 'inherit' }
  )
} finally {
  fs.writeFileSync(mf, original)
  console.log('  manifest 已还原（仓库里那份不含 key）')
}
