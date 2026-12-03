/**
 * 【演示功能① · 拍照识别】 整树模式的**业务判定**：模型给了框，这里决定"敢不敢说期别"。
 *
 * 模型层（`../model/index.ts`）只给 `{cls, score, box}` 列表；
 * 阈值、类别映射、错误码都是业务，写在这一层。
 */
import {
  PHENOLOGY_CLASSES,
  PHENOLOGY_CLASS_EN,
  PHENOLOGY_MIN_CONFIDENCE,
  VISION_MODELS,
} from '@shiliu/contracts'

import type { ModelDetection } from '../model/index.ts'
import type { VisionResult } from '../types.ts'

export function detectTree(detections: ModelDetection[]): VisionResult {
  if (detections.length === 0) {
    // 一个框都没有 = 画面里没认出石榴的果/花 → 前端话术是"没找到石榴树"
    return { ok: false, code: 'NOT_A_TREE' }
  }
  let best = detections[0]!
  for (const d of detections) if (d.score > best.score) best = d
  if (best.score < PHENOLOGY_MIN_CONFIDENCE) return { ok: false, code: 'LOW_CONFIDENCE' }

  const stage = PHENOLOGY_CLASSES[best.cls]
  if (stage === undefined) {
    // 类别数跟词表对不上 = 用了别的模型权重，别硬猜一个期别出来
    console.warn('[vision] 模型类别数超出词表：', best.cls, PHENOLOGY_CLASS_EN.length)
    return { ok: false, code: 'INFERENCE_FAILED' }
  }
  return {
    ok: true,
    stage,
    confidence: round3(best.score),
    boxes: detections.length,
    defects: [],
    model: VISION_MODELS.tree.info,
  }
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000
}
