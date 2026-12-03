/**
 * 【演示功能① · 拍照识别】 两种模式的**业务判定**：模型给了原始输出，这里决定"敢不敢下结论"。
 *
 * 模型层（`./model/index.ts`）只给 `{cls, score, box}` 列表 + letterbox 参数；
 * 阈值、类别映射、错误码都是业务，写在这一层。
 *
 * ⚠️ 两种模式的分工：
 *    - 整树 `detectTree`：多框 → 取最高分那颗 → 期别。判不出就拒答，不硬猜。
 *    - 近景 `classifyClose`：整图一个标签 → 取最高分类别 → 病害。分类器**不知道期别**。
 * ⚠️ 只用 `import type` 引模型类型 —— 单测 import 本文件时不该把 onnxruntime 带起来。
 */
import {
  DISEASE_CLASSES,
  DISEASE_MIN_CONFIDENCE,
  PHENOLOGY_CLASSES,
  PHENOLOGY_CLASS_EN,
  PHENOLOGY_MIN_CONFIDENCE,
  VISION_MODELS,
  topClass,
  unletterboxBox,
  type LetterboxFit,
  type VisionBoxHit,
} from '@shiliu/contracts'

import type { ModelDetection } from './model/index.ts'
import type { VisionResult } from './types.ts'

/**
 * 整树模式：模型给了框，这里决定"敢不敢说期别"。
 *
 * @param detections 模型层给的框（坐标是 640 画布下的像素）
 * @param fit 同一次 letterbox 的缩放比/灰边，用来把框换算成原图坐标
 * @returns 期别结论 + 逐框位置（**逐框只用来画框，不是逐果明细**）
 */
export function detectTree(detections: ModelDetection[], fit: LetterboxFit): VisionResult {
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
  /**
   * ⚠️ 每个框都换算成**原图归一化坐标**再交给前端：前端拿不到 letterbox 参数，
   *    把 640 画布坐标直接画到照片上会整体缩小并偏移（不报错，只是画歪）。
   * ⚠️ 类别超出词表的框**照画**（位置是真的），只是 `stage` 给 null，不硬塞期别。
   */
  const hits: VisionBoxHit[] = detections.map((d) => ({
    box: unletterboxBox(d.box, fit),
    score: round3(d.score),
    stage: PHENOLOGY_CLASSES[d.cls] ?? null,
  }))
  return {
    ok: true,
    stage,
    confidence: round3(best.score),
    boxes: detections.length,
    detections: hits,
    defects: [],
    model: VISION_MODELS.tree.info,
  }
}

/**
 * 近景模式：分类器给了概率，这里决定"敢不敢说病名"。
 *
 * ⚠️ `healthy` 是**正常类别**（判过了没病），不是"没判" —— 两者前端话术完全不同。
 * ⚠️ 这一模式**不知道期别**：分类器只输出病害类别，填一个期别就是编（缺值给 null）。
 */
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
    // ⚠️ 分类器整图一个标签，**没有框**。给空数组不是"框丢了"，是它本来就不出框
    detections: [],
    // `healthy` 是正常类别 → `defects: []`（判过了没病），不是 null（没判）
    defects: cls === 'healthy' ? [] : [cls],
    model: VISION_MODELS.close.info,
  }
}

/** 置信度统一保留 3 位小数 —— 两种模式必须同一精度，否则前端两种页面的显示位数会不一致 */
function round3(v: number): number {
  return Math.round(v * 1000) / 1000
}
