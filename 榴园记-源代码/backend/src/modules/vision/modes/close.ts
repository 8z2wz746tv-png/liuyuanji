/**
 * 【演示功能① · 拍照识别】 近景模式的**业务判定**：分类器给了概率，这里决定"敢不敢说病名"。
 *
 * ⚠️ `healthy` 是**正常类别**（判过了没病），不是"没判" —— 两者前端话术完全不同。
 * ⚠️ 这一模式**不知道期别**：分类器只输出病害类别，填一个期别就是编（缺值给 null）。
 */
import { DISEASE_CLASSES, DISEASE_MIN_CONFIDENCE, VISION_MODELS, topClass } from '@shiliu/contracts'

import type { VisionResult } from '../types.ts'

export function classifyClose(probs: number[]): VisionResult {
  if (probs.length !== DISEASE_CLASSES.length) {
    console.warn('[vision] 病害模型输出类别数与词表不符：', probs.length)
    return { ok: false, code: 'INFERENCE_FAILED' }
  }
  // ⚠️ 先把普通数组包回 Float32Array：`topClass` 的入参是模型输出张量
  const top = topClass(Float32Array.from(probs))
  if (top === null) return { ok: false, code: 'INFERENCE_FAILED' }
  if (top.confidence < DISEASE_MIN_CONFIDENCE) return { ok: false, code: 'LOW_CONFIDENCE' }

  const cls = DISEASE_CLASSES[top.index]!
  return {
    ok: true,
    stage: null,
    confidence: round3(top.confidence),
    boxes: 0,
    // `healthy` 是正常类别 → `defects: []`（判过了没病），不是 null（没判）
    defects: cls === 'healthy' ? [] : [cls],
    model: VISION_MODELS.close.info,
  }
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000
}
