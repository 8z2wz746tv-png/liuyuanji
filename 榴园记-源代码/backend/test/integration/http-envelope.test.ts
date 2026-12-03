/**
 * M0 · HTTP 外壳的集成测试（用 fastify.inject，不起真实端口）。
 *
 * ⚠️ 这些断言来自**实测踩到的坑**，不是照着文档抄的：
 *    限流超限原本返回 **500**（被通用兜底吞了），
 *    前端会显示"服务端出错了"，而其实是"你点太快了"。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildApp } from '../../src/app.ts'
import { testConfig } from '../_config.ts'

// 守的是：404 也走统一信封。红了 = 前端在某些错误上拿到另一套形状（statusCode/error）
test('不存在的路由也返回统一信封，不是 Fastify 默认形状', async () => {
  const app = await buildApp({ config: testConfig() })
  const r = await app.inject({ method: 'GET', url: '/api/v1/does-not-exist' })
  assert.equal(r.statusCode, 404)
  const b = r.json()
  assert.equal(b.ok, false)
  assert.equal(b.code, 'NOT_FOUND')
  assert.ok(typeof b.message === 'string' && b.message.length > 0)
  assert.ok(typeof b.hint === 'string' && b.hint.length > 0)
  assert.ok(typeof b.requestId === 'string' && b.requestId.length > 0)
  // ⚠️ Fastify 默认会带 statusCode/error 字段，那是**另一套形状**
  assert.equal(b.statusCode, undefined)
  await app.close()
})

// 守的是：每个响应都带 X-Request-Id。红了 = 线上报错后查不到对应日志
test('响应带 X-Request-Id（出故障能追日志）', async () => {
  const app = await buildApp({ config: testConfig() })
  const r = await app.inject({ method: 'GET', url: '/health/live' })
  assert.ok(r.headers['x-request-id'], 'X-Request-Id 必须有')
  await app.close()
})

// 守的是：白名单内放行、名单外 403 且话术不提账号。红了 = 要么被随便跨域，要么用户被指向错误的排查方向
test('CORS：白名单内放行、白名单外拒绝且话术说清是来源问题', async () => {
  const app = await buildApp({ config: testConfig() })
  const ok = await app.inject({ method: 'GET', url: '/health/live', headers: { origin: 'http://127.0.0.1:4400' } })
  assert.equal(ok.statusCode, 200)
  assert.equal(ok.headers['access-control-allow-origin'], 'http://127.0.0.1:4400')

  const bad = await app.inject({ method: 'GET', url: '/health/live', headers: { origin: 'http://evil.example.com' } })
  assert.equal(bad.statusCode, 403)
  const b = bad.json()
  assert.equal(b.code, 'FORBIDDEN')
  // ⚠️ 默认 FORBIDDEN 话术是"换个账号或联系管理员"，跟跨域被拒对不上
  assert.ok(!b.hint.includes('账号'), `CORS 拒绝不该说账号，实际：${b.hint}`)
  await app.close()
})

// 守的是：超限是 429 + Retry-After，不是被兜底吞成 500。红了 = 用户看到「服务端出错」而不是「点太快」
test('限流超限返回 429 + Retry-After，不是 500', async () => {
  const app = await buildApp({ config: testConfig() })
  // 挂一条低阈值的路由，避免打 120 次
  app.get('/api/v1/limited', { config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async () => ({ ok: true }))
  let last = await app.inject({ method: 'GET', url: '/api/v1/limited' })
  for (let i = 0; i < 3; i++) last = await app.inject({ method: 'GET', url: '/api/v1/limited' })
  assert.equal(last.statusCode, 429, `第 4 次应该是 429，实际 ${last.statusCode}`)
  assert.ok(last.headers['retry-after'], '429 必须带 Retry-After（规格 03 §1）')
  const b = last.json()
  assert.equal(b.ok, false)
  assert.equal(b.code, 'RATE_LIMITED')
  await app.close()
})

// 守的是：helmet 的 CSP 头在。红了 = 安全头被某次改 app.ts 时漏掉
test('helmet 生效：有 CSP', async () => {
  const app = await buildApp({ config: testConfig() })
  const r = await app.inject({ method: 'GET', url: '/health/live' })
  assert.ok(r.headers['content-security-policy'], 'API 站点也要有 CSP')
  await app.close()
})

// 守的是：live 只证明进程活着，ready 在库没接时必须是 503。
// 红了 = 部署系统会把一个连不上库的实例当成可用
test('健康检查：live 只报进程活着；数据库没接时 ready 是 503 不是 200', async () => {
  const app = await buildApp({ config: testConfig() })
  const live = await app.inject({ method: 'GET', url: '/health/live' })
  assert.equal(live.statusCode, 200)
  assert.equal(live.json().buildSha, 'test-sha')

  const ready = await app.inject({ method: 'GET', url: '/health/ready' })
  // ⚠️ **这条是刻意的**：数据库还没接就不能报就绪。
  //    返回 200 冒充"功能完成"是规格明令禁止的。
  assert.equal(ready.statusCode, 503)
  assert.equal(ready.json().reason, 'DB_NOT_WIRED')
  await app.close()
})
