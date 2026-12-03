/**
 * 用**真实照片**验证剥离器。
 *
 * ⚠️ **为什么单写一个文件**：
 *    我在 `exif.test.ts` 里的 JPEG 是**手工拼的段结构** ——
 *    能精确控制"里面有 GPS"，但**它的 SOS 之后是我随便写的 4 个字节**。
 *
 *    真相机的 JPEG 在那之后是**真实的霍夫曼编码扫描数据**，
 *    会有 restart marker（`FF D0..D7`）、填充字节、以及**恰好在字节层面
 *
 *
 *
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { stripJpeg, stripMetadata } from '../../src/modules/media/exif.ts'

const DIR = join(import.meta.dirname, '../fixtures/real-photos')
const files = readdirSync(DIR).filter((f) => f.endsWith('.jpg'))

/** 用 macOS 的 sips 读尺寸。**读不出来 = 图片坏了** */
function decodeSize(path: string): { w: number; h: number } {
  const out = execFileSync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', path], { encoding: 'utf8' })
  const w = /pixelWidth:\s*(\d+)/.exec(out)?.[1]
  const h = /pixelHeight:\s*(\d+)/.exec(out)?.[1]
  if (!w || !h) throw new Error(`解码器读不出尺寸：${out}`)
  return { w: Number(w), h: Number(h) }
}

// 先立基准：素材本身能解码。红了 = 素材坏了或路径不对，后面几条的结论都不算数
test('真照片：先确认这批素材本身能被解码（基准）', () => {
  // ⚠️ 素材来源和"为什么是这 4 张"写在 fixtures/real-photos/README.md
  assert.ok(files.length >= 4, `应该有至少 4 张真照片，实际 ${files.length}`)
  for (const f of files) {
    const s = decodeSize(join(DIR, f))
    assert.ok(s.w > 0 && s.h > 0, `${f} 基线就该能解码`)
  }
})

// 守的是：真 JPEG 剥离后不抛错、SOI/EOI 还在、像素段逐字节不变、真解码器仍能打开且尺寸不变。
// 红了 = 剥离器把图改坏或直接崩在真实熵编码数据上
test('真照片：剥离**不抛错、结构完整、能重新解码**', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'shiliu-real-'))
  try {
    for (const f of files) {
      const src = join(DIR, f)
      const original = readFileSync(src)
      const before = decodeSize(src)

      // ① 不该抛 —— 真照片的熵编码数据里会有"看起来像段标记"的字节
      const r = stripJpeg(original)

      // ② 结构：SOI 开头、EOI 结尾
      assert.equal(r.bytes[0], 0xff, `${f}: 丢了 SOI`)
      assert.equal(r.bytes[1], 0xd8, `${f}: 丢了 SOI`)
      assert.equal(r.bytes[r.bytes.length - 2], 0xff, `${f}: 丢了 EOI`)
      assert.equal(r.bytes[r.bytes.length - 1], 0xd9, `${f}: 丢了 EOI`)

      // ③ **像素数据一个字节都没动**。
      //    做法：从 SOS 标记开始到结尾，原图和剥离后必须完全一致
      const sosOf = (b: Buffer): number => {
        // ⚠️ 只在**段结构**里找 SOS，不在全文件里 indexOf（那会命中像素数据）
        let i = 2
        while (i + 1 < b.length) {
          if (b[i] !== 0xff) throw new Error('结构异常')
          if (b[i + 1] === 0xda) return i
          const len = b.readUInt16BE(i + 2)
          i += 2 + len
        }
        throw new Error('没找到 SOS')
      }
      const a = original.subarray(sosOf(original))
      const bAfter = r.bytes.subarray(sosOf(r.bytes))
      assert.ok(a.equals(bAfter), `${f}: **像素数据被改动了** —— 剥离元数据不该动图`)

      // ④ **用真解码器确认还能打开，且尺寸不变**
      const out = join(tmp, f)
      writeFileSync(out, r.bytes)
      const after = decodeSize(out)
      assert.deepEqual(after, before, `${f}: 剥离后尺寸变了 ${JSON.stringify(before)} → ${JSON.stringify(after)}`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

// 如实记录覆盖边界：这批素材没有可剥的段。红了 = 素材被换过，这条和上一条的覆盖范围要重写
test('真照片：这批素材确实没有 EXIF（说明它们测不了 GPS 剥离）', () => {
  // ⚠️ **如实记下这件事**，免得以后有人以为这个文件覆盖了 GPS 场景
  for (const f of files) {
    const buf = readFileSync(join(DIR, f))
    const r = stripJpeg(buf)
    assert.deepEqual(r.removed, [], `${f} 竟然有可剥的段 —— 那这个文件能多覆盖一点，把断言改掉`)
    assert.equal(r.hadGps, false, `${f} 竟然有 GPS 字样`)
  }
})

// 守的是：`stripMetadata` 全路径下「没东西可剥时前后 sha256 相同」。
// 红了 = 它会在没剥掉任何东西的情况下改字节，图片内容会无辜变化
test('真照片：stripMetadata 走完整路径（含 sha256 前后对比）', () => {
  const buf = readFileSync(join(DIR, files[0]!))
  const r = stripMetadata(buf, 'image/jpeg')
  // 没东西可剥 → 前后 sha256 应该**相同**
  assert.equal(r.beforeSha256, r.afterSha256, '没剥掉东西的话 sha256 不该变')
  assert.deepEqual(r.removed, [])
})
