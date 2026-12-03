/**
 * `AdminTokenService` 的**隔离性**单元测试。
 *
 * ⚠️ **为什么单独有这个文件**：我在 `admin-auth.test.ts` 里加过一条"用农户 iss/aud 签、
 *    sub 是真管理员 id 的 token 必须 401"，但**注入验证时它照样通过** ——
 *    把 issuer 改回跟农户一样也没红。因为 HTTP 那条路上有好几道
 *    （有没有 Authorization、verify 过不过、查库是不是 active 管理员），
 *    任何一道拒了都是 401，**断言"等于 401"区分不出是哪道拦的**。
 *
 *    这里把 `verify` 单独拿出来测：不经过 HTTP、不查库，所以通过/失败
 *    **只可能**由 iss/aud 与签名决定。注入验证：issuer 改回跟农户一样 → 本文件**立刻变红**。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { AdminTokenService } from '../../src/modules/admin/token.ts'
import { TokenService } from '../../src/modules/auth/token.ts'
import { testConfig } from '../_config.ts'

const ADMIN_ID = '11111111-1111-1111-1111-111111111111'

// 正向基线：断言挂了 = 管理员自己都登不进后台
test('管理员 token 自己验得过', async () => {
  const cfg = testConfig()
  const t = new AdminTokenService(cfg)
  const token = await t.sign(ADMIN_ID, Date.now())
  const claims = await t.verify(token)
  assert.ok(claims, '自己签的应该自己验得过')
  assert.equal(claims.sub, ADMIN_ID)
})

/**
 * ⚠️ **本文件的核心**：拿**农户那套签发逻辑**签一个 sub 是管理员 id 的 token。
 *
 *    这是真正危险的情况：sub 对得上、签名也是真的 ——
 *    **唯一能挡住它的就是 iss/aud 不一样**。
 */
test('农户 iss/aud 签的 token（即使 sub 是管理员 id）验不过', async () => {
  const cfg = testConfig()
  const farmer = new TokenService(cfg)
  const forged = await farmer.signAccess(ADMIN_ID, '22222222-2222-2222-2222-222222222222', Date.now())

  const claims = await new AdminTokenService(cfg).verify(forged)
  assert.equal(claims, null, '农户 iss/aud 的 token 在管理员这边必须是 null')
})

// 签一个 3 小时前起算的（TTL 2 小时）：断言挂了 = 后台 token 永久有效
test('过期的管理员 token 验不过', async () => {
  const cfg = testConfig()
  const t = new AdminTokenService(cfg)
  // 签一个**两小时前**就到期的（TTL 是 2 小时，所以往前挪 3 小时）
  const token = await t.sign(ADMIN_ID, Date.now() - 3 * 60 * 60 * 1000)
  assert.equal(await t.verify(token), null, '过期就该验不过')
})

// 只动 payload 段的末两字符：断言挂了 = 后台 token 可被随意改写提权
test('改一个字符就验不过（签名真的在起作用）', async () => {
  const cfg = testConfig()
  const t = new AdminTokenService(cfg)
  const token = await t.sign(ADMIN_ID, Date.now())
  // ⚠️ 改 payload 段（中间那段），别改到 header 上 —— 那样测的是另一个错
  const parts = token.split('.')
  assert.equal(parts.length, 3, 'JWT 应该是三段')
  const tampered = `${parts[0]}.${parts[1]!.slice(0, -2)}XX.${parts[2]}`
  assert.equal(await t.verify(tampered), null, '动过签名的 token 必须验不过')
})
