import { test } from 'node:test'
import assert from 'node:assert/strict'

import sharp from 'sharp'

import { letterbox, centerCropResize, toNchw } from '../../src/modules/vision/model/preprocess.ts'
import { detectTree } from '../../src/modules/vision/modes.ts'
import type { ModelDetection } from '../../src/modules/vision/model/index.ts'

/**
 * 预处理守门测试。
 *
 * 为什么值得测：**预处理算错不会报错，只会让置信度整体偏掉**。
 * 实测踩过的坑是 pad 的取整与颜色（训练时 letterbox 填 114 灰）。
 *
 * 另加两组「框坐标换算」的测试：框画歪同样不报错，只是界面看着像检测错了。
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
  const { tensor: t, fit } = await letterbox(buf, 640)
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

  // fit 必须跟实际那次 resize 对上：320×160 放进 640 → 放大 2 倍、上下各 160 灰边
  assert.equal(fit.origW, 320)
  assert.equal(fit.origH, 160)
  assert.equal(fit.scale, 2)
  assert.equal(fit.drawW, 640)
  assert.equal(fit.drawH, 320)
  assert.equal(fit.padX, 0)
  assert.equal(fit.padY, 160)
})

test('letterbox：EXIF 转过 90° 的照片，fit 的宽高要互换', async () => {
  // 文件里是 200×100（横），但 EXIF orientation=6 表示"显示时要顺时针转 90°"
  // → 人看到的宽高是 100×200。用文件里的 200×100 换算，框会整体转 90° 且错位。
  const buf = await sharp({
    create: { width: 200, height: 100, channels: 3, background: { r: 0, g: 0, b: 255 } },
  })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer()
  const { fit } = await letterbox(buf, 640)
  assert.equal(fit.origW, 100)
  assert.equal(fit.origH, 200)
  // 竖图：左右各留灰边，上下顶满
  assert.equal(fit.drawW, 320)
  assert.equal(fit.drawH, 640)
  assert.equal(fit.padX, 160)
  assert.equal(fit.padY, 0)
})

test('detectTree：框从 640 画布换算回原图归一化坐标，数量与 boxes 一致', () => {
  // 原图 320×160 放进 640：缩放 2 倍、上下各 160 灰边
  const fit = { origW: 320, origH: 160, scale: 2, drawW: 640, drawH: 320, padX: 0, padY: 160 }
  const dets: ModelDetection[] = [
    // 画布左上 (0,160) 起、64×32 的框 → 原图 (0,0) 起、占 20%×20%
    { cls: 4, score: 0.9, box: { x: 0, y: 160, w: 64, h: 32 } },
    // 画布右下角那个框会有一部分落到灰边上 → 必须被裁到画面内
    { cls: 2, score: 0.6, box: { x: 600, y: 300, w: 80, h: 80 } },
  ]
  const r = detectTree(dets, fit)
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.equal(r.stage, 'ripe') // cls 4 = ripe（分数最高的那个）
  assert.equal(r.boxes, 2)
  assert.equal(r.detections.length, 2)

  const first = r.detections[0]!
  assert.deepEqual(first.box, { x: 0, y: 0, w: 0.1, h: 0.1 })
  assert.equal(first.stage, 'ripe')

  const second = r.detections[1]!
  // x 从 600/640 起、宽 80/640 → 0.9375~1（裁到 1），y 从 (300-160)/320 起、高 80/320
  assert.ok(second.box.x + second.box.w <= 1)
  assert.ok(second.box.y + second.box.h <= 1)
  assert.equal(second.stage, 'fruit_set') // cls 2 = early-fruit → fruit_set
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
