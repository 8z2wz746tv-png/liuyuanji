/**
 * EXIF / 元数据剥离。
 *
 * ⚠️ 测试用的 JPEG **在测试里手工拼出来** —— 不是找一张真照片。
 *    这样我能精确控制"里面有 GPS、有注释、有 ICC"，
 *    也才能断言"ICC 留下了、GPS 段没了"。
 *
 * ⚠️ 但不能只测拼接的玩具：**还要验证剥离后的图片结构仍然合法**
 *    （能在段层面走完、SOI/EOI 都在），否则就是"元数据剥了、图也坏了"。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { stripJpeg, stripMetadata, stripPng, STRIP_SUPPORTED } from '../../src/modules/media/exif.ts'

/** 拼一个 JPEG 段：FF marker + 2 字节长度 + 内容 */
function seg(marker: number, payload: Buffer): Buffer {
  const len = Buffer.alloc(2)
  len.writeUInt16BE(payload.length + 2)
  return Buffer.concat([Buffer.from([0xff, marker]), len, payload])
}

/** 造一个 Exif APP1，里面塞一个 GPS 标签 */
function exifWithGps(): Buffer {
  const body = Buffer.concat([
    Buffer.from('Exif\0\0', 'ascii'),
    Buffer.from([0x49, 0x49, 0x2a, 0x00]), // TIFF 头（小端）
    Buffer.from('GPSLatitude\0', 'ascii'),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
  ])
  return seg(0xe1, body)
}

/** ICC 色彩配置（APP2）—— **这个必须留下** */
function iccProfile(): Buffer {
  return seg(0xe2, Buffer.concat([Buffer.from('ICC_PROFILE\0', 'ascii'), Buffer.from('fake-icc-data')]))
}

/** 最小可用的 JPEG：SOI + 段 + SOS + 假像素 + EOI */
function jpegWith(...segments: Buffer[]): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...segments,
    seg(0xdb, Buffer.alloc(65, 1)), // DQT
    Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0x00]), // SOS
    Buffer.from([0x12, 0x34, 0x56, 0x78]), // 假像素数据
    Buffer.from([0xff, 0xd9]), // EOI
  ])
}

// 前提：手工拼的 JPEG，带 GPS(APP1) + ICC(APP2) + 中文注释(COM)
test('JPEG：GPS 段被剥掉、**ICC 留下**、像素数据一个字节没动', () => {
  const pixels = Buffer.from([0x12, 0x34, 0x56, 0x78])
  const original = jpegWith(exifWithGps(), iccProfile(), seg(0xfe, Buffer.from('拍摄于自家果园', 'utf8')))
  const r = stripJpeg(original)

  assert.equal(r.hadGps, true, 'Exif 段里有 GPS 标签，应该报出来')
  assert.ok(r.removed.some((x) => x.includes('APP1')), `该剥掉 APP1，实际剥了 ${r.removed.join(',')}`)
  assert.ok(r.removed.some((x) => x.includes('COM')), '该剥掉 COM 注释')

  // ⚠️ **ICC 必须还在** —— 去了照片会偏色，而它不含位置信息
  assert.ok(r.bytes.includes(Buffer.from('ICC_PROFILE\0', 'ascii')), 'ICC 色彩配置不该被剥掉')
  // ⚠️ **像素数据必须原样** —— 剥元数据不该动图像
  assert.ok(r.bytes.includes(pixels), '像素数据必须一个字节都不变')
  // 结构完整
  assert.equal(r.bytes[0], 0xff)
  assert.equal(r.bytes[1], 0xd8)
  assert.equal(r.bytes[r.bytes.length - 2], 0xff)
  assert.equal(r.bytes[r.bytes.length - 1], 0xd9)
  // 短了（剥掉了东西）
  assert.ok(r.bytes.length < original.length, '剥离后应该更短')
})

