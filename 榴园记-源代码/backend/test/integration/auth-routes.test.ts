/**
 * 认证 HTTP 路由的端到端测试。**走真 HTTP（inject），真数据库。**
 *
 * ⚠️ 这补的是"service 层过了但没从 HTTP 打进来"那段。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Pool } from 'pg'

import { buildApp } from '../../src/app.ts'
import { DevSmsProvider } from '../../src/modules/auth/sms.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const ORIGIN = 'http://127.0.0.1:4399'

/** @returns 11 位假号码（`139` + 8 位随机），避开「每号 60 秒 1 条」的限额 */
function randPhone(): string {
  return `139${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`
}

/**
 * ⚠️ **每个请求用不同 IP**。
 *
 * 规格 01 §4 要求"每 IP 每小时 20 条"。整套测试都从 `127.0.0.1` 发，
 * 跑满 20 次之后**所有后续用例都撞限额** —— 报的是
 * `RATE_LIMITED … 等 3600 秒再试`，看起来像代码坏了，其实是**限额正确生效了**。
 *
 * `inject` 支持 `remoteAddress`，用它给每个请求一个独立 IP。
 * **不要为了测试通过去调大限额** —— 那会把一个安全设施测没了。
 * @returns 一个随机假 IP，给 `inject` 的 `remoteAddress` 用
 */
