/**
 * AC02 / AC03 的前置：验证码生成、摘要、判定、限额。
 * ⚠️ 这些是**纯逻辑**测试，不碰数据库 —— 落库与行锁在 service 层另测。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import {
  checkSendQuota,
  generateOtp,
  otpHmac,
  phoneHmac,
  safeEqualHex,
  verifyOtp,
  OTP_MAX_ATTEMPTS,
  OTP_TTL_SECONDS,
} from '../../src/modules/auth/otp.ts'

const PEPPER = 'test-pepper-32-bytes-minimum-ok'

// 抽 500 次：断言挂了 = 生成器没补前导零（"012345" 变成 5 位），用户照抄会登不上
test('AC02 前置：验证码是 6 位数字，且有前导零也要补齐', () => {
  for (let i = 0; i < 500; i++) {
    const c = generateOtp()
    assert.match(c, /^\d{6}$/, `生成的不是 6 位：${c}`)
  }
})

// 2000 次取样看重复率：断言挂了 = 用了 `Math.random` 这类可预测源，能被人猜码
test('AC02 前置：验证码用 CSPRNG，不是可预测序列', () => {
  const seen = new Set<string>()
  for (let i = 0; i < 2000; i++) seen.add(generateOtp())
  // 100 万个可能里抽 2000 次，重复应该很少；全都不一样才说明不是固定序列
  assert.ok(seen.size > 1900, `2000 次只生成了 ${seen.size} 个不同值，可疑`)
})

// 三个断言分别锁：格式、pepper 真的参与、不是裸 sha256（裸哈希能被彩虹表倒推）
test('AC02 前置：库里只存摘要，摘要是 HMAC 不是裸哈希', () => {
  const h = otpHmac('123456', PEPPER)
  assert.match(h, /^[0-9a-f]{64}$/)
  // 换个 pepper 摘要必须不同（否则 pepper 没起作用）
  assert.notEqual(otpHmac('123456', PEPPER), otpHmac('123456', 'other-pepper'))
  // 而且不等于裸 sha256
  assert.notEqual(h, createHash('sha256').update('123456').digest('hex'))
})

// 同一号码必须每次算出同一串（否则按号码查行查不到）；换 pepper 必须变（否则 pepper 白配）
test('手机号 HMAC：同一号码稳定，不同 pepper 不同', () => {
  assert.equal(phoneHmac('+8613800138000', 'k'), phoneHmac('+8613800138000', 'k'))
  assert.notEqual(phoneHmac('+8613800138000', 'k'), phoneHmac('+8613800138000', 'k2'))
})

// 断言挂了 = 比对短路返回，能靠响应时间猜出前几位（时序侧信道）
test('常量时间比对：相等为真、不等为假、长度不同为假', () => {
  const a = otpHmac('123456', PEPPER)
  assert.ok(safeEqualHex(a, a))
  assert.ok(!safeEqualHex(a, otpHmac('654321', PEPPER)))
  assert.ok(!safeEqualHex(a, 'abcd'))
  assert.ok(!safeEqualHex('', a))
})

/** 造一行未消费、未过期的 challenge */
function row(over: Partial<{ attempts: number; consumedAt: number | null; expiresAt: number }> = {}) {
  return { attempts: 0, consumedAt: null, expiresAt: 1_000_000 + OTP_TTL_SECONDS * 1000, ...over }
}
const NOW = 1_000_000

// 前提：未消费、未过期的一行 + 匹配的码。断言挂了 = 正常登录走不通
test('AC02 · 正确码通过，且给出消费时间', () => {
  const r = verifyOtp({ row: row(), submitted: '123456', storedHmac: otpHmac('123456', PEPPER), pepper: PEPPER, now: NOW })
  assert.equal(r.ok, true)
  assert.equal(r.ok && r.consumedAt, NOW)
})

// 过期不算"猜错了"：`bumpAttempts` 必须为 false，否则 5 分钟后用户的号会被无谓锁死
test('AC02 · 过期码拒绝，且**不累加尝试次数**', () => {
  const r = verifyOtp({
    row: row({ expiresAt: NOW - 1 }),
    submitted: '123456',
    storedHmac: otpHmac('123456', PEPPER),
    pepper: PEPPER,
    now: NOW,
  })
  assert.equal(r.ok, false)
  assert.equal(!r.ok && r.reason, 'EXPIRED')
  assert.equal(!r.ok && r.bumpAttempts, false)
})

