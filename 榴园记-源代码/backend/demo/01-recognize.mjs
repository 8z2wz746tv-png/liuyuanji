/**
 * 【拍照识别 · 模型 API 演示】训练师交付的入口：一张图的字节 → 模型原始结果。
 *
 * 这个脚本**只调模型 API**，不做业务判定（期别/病害怎么解释在 backend 的
 * `src/modules/vision/modes/*`）。现场用来证明"模型能加载、图能进、结果能出"。
 *
 * 跑法（在 `backend/` 目录下）：
 *   node --experimental-strip-types demo/01-recognize.mjs
 *   node --experimental-strip-types demo/01-recognize.mjs --image demo/samples/disease.jpg --mode close
 *
 * ⚠️ 镜像里跑不用装依赖：`docker compose exec api node --experimental-strip-types backend/demo/01-recognize.mjs`
 */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { health, infer } from '../src/modules/vision/model/index.ts'

const HERE = import.meta.dirname

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}

const mode = arg('mode', 'tree')
if (mode !== 'tree' && mode !== 'close') {
  console.error(`--mode 只能是 tree 或 close（收到 ${mode}）`)
  process.exit(1)
}
// ⚠️ 不给 --image 时用**本文件旁边**的示例图（相对 cwd 的话，在容器里从 /app 跑会找不到）
const rawImage = arg('image', null)
const image = rawImage
  ? resolve(process.cwd(), rawImage)
  : resolve(HERE, `samples/${mode === 'tree' ? 'tree' : 'disease'}.jpg`)

const h = health()
console.log(`模型就绪  ${h.ready ? '是' : '否'}`)
if (!h.ready) {
  console.log(`缺失文件  ${h.missing.join('、')}`)
  process.exit(2)
}

const raw = await readFile(image)
const t0 = Date.now()
const out = await infer(raw, mode)
const ms = Date.now() - t0

console.log(`图片      ${image}`)
console.log(`模式      ${mode}（${mode === 'tree' ? '检测+期别候选' : '病害分类'}）`)
console.log(`用时      ${ms} ms`)

if (!out.ok) {
  console.log(`结论      模型层失败：${out.reason}${out.detail ? `（${out.detail}）` : ''}`)
  process.exit(1)
}

if (out.mode === 'tree') {
  console.log(`检测框    ${out.detections.length} 个（已 NMS）`)
  for (const d of out.detections.slice(0, 3)) {
    console.log(`  类别 ${d.cls}  置信度 ${d.score.toFixed(3)}  框 ${(d.box.w * 100).toFixed(1)}%×${(d.box.h * 100).toFixed(1)}%`)
  }
  const best = out.detections.reduce((a, b) => (b.score > a.score ? b : a), out.detections[0])
  console.log(`\n模型说：最可信一颗是类别 ${best?.cls ?? '-'}，置信度 ${best?.score.toFixed(3) ?? '-'}`)
  console.log('（"类别几 = 哪个期别"由后端业务层查词表，这里不解释）')
} else {
  console.log(`类别概率  ${out.probs.map((p, i) => `${i}:${p.toFixed(3)}`).join('  ')}`)
  console.log(`\n模型说：5 类概率已输出（病名映射与"够不够可信"由后端业务层决定）`)
}
process.exit(0)
