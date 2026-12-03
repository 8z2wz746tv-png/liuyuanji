/**
 * 【模型 API】预处理：必须与训练一致，否则不报错、只是置信度全错。
 *
 *   - 检测（整树）letterbox 640，空边填 **灰 114**
 *   - 分类（近景）短边缩放 + 中心裁 320
 *   - 都转 NCHW float32、RGB、`/255`（**不加 ImageNet 均值方差**，训练时就没加）
 *
 * 这一层由**训练师维护**；换模型/改输入尺寸只改这里 + `contracts/vision.ts` 的规格。
 */
import * as ort from 'onnxruntime-node'
import sharp from 'sharp'

import { VISION_LETTERBOX_PAD, type LetterboxFit } from '@shiliu/contracts'

export interface LetterboxResult {
  tensor: ort.Tensor
  /**
   * 这次预处理的缩放比与灰边。
   *
   * ⚠️ **必须跟张量一起往下传**：框是在 640×640 的 letterbox 画布上算出来的，
   *    要画回原图就得把灰边减掉、再按缩放比折回去。少了它就只能画歪或者不画。
   */
  fit: LetterboxFit
}

/**
 * letterbox：等比缩到长边 `size`，空边填灰 114，居中。
 * @param raw 原图字节（EXIF 方向在这一步被 `.rotate()` 修正）
 * @param size 模型输入边长（检测模型是 640）
 * @returns 张量 + 拟合参数（原图尺寸已按 EXIF 修正过）
 */
export async function letterbox(raw: Buffer, size: number): Promise<LetterboxResult> {
  const pad = VISION_LETTERBOX_PAD
  const { data } = await sharp(raw)
    .rotate()
    .resize(size, size, { fit: 'contain', background: { r: pad, g: pad, b: pad } })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return { tensor: toNchw(data, size, size), fit: await fitOf(raw, size) }
}

/**
 * 算出 letterbox 的缩放比与灰边宽。
 *
 * ⚠️ 算法必须跟上面那次 `resize(fit:'contain')` 一致（同一个 `min` 比、同一处 `round`），
 *    差一两个像素不会报错，只会让框边缘看起来"差一点"。
 * ⚠️ 宽高先按 EXIF 方向换过再算 —— `.rotate()` 已经把图转正了。
 */
async function fitOf(raw: Buffer, size: number): Promise<LetterboxFit> {
  const m = await sharp(raw).metadata()
  const w0 = m.width ?? size
  const h0 = m.height ?? size
  // EXIF 5~8 是"转过 90°/270°"，转正之后宽高互换
  const swap = (m.orientation ?? 1) >= 5
  const origW = swap ? h0 : w0
  const origH = swap ? w0 : h0
  const scale = Math.min(size / origW, size / origH)
  const drawW = Math.round(origW * scale)
  const drawH = Math.round(origH * scale)
  return { origW, origH, scale, drawW, drawH, padX: (size - drawW) / 2, padY: (size - drawH) / 2 }
}

export async function centerCropResize(raw: Buffer, size: number): Promise<ort.Tensor> {
  const { data } = await sharp(raw)
    .rotate()
    .resize(size, size, { fit: 'cover' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return toNchw(data, size, size)
}

export function toNchw(data: Buffer, w: number, h: number): ort.Tensor {
  const px = w * h
  const f = new Float32Array(3 * px)
  for (let i = 0; i < px; i++) {
    f[i] = data[i * 3]! / 255
    f[px + i] = data[i * 3 + 1]! / 255
    f[2 * px + i] = data[i * 3 + 2]! / 255
  }
  return new ort.Tensor('float32', f, [1, 3, h, w])
}