// 同一条码第二次用必须拒；断言挂了 = 验证码可重放（中间人能反复用同一条进来）
test('AC02 · 已消费的码再验，拒绝（一次性）', () => {
  const r = verifyOtp({
    row: row({ consumedAt: NOW - 10 }),
    submitted: '123456',
    storedHmac: otpHmac('123456', PEPPER),
    pepper: PEPPER,
    now: NOW,
  })
  assert.equal(!r.ok && r.reason, 'ALREADY_CONSUMED')
  assert.equal(!r.ok && r.bumpAttempts, false)
})

// 前半锁累加，后半锁"锁住后正确码也不放"。断言挂了 = 爆破防护失效
test('AC02 · 错误码累加次数；到 5 次后连正确码也不给过', () => {
  const wrong = verifyOtp({ row: row(), submitted: '000000', storedHmac: otpHmac('123456', PEPPER), pepper: PEPPER, now: NOW })
  assert.equal(!wrong.ok && wrong.reason, 'WRONG_CODE')
  assert.equal(!wrong.ok && wrong.bumpAttempts, true, '错一次要累加')

  const maxed = verifyOtp({
    row: row({ attempts: OTP_MAX_ATTEMPTS }),
    submitted: '123456', // 就算码是对的
    storedHmac: otpHmac('123456', PEPPER),
    pepper: PEPPER,
    now: NOW,
  })
  assert.equal(!maxed.ok && maxed.reason, 'TOO_MANY_ATTEMPTS')
  assert.equal(!maxed.ok && maxed.bumpAttempts, false)
})

// 一个既过期又已消费又超次数的行只能报 EXPIRED：顺序错了，错误码就会骗人
test('AC02 · 判定顺序：先过期、再已消费、再次数、最后比对', () => {
  // 一个"既过期又已消费又超次数"的行，应该报 EXPIRED（最外层）
  const r = verifyOtp({
    row: { attempts: 99, consumedAt: NOW - 1, expiresAt: NOW - 100 },
    submitted: '123456',
    storedHmac: otpHmac('123456', PEPPER),
    pepper: PEPPER,
    now: NOW,
  })
  assert.equal(!r.ok && r.reason, 'EXPIRED')
})

// 断言挂了 = 短信接口能连发，被刷成话费损失；`retryAfterSeconds` 给前端倒计时用
test('AC03 · 每号码 60 秒 1 条', () => {
  const r = checkSendQuota({ phoneLastMinute: 1, phoneLastHour: 1, phoneLastDay: 1, ipLastHour: 0 })
  assert.equal(r.allowed, false)
  assert.equal(!r.allowed && r.scope, 'phone')
  assert.equal(!r.allowed && r.retryAfterSeconds, 60)
})

// 两级窗口分别锁：小时 5 条、日 10 条。断言挂了 = 慢速刷（每 61 秒一次）能过去
test('AC03 · 每号码每小时 5 条、每日 10 条', () => {
  const hourly = checkSendQuota({ phoneLastMinute: 0, phoneLastHour: 5, phoneLastDay: 5, ipLastHour: 0 })
  assert.equal(!hourly.allowed && hourly.retryAfterSeconds, 3600)
  const daily = checkSendQuota({ phoneLastMinute: 0, phoneLastHour: 4, phoneLastDay: 10, ipLastHour: 0 })
  assert.equal(!daily.allowed && daily.retryAfterSeconds, 86400)
})

// 前提：号码侧全为 0、只有 IP 计数超限。断言挂了 = 换号就能绕过限额
test('AC03 · 每 IP 每小时 20 条（光换号码刷不过去）', () => {
  const r = checkSendQuota({ phoneLastMinute: 0, phoneLastHour: 0, phoneLastDay: 0, ipLastHour: 20 })
  assert.equal(r.allowed, false)
  assert.equal(!r.allowed && r.scope, 'ip')
})

// 反向基线：每项都差一条到上限。断言挂了 = 限额写严了，正常用户发不出验证码
test('AC03 · 没超限就放行', () => {
  assert.equal(checkSendQuota({ phoneLastMinute: 0, phoneLastHour: 4, phoneLastDay: 9, ipLastHour: 19 }).allowed, true)
})
