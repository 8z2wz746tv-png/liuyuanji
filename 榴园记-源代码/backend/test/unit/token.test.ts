/**
 * JWT 与重放回执的单元测试。
 * ⚠️ 这里生成一对**真的 Ed25519 密钥**来签验，不用假密钥 —— 
 *    假密钥测不出"算法写死 EdDSA"这类问题。
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'

import { TokenService } from '../../src/modules/auth/token.ts'
import { testConfig } from '../_config.ts'

/** 现生成一对真 Ed25519 密钥（PEM）。用假密钥测不出"算法被写死/降级"这类问题 */
function keys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

/**
 * 造一个配好密钥的 `TokenService`，`over` 用来覆盖 issuer 这类字段。
 * ⚠️ 每调一次都换一对新密钥 —— 想验"同一对密钥"的用例必须自己传 `keys()` 的结果。
 */
function svc(over: Record<string, string> = {}) {
  const k = keys()
  return new TokenService(
    testConfig({ JWT_PRIVATE_KEY: k.priv, JWT_PUBLIC_KEY: k.pub, ...over })
  )
}

// 三方（sub/sid/jti）都要在：断言挂了 = 下游拿不到会话 id，登出/踢人做不了
test('签出来的 access 能验，且带 sub/sid/jti', async () => {
  const s = svc()
  // ⚠️ 用**当前时间**签。我第一版写了个 2023 年的固定时间戳，
  //    签出来的 token exp 早过了 —— 测试自己写错，不是代码的问题。
  const t = await s.signAccess('user-1', 'sess-1', Date.now())
  const c = await s.verifyAccess(t)
  assert.ok(c)
  assert.equal(c.sub, 'user-1')
  assert.equal(c.sid, 'sess-1')
  assert.ok(c.jti.length > 0)
})

// 断言挂了 = 验签没真参与，随便一对密钥都能过
test('换一对密钥就验不过（签名真的生效了）', async () => {
  const a = svc()
  const t = await a.signAccess('u', 's', Date.now())
  const b = svc()
  assert.equal(await b.verifyAccess(t), null, '别的密钥签的 token 不该通过')
})

// 同一个密钥、不同 issuer：断言挂了 = 别的系统的 token 能拿来登我们的
test('issuer 不对不给过', async () => {
  const k = keys()
  const signer = new TokenService(testConfig({ JWT_PRIVATE_KEY: k.priv, JWT_PUBLIC_KEY: k.pub, JWT_ISSUER: 'evil' }))
  const t = await signer.signAccess('u', 's', Date.now())
  const verifier = new TokenService(testConfig({ JWT_PRIVATE_KEY: k.priv, JWT_PUBLIC_KEY: k.pub, JWT_ISSUER: 'shiliu' }))
  assert.equal(await verifier.verifyAccess(t), null)
})

// 签一个 16 分钟前的（access 期限 15 分钟）：断言挂了 = 过期 token 永久可用
test('过期就验不过', async () => {
  const s = svc()
  // 签一个 16 分钟前的 token（access 是 15 分钟）
  const t = await s.signAccess('u', 's', Date.now() - 16 * 60_000)
  assert.equal(await s.verifyAccess(t), null)
})

// 只改最后一个字符：断言挂了 = 只验格式不验签名
test('乱改一个字符就验不过', async () => {
  const s = svc()
  const t = await s.signAccess('u', 's', Date.now())
  const tampered = t.slice(0, -2) + (t.endsWith('A') ? 'B' : 'A')
  assert.equal(await s.verifyAccess(tampered), null)
})

// 封的是 refresh token 原文：断言挂了 = 密文被改还能解出垃圾（GCM 认证没生效）
test('重放回执：封了能开，改了开不了', () => {
  const s = svc()
  const sealed = s.sealReplay('{"refreshToken":"secret"}')
  assert.equal(s.openReplay(sealed), '{"refreshToken":"secret"}')
  // 篡改密文 → GCM 认证失败 → null（不是静默解出垃圾）
  const parts = sealed.split('.')
  const bad = [parts[0], parts[1], parts[2], 'AAAA' + parts[3]!.slice(4)].join('.')
  assert.equal(s.openReplay(bad), null)
  assert.equal(s.openReplay('garbage'), null)
})

// 两次不同 + 至少 40 字符：断言挂了 = 用了可预测源或截短了，会被猜中
test('refresh token 是随机且够长', () => {
  const s = svc()
  const a = s.newRefreshToken()
  const b = s.newRefreshToken()
  assert.notEqual(a, b)
  assert.ok(a.length >= 40, `32 字节 base64url 应该有 43 字符，实际 ${a.length}`)
})
