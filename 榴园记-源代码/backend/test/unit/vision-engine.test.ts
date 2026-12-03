import { test } from 'node:test'
import assert from 'node:assert/strict'

import sharp from 'sharp'

import { letterbox, centerCropResize, toNchw } from '../../src/modules/vision/model/preprocess.ts'

/**
 * 预处理守门测试。
 *
 * 为什么值得测：**预处理算错不会报错，只会让置信度整体偏掉**。
 * 实测踩过的坑是 pad 的取整与颜色（训练时 letterbox 填 114 灰）。
 */

/** 造一张纯色测试图（不依赖模型文件） */
async function solid(w: number, h: number, rgb: [number, number, number]): Promise<Buffer> {
  return await sharp({
    create: { width: w, height: h, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } },
  })
    .png()
    .toBuffer()
}

test('toNchw：HWC → NCHW，且除以 255（不加均值方差）', () => {
  // 2×2 像素、RGB 各不同
  const px = Buffer.from([
    255, 0, 0, 0, 255, 0, // 第 1 行：红、绿
    0, 0, 255, 255, 255, 255, // 第 2 行：蓝、白
  ])
  const t = toNchw(px, 2, 2)
  assert.deepEqual(t.dims, [1, 3, 2, 2])
  const d = t.data as Float32Array
  // R 通道前两个像素：1.0、0.0
  assert.equal(Math.round(d[0]! * 1000) / 1000, 1)
  assert.equal(d[1], 0)
  // G 通道：0.0、1.0
  assert.equal(d[4], 0)
  assert.equal(Math.round(d[5]! * 1000) / 1000, 1)
})

test('letterbox：保持宽高比 + 填 114 灰，输出 [1,3,size,size]', async () => {
  // 宽 320 高 160（2:1）→ 放进 640 方框后，上下各 160px 是灰边
  const buf = await solid(320, 160, [255, 0, 0])
  const t = await letterbox(buf, 640)
  assert.deepEqual(t.dims, [1, 3, 640, 640])

  const d = t.data as Float32Array
  const idx = (c: number, y: number, x: number) => c * 640 * 640 + y * 640 + x
  // 左上角应是灰 114/255
  const gray = Math.round((114 / 255) * 1000) / 1000
  assert.equal(Math.round(d[idx(0, 2, 2)]! * 1000) / 1000, gray)
  assert.equal(Math.round(d[idx(1, 2, 2)]! * 1000) / 1000, gray)
  // 垂直中心应是原图红色
  assert.equal(Math.round(d[idx(0, 320, 320)]! * 1000) / 1000, 1)
  assert.equal(d[idx(1, 320, 320)], 0)
})

test('centerCropResize：铺满裁剪，输出 [1,3,size,size] 且没有灰边', async () => {
  const buf = await solid(640, 320, [0, 0, 255])
  const t = await centerCropResize(buf, 320)
  assert.deepEqual(t.dims, [1, 3, 320, 320])
  const d = t.data as Float32Array
  // 四角都应是蓝色（cover 裁掉了左右，上下铺满）
  const px = 320 * 320
  assert.equal(Math.round(d[2 * px]! * 1000) / 1000, 1)
  assert.equal(Math.round(d[2 * px + px - 1]! * 1000) / 1000, 1)
})
