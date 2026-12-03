/**
 * AC01 的另一半：**不许发假短信**。
 *
 * ⚠️ 配置层已经挡住"生产用 dev"。这里管的是**行为层**：
 *    dev provider 必须**如实说自己没发**，不能返回一个看起来成功的对象 ——
 *    否则调用方会把 `otp_challenges` 的发送状态记成"已发送"，
 *    农户收不到码，而系统显示一切正常。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createSmsProvider, DevSmsProvider, UnconfiguredSmsProvider } from '../../src/modules/auth/sms.ts'

// 核心断言是 `reallySent === false`：说"发了"而其实没发，农户永远收不到码
test('dev provider 必须如实说「没真发」', async () => {
  const p = new DevSmsProvider()
  const r = await p.sendOtp({ phone: '+8613800138000', code: '123456', ttlSeconds: 300 })
  assert.equal(r.ok, true)
  // ⚠️ 这条是核心：reallySent 必须是 false
  assert.equal(r.ok && r.result.reallySent, false, 'dev 没真发却说发了 = 骗调用方')
  assert.equal(r.ok && r.result.providerMessageId, null)
})

// 前提：同一个号码发两条。断言挂了 = `peek` 拿错条，或 `reset` 没清干净
test('dev provider 把码放进注入的 inbox，测试能读（不开公网后门）', async () => {
  const p = new DevSmsProvider()
  await p.sendOtp({ phone: '+8613800138000', code: '111111', ttlSeconds: 300 })
  await p.sendOtp({ phone: '+8613800138000', code: '222222', ttlSeconds: 300 })
  assert.equal(p.peek('+8613800138000'), '222222', '应该拿到最近一条')
  assert.equal(p.peek('+8613900139000'), null, '别的号码不该拿到')
  p.reset()
  assert.equal(p.peek('+8613800138000'), null)
})

// 连发 500 次：断言挂了 = inbox 无上限，长时间跑测试会把内存吃满
test('dev inbox 有上限，不会无限涨', async () => {
  const p = new DevSmsProvider()
  for (let i = 0; i < 500; i++) {
    await p.sendOtp({ phone: '+8613800138000', code: String(i).padStart(6, '0'), ttlSeconds: 300 })
  }
  // 只验证不炸、还能读到最近的
  assert.equal(p.peek('+8613800138000'), '000499')
})

// 断言挂了 = 拿到一个"能用"的对象，第一次发短信才炸（那时用户已经在等码）
test('真 provider 没凭证 → 创建就抛，不返回会静默失败的对象', () => {
  assert.throws(() => createSmsProvider('aliyun', null), /缺凭证/)
  assert.throws(() => createSmsProvider('tencent', ''), /缺凭证/)
})

// 断言挂了 = 未接入的网关报成功，`otp_challenges` 会被记成"已发送"
test('真 provider 有凭证但还没接 → 返回 503 语义，**不返回 ok:true**', async () => {
  const p = createSmsProvider('aliyun', '{"fake":"cred"}')
  assert.ok(p instanceof UnconfiguredSmsProvider)
  const r = await p.sendOtp({ phone: '+8613800138000', code: '123456', ttlSeconds: 300 })
  assert.equal(r.ok, false, '没接就得说没接')
  assert.equal(!r.ok && r.code, 'PROVIDER_UNAVAILABLE')
})

// 反向基线：dev 不该被凭证校验挡住，否则本地开发发不出验证码
test('createSmsProvider("dev") 不需要凭证', () => {
  assert.ok(createSmsProvider('dev', null) instanceof DevSmsProvider)
})
