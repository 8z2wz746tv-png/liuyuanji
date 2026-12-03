/**
 * 把训练产出的 ONNX 权重拷到 `backend/models/`。
 *
 * ⚠️ 为什么不进 git：两个权重一共 16 MB，仓库里放二进制会让 clone 变重、
 *    diff 也没法看。部署时跑这个脚本（或手工复制），或者用 `VISION_MODEL_DIR`
 *    指到训练机上那份。
 *
 * ⚠️ 拷完要**校验能加载**，不能只看"文件在" —— 拷一半的 onnx 也能骗过 `existsSync`，
 *    到第一次识别才炸，现场很尴尬。
 */
// 什么时候跑：要更新 ONNX 权重时手工跑；**完全不连数据库**，也不需要后端在跑。
// 会写：只覆盖本地 `backend/models/*.onnx` 两个文件。
// 失败：源文件缺失或加载失败都非 0 退出 —— 不允许"文件在但模型是坏的"这种假成功。
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

import { VISION_MODELS } from '@shiliu/contracts'

const ROOT = resolve(import.meta.dirname, '../..')

/**
 * 训练产出所在目录。**必须显式给**，不猜默认路径。
 *
 * ⚠️ 训练产物（数据集 9 GB）**不随项目走**：换机器、腾空间时会被搬走。
 *    以前这里默认 `ROOT/训练产物目录` —— 搬走之后脚本会拿着一个不存在的路径跑，
 *    报"缺模型"却看不出是路径问题。现在没设就直接拒绝并说清怎么设：
 *    `VISION_MODEL_DIR=~/shiliu-models npm run vision:models`
 */
const raw = process.env.VISION_MODEL_DIR
if (!raw) {
  console.error(
    '没设 VISION_MODEL_DIR（训练产物目录）。\n' +
      '  · 只跑演示/部署**不需要**这一步：ONNX 已经复制进 backend/models 与 src/static/models\n' +
      '  · 要从训练产物重新导出时才需要：\n' +
      '      VISION_MODEL_DIR=~/shiliu-models npm run vision:models'
  )
  process.exit(1)
}
const TRAIN_ROOT = resolve(raw)
const DEST = resolve(import.meta.dirname, '../models')

/**
 * 目标文件名 → 训练产出里的相对路径。
 * ⚠️ 来自 `@shiliu/contracts` 的 `VISION_MODELS`（唯一出处），这里不另抄一份。
 */
const FILES: Record<string, string> = Object.fromEntries(
  Object.values(VISION_MODELS).map((m) => [m.serverFile, m.trainPath])
)

mkdirSync(DEST, { recursive: true })

let ok = 0
for (const [name, rel] of Object.entries(FILES)) {
  const src = resolve(TRAIN_ROOT, rel)
  const dst = resolve(DEST, name)
  if (!existsSync(src)) {
    console.error(`✖ 找不到源文件：${src}`)
    console.error('  训练目录不在默认位置的话，用 VISION_MODEL_DIR 指过去')
    continue
  }
  copyFileSync(src, dst)
  const mb = (statSync(dst).size / 1024 / 1024).toFixed(1)
  console.log(`✔ ${name}  ${mb} MB`)
  ok += 1
}

if (ok !== Object.keys(FILES).length) process.exit(1)

// ⚠️ 真加载一遍：只确认文件存在是不够的
const ort = await import('onnxruntime-node')
for (const name of Object.keys(FILES)) {
  const s = await ort.InferenceSession.create(resolve(DEST, name))
  console.log(`✔ ${name} 可加载（输入 ${s.inputNames.join(',')}）`)
}
console.log('\n模型就位。重启 API 后访问 GET /api/v1/vision/health 应返回 ready:true')
