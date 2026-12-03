/**
 * 【模型 API】训练师交付给后端的**唯一入口**。
 *
 * 后端只能 import 这个文件（守门测试会拦深路径），不碰 onnxruntime、sharp、张量。
 *
 * 契约：
 *   - `infer()` 不读库、不认识"期别/病害"、**不抛异常**；失败返回 `ok:false` + reason。
 *   - 预处理与解码参数由本层决定，不暴露给调用方。
 *   - 类别下标与 `contracts/vision.ts` 的词表一致（换模型时训练师负责同步）。
 */
import {
  DISEASE_CLASSES,
  VISION_MODELS,
  type VisionDetection,
  type VisionMode,
} from '@shiliu/contracts'

import { decodeClose, decodeTree } from './decode.ts'
import { MODEL_DIR, ModelRuntime } from './runtime.ts'

export { MODEL_DIR }

export interface ModelDetection {
  cls: number
  score: number
  box: VisionDetection['box']
}

export type ModelOutput =
  | { ok: true; mode: 'tree'; detections: ModelDetection[] }
  | { ok: true; mode: 'close'; probs: number[] }
  | { ok: false; reason: 'model_missing' | 'runtime_error' | 'bad_output'; detail?: string }

const runtime = new ModelRuntime()

/** 模型在不在（健康检查/启动时用） */
export function health(): { ready: boolean; missing: string[] } {
  const r = runtime.present([VISION_MODELS.tree, VISION_MODELS.close])
  return { ready: r.ok, missing: r.missing }
}

/** 预热：加载两个会话，避免现场第一张图等 1 秒 */
export async function warmup(): Promise<void> {
  for (const spec of [VISION_MODELS.tree, VISION_MODELS.close]) {
    try {
      await runtime.run(spec, await placeholderImage(spec.inputSize))
    } catch {
      // 预热失败不影响正式调用（真正的原因会在 infer 里如实返回）
    }
  }
}

/** 一张图的字节 → 模型原始结果 */
export async function infer(raw: Buffer, mode: VisionMode): Promise<ModelOutput> {
  const spec = VISION_MODELS[mode]
  try {
    const t = await runtime.run(spec, raw)
    if (mode === 'tree') return { ok: true, mode, detections: decodeTree(t) }
    const probs = decodeClose(t)
    if (probs.length !== DISEASE_CLASSES.length) {
      return { ok: false, reason: 'bad_output', detail: `分类输出 ${probs.length} 类，词表 ${DISEASE_CLASSES.length} 类` }
    }
    if (mode === 'close') return { ok: true, mode, probs }
    return { ok: false, reason: 'bad_output' }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return msg.includes('找不到模型')
      ? { ok: false, reason: 'model_missing', detail: msg }
      : { ok: false, reason: 'runtime_error', detail: msg }
  }
}

/** 预热用的灰图（不读磁盘，避免因为示例图丢了而预热失败） */
async function placeholderImage(size: number): Promise<Buffer> {
  const sharp = (await import('sharp')).default
  return await sharp({
    create: { width: size, height: size, channels: 3, background: { r: 114, g: 114, b: 114 } },
  })
    .jpeg()
    .toBuffer()
}
