/**
 * 把**离线推理**要用的资源放进 `src/static/`：两个 ONNX 模型 + onnxruntime 的 wasm。
 *
 * ⚠️ 为什么是静态资源、不是打包进 bundle：
 *    它们是 30 MB 的二进制，进 bundle 会让首屏 JS 爆炸；而且**只在兜底时才需要**，
 *    正常走服务端推理时根本不该下载。放 `static/` 是"要用才去取"。
 *
 * ⚠️ 为什么必须**由构建链调用**（见 `build-h5.mjs`）：
 *    漏跑的表现是 B 方案静默 404 —— 现场连不上后端、切本地、然后失败，
 *    那正是最不该出问题的时刻。与其靠"记得手动跑"，不如让它没有忘的机会。
 */
// 什么时候跑：build-h5.mjs 的第一步，不需要手动。
// 输入：环境变量 VISION_MODEL_DIR 指向的训练产出 + node_modules 里的 onnxruntime-web。
// 产出：src/static/models/ 与 src/static/ort/ 下的文件（大小一致就跳过，不重复拷）。
// 失败：缺模型只 warn 不中断（A 方案即服务端推理不受影响），缺 onnxruntime-web 也只 warn。
import fs from 'node:fs'
import path from 'node:path'

import { VISION_MODELS } from '@shiliu/contracts'

const root = path.resolve(import.meta.dirname, '..')

/**
 * 训练产出目录。**必须显式给**：产物 9 GB，不随项目走，猜默认路径只会报看不懂的错。
 * ⚠️ 只做演示/部署不需要它：ONNX 已在 `src/static/models/`。
 */
const TRAIN_ROOT = process.env.VISION_MODEL_DIR ? path.resolve(process.env.VISION_MODEL_DIR) : null
const modelsDir = path.join(root, 'src', 'static', 'models')
const ortDir = path.join(root, 'src', 'static', 'ort')

/** 训练产出 → App 静态目录里用的文件名。⚠️ 清单来自 `@shiliu/contracts`，不在这里抄 */
const MODELS = Object.fromEntries(
  Object.values(VISION_MODELS).map((m) => [m.assetFile, m.trainPath])
)

/**
 * onnxruntime-web 运行时。
 *
 * ⚠️ 只拷**非线程版**（`ort-wasm-simd-threaded.wasm` 单文件 + 它的模块加载器）：
 *    多线程版要求页面带 COOP/COEP 头，uni-app 的静态服务没有 —— 强行用会
 *    在 `SharedArrayBuffer` 上炸。单线程慢一点但**一定能跑**，兜底方案要的是确定性。
 */
const ORT_FILES = [
  /**
   * ⚠️ **用 UMD 构建（`ort.min.js`）而不是 `import('onnxruntime-web')`**：
   *    ESM 版内部用动态 import 找它的 wasm 胶水，Vite 会把这个 specifier 改坏，
   *    运行时抛 `Failed to resolve module specifier '..-node_modules-...'`。
   *    实测踩过。UMD 走 `<script>` 挂 `window.ort`，完全不经过打包器，最稳。
   * ⚠️ 用 **`ort.wasm.min.js`（纯 wasm 版）而不是 `ort.min.js`**：
   *    后者带 WebGPU/jsep，会去要 `ort-wasm-simd-threaded.jsep.wasm`（**27 MB**），
   *    而我们只要 CPU 推理。实测报过 "no available backend found ... jsep.mjs"。
   */
  'ort.wasm.min.js',
  'ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.mjs',
]

fs.mkdirSync(modelsDir, { recursive: true })
fs.mkdirSync(ortDir, { recursive: true })

if (!TRAIN_ROOT) {
  console.log('  没设 VISION_MODEL_DIR —— 跳过模型拷贝（演示/部署不需要这一步）')
}
let copied = 0
for (const [name, rel] of TRAIN_ROOT ? Object.entries(MODELS) : []) {
  const src = path.join(TRAIN_ROOT, rel)
  const dst = path.join(modelsDir, name)
  if (!fs.existsSync(src)) {
    console.warn(`  ⚠️ 缺模型 ${rel}（B 方案会用不了，A 方案不受影响）`)
    continue
  }
  // 大小一致就跳过，避免每次构建都拷 16 MB
  if (fs.existsSync(dst) && fs.statSync(dst).size === fs.statSync(src).size) continue
  fs.copyFileSync(src, dst)
  copied++
  console.log(`  ✔ ${name} ${(fs.statSync(dst).size / 1024 / 1024).toFixed(1)} MB`)
}

const ortDist = path.join(root, 'node_modules', 'onnxruntime-web', 'dist')
if (fs.existsSync(ortDist)) {
  for (const f of ORT_FILES) {
    const src = path.join(ortDist, f)
    const dst = path.join(ortDir, f)
    if (!fs.existsSync(src)) continue
    if (fs.existsSync(dst) && fs.statSync(dst).size === fs.statSync(src).size) continue
    fs.copyFileSync(src, dst)
    copied++
    console.log(`  ✔ ort/${f} ${(fs.statSync(dst).size / 1024 / 1024).toFixed(1)} MB`)
  }
} else {
  console.warn('  ⚠️ 没装 onnxruntime-web（B 方案会用不了）')
}

if (copied === 0) console.log('  离线推理资源已是最新')
