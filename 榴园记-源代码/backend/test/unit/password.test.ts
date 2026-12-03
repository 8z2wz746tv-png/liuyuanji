/**
 * 密码模块的单元测试。
 *
 * ⚠️ **这里测的是安全属性，不是"函数能跑"**：
 *    盐随机、错密码拒绝、坏数据不抛、参数被改不炸内存。
 *    少任何一条，密码登录就是个洞。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  PASSWORD_MAX, PASSWORD_MIN, SCRYPT_N, SCRYPT_R,
  checkPasswordStrength, hashPassword, verifyPassword,
} from '../../src/modules/auth/password.ts'

// 六段格式 scrypt$N$r$p$salt$hash：断言挂了 = 参数没入串，以后升参数老密码全废
test('哈希串里带着参数（换参数后老密码还能验）', async () => {
  const h = await hashPassword('shiliu2026')
  const parts = h.split('$')
  assert.equal(parts.length, 6, '格式必须是 scrypt$N$r$p$salt$hash')
  assert.equal(parts[0], 'scrypt')
  assert.equal(Number(parts[1]), SCRYPT_N)
  assert.equal(Number(parts[2]), SCRYPT_R)
  // ⚠️ 这一条是"以后能平滑升级参数"的依据 —— 参数不写在串里就没法升级
})

// 四种错法（差一字符/空/大小写）都必须拒：断言挂了 = 密码校验形同虚设
test('正确的密码能验过，错的验不过', async () => {
  const h = await hashPassword('shiliu2026')
  assert.equal(await verifyPassword('shiliu2026', h), true)
  assert.equal(await verifyPassword('shiliu2025', h), false, '差一个字符也必须拒')
  assert.equal(await verifyPassword('', h), false)
  assert.equal(await verifyPassword('SHILIU2026', h), false, '大小写敏感')
})

// 断言挂了 = 盐固定，库里两个人密码相同一眼就能看出来
test('同一个密码两次哈希**不一样**（盐是随机的）', async () => {
  const a = await hashPassword('shiliu2026')
  const b = await hashPassword('shiliu2026')
  assert.notEqual(a, b, '盐固定的话，两个人密码相同就能从库里看出来')
  // 但两个都能验过
  assert.equal(await verifyPassword('shiliu2026', a), true)
  assert.equal(await verifyPassword('shiliu2026', b), true)
})

// 五种畸形哈希串：断言挂了 = 库里一条脏数据就能让登录接口 500
test('**坏数据返回 false，不抛异常**（不然整个登录接口 500）', async () => {
  for (const bad of ['', 'garbage', 'scrypt$1$2$3', 'scrypt$a$b$c$d$e', 'md5$1$1$1$AAAA$AAAA']) {
    assert.equal(await verifyPassword('x', bad), false, `坏串必须返回 false: ${bad}`)
  }
})

// 拒绝服务入口：N=2^30 一次要 128 GiB。断言挂了 = 改库就能把进程打死
test('⚠️ 库里的参数被人改大 → 拒绝，不能把内存吃光', async () => {
  // N=2^30 的话一次哈希要 128 GiB 内存。这是**拒绝服务**入口。
  assert.equal(await verifyPassword('x', 'scrypt$1073741824$8$1$AAAA$AAAA'), false)
  assert.equal(await verifyPassword('x', 'scrypt$32768$999$1$AAAA$AAAA'), false, 'r 也要挡')
  assert.equal(await verifyPassword('x', 'scrypt$32768$8$999$AAAA$AAAA'), false, 'p 也要挡')
})

// 八种输入覆盖各条规则：断言挂了 = 弱密码能注册进来，或者正常密码被误拒
test('密码强度：太短 / 太常见 / 只有一种字符 都要拒', () => {
  assert.equal(checkPasswordStrength('1234567').ok, false, `${PASSWORD_MIN - 1} 位要拒`)
  assert.equal(checkPasswordStrength('abcdefgh').ok, false, '光有字母要拒')
  assert.equal(checkPasswordStrength('12345678').ok, false, '光有数字要拒')
  assert.equal(checkPasswordStrength('aaaaaaaa').ok, false, '重复字符要拒')
  assert.equal(checkPasswordStrength('password').ok, false, '常见密码要拒')
  assert.equal(checkPasswordStrength('Password1').ok, false, '常见密码大小写变体也要拒')
  assert.equal(checkPasswordStrength('shiliu2026').ok, true)
  assert.equal(checkPasswordStrength('a1'.repeat(PASSWORD_MAX)).ok, false, '超长要拒')
})

// 400 字符本地就被拒：断言挂了 = 1MB 的"密码"要一路走到 scrypt 才被挡
test('⚠️ 密码长度上限挡的是"超长输入拖慢服务"，不是安全', () => {
  // scrypt 的耗时跟密码长度关系不大，但 1MB 的"密码"传进来也要占带宽和内存
  const long = 'a1'.repeat(200)
  assert.equal(long.length > PASSWORD_MAX, true)
  assert.equal(checkPasswordStrength(long).ok, false)
})