// 幂等性 + 结构合法性：断言挂了 = 第二次还会改字节，或剥完的图解析不下去
test('JPEG：剥离后的结构能完整走一遍（不是把图切坏了）', () => {
  const original = jpegWith(exifWithGps(), iccProfile())
  const stripped = stripJpeg(original).bytes
  // 再剥一次应该没有可剥的（幂等），且不抛
  const again = stripJpeg(stripped)
  assert.deepEqual(again.removed, [], '第二次不该还有可剥的段')
  assert.equal(again.hadGps, false)
  assert.equal(again.bytes.length, stripped.length, '第二次不该改变长度')
})

// 三种坏输入各有专属报错：断言挂了 = 坏图被当好消息过，可能存下半个文件
test('JPEG：结构坏了**抛错**，不硬猜', () => {
  assert.throws(() => stripJpeg(Buffer.from([0x00, 0x01, 0x02, 0x03])), /不是 JPEG/)
  // SOI 正确但段长不合法
  assert.throws(() => stripJpeg(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xe1, 0xff, 0xff])])), /长度不合法/)
  // 偏移处不是段标记
  assert.throws(() => stripJpeg(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0x00, 0x00])])), /结构异常/)
})

// PNG 分块路径：断言挂了 = 像素块(IDAT)被误删，图直接坏掉
test('PNG：eXIf/tEXt 被剥掉、**IDAT 和 IEND 留下**', () => {
  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4, 0xab)]) // 假 CRC
  }
  const original = Buffer.concat([
    SIG,
    chunk('IHDR', Buffer.alloc(13, 1)),
    chunk('eXIf', Buffer.from('GPSLatitude=34.37', 'ascii')),
    chunk('tEXt', Buffer.from('Comment\0拍摄于自家果园', 'utf8')),
    chunk('IDAT', Buffer.from([1, 2, 3, 4, 5])),
    chunk('IEND', Buffer.alloc(0)),
  ])
  const r = stripPng(original)

  assert.equal(r.hadGps, true)
  assert.deepEqual(r.removed.sort(), ['eXIf', 'tEXt'])
  // ⚠️ IDAT 是像素数据，必须原样
  assert.ok(r.bytes.includes(Buffer.from([1, 2, 3, 4, 5])), 'IDAT 像素数据必须留下')
  assert.ok(r.bytes.includes(Buffer.from('IHDR', 'ascii')), 'IHDR 必须留下')
  assert.ok(r.bytes.includes(Buffer.from('IEND', 'ascii')), 'IEND 必须留下')
  assert.ok(!r.bytes.includes(Buffer.from('Exif', 'ascii')), 'Exif 块该没了')
  assert.ok(r.bytes.length < original.length)
})

// 最关键一条：断言挂了 = WebP/HEIC 带着 GPS 进存储，而回执说处理过了
test('不支持的格式**明确抛**，不"原样放过还报告已剥离"', () => {
  // ⚠️ 这是最关键的一条：悄悄返回原字节 = 照片带着 GPS 进了存储，
  //    而回执说处理过了 —— 比不做还糟
  assert.throws(() => stripMetadata(Buffer.alloc(100), 'image/webp'), /暂不支持剥离 image\/webp/)
  assert.throws(() => stripMetadata(Buffer.alloc(100), 'image/heic'), /暂不支持剥离 image\/heic/)
  assert.equal(STRIP_SUPPORTED['image/webp'], false, '支持表要如实说 WebP 没做')
  assert.equal(STRIP_SUPPORTED['image/heic'], false)
})

// 两个 sha256 是审计凭据：断言挂了 = 报告"处理过了"但字节没变
test('stripMetadata 返回前后 sha256，且不一致（证明真的改了字节）', () => {
  const original = jpegWith(exifWithGps())
  const r = stripMetadata(original, 'image/jpeg')
  assert.notEqual(r.beforeSha256, r.afterSha256, '剥了东西 sha256 就该变')
  assert.match(r.beforeSha256, /^[0-9a-f]{64}$/)
  assert.match(r.afterSha256, /^[0-9a-f]{64}$/)
  assert.equal(Buffer.concat([r.bytes]).length, r.bytes.length)
})

// ── 附：一个跟 EXIF 无关但同源的小知识点 ──
// ⚠️ 这段本来该放 sync 测试里，但它解释的是**测试为什么会随机失败**，
//    放在这里当"我自己踩过的坑"记录更合适。