function randIp(): string {
  return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`
}

/**
 * 每个用例的开场：真库 + 开发短信 provider + 真 app（`db: null`，路由自己用 pool）。
 * @param t node:test 上下文，没有 DATABASE_URL_TEST 时用它 skip
 * @returns `{ pool, sms, app }`，或 null（已 skip）
 */
async function setup(t: { skip: (s: string) => void }) {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return null
  }
  const pool = new Pool({ connectionString: url, max: 6 })
  const sms = new DevSmsProvider()
  const app = await buildApp({ config: testConfig(), pool, sms, db: null })
  return { pool, sms, app }
}

// 守的是：发码接口的 happy path、响应里不泄漏验证码、同号立刻再发撞 429 且带 Retry-After。
// 红了 = 码被回显（谁都能登任何人）、或限额没生效
test('AC03 · /auth/otp 走通；超限返回 429 + Retry-After', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  const r1 = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/otp',
    headers: { origin: ORIGIN },
    remoteAddress: randIp(),
    payload: { phone },
  })
  assert.equal(r1.statusCode, 200, r1.body)
  const b = r1.json()
  assert.equal(b.ok, true)
  assert.equal(b.data.reallySent, false, 'dev provider 必须如实说没真发')
  // ⚠️ **响应里不许出现验证码**（生产环境更不许）
  assert.ok(!r1.body.includes(s.sms.peek('+86' + phone) ?? '不可能匹配'), '响应里泄漏了验证码')

  // 立刻再发一次 → 撞"每号码 60 秒 1 条"
  const r2 = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/otp',
    headers: { origin: ORIGIN },
    remoteAddress: randIp(),
    payload: { phone },
  })
  assert.equal(r2.statusCode, 429, `第二次应该 429，实际 ${r2.statusCode}: ${r2.body}`)
  assert.ok(r2.headers['retry-after'], '429 必须带 Retry-After')
  await s.app.close()
  await s.pool.end()
})

// 守的是：H5 的 refresh token 只走 cookie（HttpOnly / SameSite=Strict / Path 限定），body 里不出现。
// 红了 = refresh token 多一处泄漏面，或被别的路径带上
test('AC02 · /auth/otp → /auth/verify 走通；H5 拿 cookie、不回 refreshToken', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  await s.app.inject({ method: 'POST', url: '/api/v1/auth/otp', headers: { origin: ORIGIN },
    remoteAddress: randIp(), payload: { phone } })
  const code = s.sms.peek('+86' + phone)!

  const v = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/verify',
    headers: { origin: ORIGIN, 'x-client-platform': 'h5' },
    remoteAddress: randIp(),
    payload: { phone, code, termsVersion: 'v1', privacyVersion: 'v1' },
  })
  assert.equal(v.statusCode, 200, v.body)
  const b = v.json()
  assert.ok(b.data.accessToken)
  // ⚠️ H5 走 cookie，**body 里不回 refreshToken**（少一处泄漏面）
  assert.equal(b.data.refreshToken, undefined, 'H5 不该在 body 里回 refreshToken')
  const setCookie = v.headers['set-cookie']
  assert.ok(setCookie, 'H5 要有 Set-Cookie')
  const cookieStr = Array.isArray(setCookie) ? setCookie.join(';') : String(setCookie)
  assert.ok(cookieStr.includes('HttpOnly'), 'refresh cookie 必须 HttpOnly')
  assert.ok(cookieStr.includes('SameSite=Strict'), '必须 SameSite=Strict')
  assert.ok(cookieStr.includes('Path=/api/v1/auth'), 'Path 必须限定在 /api/v1/auth')
  await s.app.close()
  await s.pool.end()
})

// 守的是：cookie 刷新同时要过 Origin 白名单和 Idempotency-Key 两关。
// 红了 = CSRF 可打（缺/恶意 Origin 也放行），或缺幂等键也能刷新
test('AC07 · cookie 刷新：缺 Origin 拒绝、恶意 Origin 拒绝、合法 Origin 通过', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  await s.app.inject({ method: 'POST', url: '/api/v1/auth/otp', headers: { origin: ORIGIN },
    remoteAddress: randIp(), payload: { phone } })
  const code = s.sms.peek('+86' + phone)!
  const v = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/verify',
    headers: { origin: ORIGIN, 'x-client-platform': 'h5' },
    remoteAddress: randIp(),
    payload: { phone, code, termsVersion: 'v1', privacyVersion: 'v1' },
  })
  const raw = v.headers['set-cookie']
  const cookie = (Array.isArray(raw) ? raw[0]! : String(raw)).split(';')[0]!
  const idem = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

  // ① 缺 Origin（跨站表单提交就长这样）
  const noOrigin = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/refresh',
    headers: { 'x-client-platform': 'h5', 'idempotency-key': idem, cookie },
    remoteAddress: randIp(),
  })
  assert.equal(noOrigin.statusCode, 403, `缺 Origin 必须拒，实际 ${noOrigin.statusCode}`)

  // ② 恶意 Origin
  const evil = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/refresh',
    headers: { origin: 'http://evil.example.com', 'x-client-platform': 'h5', 'idempotency-key': idem, cookie },
    remoteAddress: randIp(),
  })
  assert.equal(evil.statusCode, 403, '白名单外的 Origin 必须拒')

  // ③ 合法 Origin → 通过
  const ok = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/refresh',
    headers: { origin: ORIGIN, 'x-client-platform': 'h5', 'idempotency-key': idem, cookie },
    remoteAddress: randIp(),
  })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.ok(ok.json().data.accessToken)

  // ④ 缺 Idempotency-Key
  const noKey = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/refresh',
    headers: { origin: ORIGIN, 'x-client-platform': 'h5', cookie },
    remoteAddress: randIp(),
  })
  assert.equal(noKey.statusCode, 400, '缺幂等键必须拒')

  await s.app.close()
  await s.pool.end()
})

// 守的是：请求体多一个未声明字段就 400 + VALIDATION_FAILED，并给出字段级错误。
// 红了 = 客户端能塞 `role: 'admin'` 这类字段进来（提权面）
test('未知字段一律拒（additionalProperties: false）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const r = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/otp',
    headers: { origin: ORIGIN },
    remoteAddress: randIp(),
    payload: { phone: randPhone(), role: 'admin' },
  })
  assert.equal(r.statusCode, 400, `多塞字段必须拒，实际 ${r.statusCode}: ${r.body}`)
  assert.equal(r.json().code, 'VALIDATION_FAILED')
  assert.ok(Array.isArray(r.json().details?.fieldErrors))
  await s.app.close()
  await s.pool.end()
})
