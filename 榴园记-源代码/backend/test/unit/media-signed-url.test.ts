import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MEDIA_URL_TTL_SECONDS, signMediaUrl, verifyMediaUrl } from '../../src/modules/media/signed-url.ts'

/**
 * 照片签名 URL 的守门。
 *
 * ⚠️ 为什么需要它：`<image src>` 带不了 Authorization 头，私有照片只能走签名 URL；
 *    而 App 端 `downloadFile` 实测不回调 —— 这条路是缩略图唯一的出路，
 *    签错了就是**别人的照片能被读**，所以把边界钉死。
 */

const KEY = 'test-media-url-key'
const MEDIA = '11111111-2222-3333-4444-555555555555'

function expIn(seconds: number): number {
  return Math.floor(Date.now() / 1000) + seconds
}

// 正向基线：签名对 + 未过期 → 放行。断言挂了 = 缩略图全裂
test('签名有效 → 通过', () => {
  const exp = expIn(MEDIA_URL_TTL_SECONDS)
  assert.equal(verifyMediaUrl(MEDIA, exp, signMediaUrl(MEDIA, exp, KEY), KEY), true)
})

// 断言挂了 = 拿一张的签名能读别人的照片（越权读私有素材）
test('换了 photo id → 不通过（防拿签名去读别的照片）', () => {
  const exp = expIn(600)
  const sig = signMediaUrl(MEDIA, exp, KEY)
  assert.equal(verifyMediaUrl('99999999-0000-0000-0000-000000000000', exp, sig, KEY), false)
})

// 断言挂了 = 密钥轮换后旧签名仍有效，或者签名压根没用密钥
test('换了密钥 → 不通过', () => {
  const exp = expIn(600)
  const sig = signMediaUrl(MEDIA, exp, KEY)
  assert.equal(verifyMediaUrl(MEDIA, exp, sig, 'another-key'), false)
})

// 断言挂了 = 过期签名永久可用，泄露一次就永久泄露
test('已过期 → 不通过（服务器时间为准）', () => {
  const exp = expIn(-1)
  assert.equal(verifyMediaUrl(MEDIA, exp, signMediaUrl(MEDIA, exp, KEY), KEY), false)
})

// 过期时刻必须入签名：断言挂了 = 客户端改 `exp` 就能无限续期
test('改了过期时刻（想延长）→ 不通过', () => {
  const exp = expIn(600)
  const sig = signMediaUrl(MEDIA, exp, KEY)
  assert.equal(verifyMediaUrl(MEDIA, exp + 3600, sig, KEY), false)
})

// 畸形输入必须是 false 而不是 throw：断言挂了 = 一条坏 URL 能把整个列表打成 500
test('签名不是十六进制 / 长度不对 → 不通过（不抛异常）', () => {
  const exp = expIn(600)
  assert.equal(verifyMediaUrl(MEDIA, exp, 'zzzz', KEY), false)
  assert.equal(verifyMediaUrl(MEDIA, exp, '', KEY), false)
  assert.equal(verifyMediaUrl(MEDIA, Number.NaN, 'abcd', KEY), false)
})
