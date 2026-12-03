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

import { VISION_LETTERBOX_PAD } from '@shiliu/contracts'

export async function letterbox(raw: Buffer, size: number): Promise<ort.Tensor> {
  const pad = VISION_LETTERBOX_PAD
  const { data } = await sharp(raw)
    .rotate()
    .resize(size, size, { fit: 'contain', background: { r: pad, g: pad, b: pad } })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return toNchw(data, size, size)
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
