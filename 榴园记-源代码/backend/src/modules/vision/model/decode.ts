/**
 * 【模型 API】把模型输出张量解成"模型说的话"：
 *   - 整树：`{cls, score, box}` 列表（已按分数排序、已做 NMS）
 *   - 近景：5 个类别的概率
 *
 * 这里只做**输出格式**的整理，不判"这个类别算不算病、置信度够不够出结论"——
 * 那两个是业务判断，在后端 `modes/*`。
 */
import type * as ort from 'onnxruntime-node'

import {
  PHENOLOGY_BOX_MIN_SCORE,
  PHENOLOGY_NMS_IOU,
  decodeYolo,
  type VisionDetection,
} from '@shiliu/contracts'

export function decodeTree(t: ort.Tensor): VisionDetection[] {
  return decodeYolo(t.data as Float32Array, t.dims, PHENOLOGY_BOX_MIN_SCORE, PHENOLOGY_NMS_IOU)
}

export function decodeClose(t: ort.Tensor): number[] {
  return Array.from(t.data as Float32Array)
}
