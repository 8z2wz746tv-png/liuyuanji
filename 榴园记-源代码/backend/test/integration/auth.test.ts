/**
 * AC02 的端到端验证（真 PostgreSQL，不用 mock）。
 *
 * ⚠️ **不用假 db 或内存假表** —— 那样测的是"我的 mock 对不对"，
 *    不是"并发下数据库会不会放两个请求都过"。
 */
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { AuthService } from '../../src/modules/auth/service.ts'
import { DevSmsProvider } from '../../src/modules/auth/sms.ts'
import { TokenService } from '../../src/modules/auth/token.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

/**
 * ⚠️ **每次跑用不同的号码**。
 *
 * 我第一版用了写死的 `13900001111`，结果**第二次跑就失败** ——
 * 不是代码坏了，是撞上了"每号码 60 秒只能发 1 条"的限额（那是**正确行为**）。
 * 固定数据的测试跑一次就废，等于没测。
 */
let phoneSeq = 0
/**
 * 造一个新 IP，避开「每 IP 每小时 20 条」的限额（写死的 IP 跑几次就撞）。
 * @returns 形如 `10.x.x.x` 的假 IP，每次调用都不同
 */
function freshIp(): string {
  return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`
}

/**
 * 造一个新手机号，避开「每号 60 秒 1 条」的限额。
 * @returns 11 位号码：固定 `139` 头 + 4 位随机 + 4 位递增序号（保证同进程内不重）
 */
function freshPhone(): string {
  phoneSeq += 1
  const rand = String(Math.floor(Math.random() * 10000)).padStart(4, '0')
  const seq = String(phoneSeq).padStart(4, '0')
  return `139${rand}${seq}`
}

/**
 * 装一个真的 `AuthService`（真 sms provider、真 JWT 签发、真库）。
 * @param pool 连到 DATABASE_URL_TEST 的连接池
 * @returns `{ sms, svc }`：`sms` 用来 `peek` 开发收件箱里的验证码，`svc` 是被测对象
 */
function makeService(pool: Pool) {
  const sms = new DevSmsProvider()
  const config = testConfig()
  // ⚠️ 必须传真 TokenService —— verifyOtp 现在签真 JWT，
  //    不传的话登录会返回一个没人认的占位串（实测踩到）
  const svc = new AuthService({ pool, config, sms, tokens: new TokenService(config) })
  return { sms, svc }
}

// 守的是：发码→验码的happy path 真的落库，且 refresh token 只存 hash。
// 红了 = 登录链路断了、session/token 没落库，或 token 被明文存进库
test('AC02 · 发码 → 验码 → 拿到 session 与 refresh token（真库）', async (t) => {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return
  }
  const pool = new Pool({ connectionString: url, max: 5 })
  const { sms, svc } = makeService(pool)
  const phone = freshPhone()

  const sent = await svc.sendOtp(phone, freshIp())
  assert.equal(sent.ok, true)
  // ⚠️ dev provider **真的没发**，如实报
  assert.equal(sent.ok && sent.reallySent, false, 'dev provider 不许谎报已发送')

  const code = sms.peek('+86' + phone)
  assert.ok(code, 'dev inbox 里应该能读到码')

  const v = await svc.verifyOtp({
    rawPhone: phone,
    code: code!,
    platform: 'h5',
    deviceLabel: '测试',
    termsVersion: 'v1',
    privacyVersion: 'v1',
  })
  assert.equal(v.ok, true, `验码应该成功：${JSON.stringify(v)}`)
  assert.ok(v.ok && v.sessionId)
  assert.ok(v.ok && v.refreshToken.length > 20)

  // SQL 回读：session 和 token 真的落库了
  const s = await pool.query('SELECT count(*)::int AS n FROM auth_sessions WHERE id = $1', [v.ok ? v.sessionId : ''])
  assert.equal(s.rows[0].n, 1, 'session 应该落库')
  const r = await pool.query('SELECT count(*)::int AS n FROM refresh_tokens WHERE session_id = $1', [v.ok ? v.sessionId : ''])
  assert.equal(r.rows[0].n, 1, 'refresh token 应该落库')
  // ⚠️ 库里存的是 hash，**不是原文**
  const raw = await pool.query('SELECT count(*)::int AS n FROM refresh_tokens WHERE token_hash = $1', [
    Buffer.from(v.ok ? v.refreshToken : '', 'utf8'),
  ])
  assert.equal(raw.rows[0].n, 0, '不该能用原文查到 token —— 说明存的是原文不是 hash')

  await pool.end()
})

// 守的是：同一个码并发验两次只能成功一次（行锁 + 一次性消费）。
// 红了 = 两个请求都过了 —— 一封验证码能签两个 session
test('AC02 · 同一个码并发验两次，只有一次成功（行锁 + 一次性消费）', async (t) => {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return
  }
  const pool = new Pool({ connectionString: url, max: 10 })
  const { sms, svc } = makeService(pool)
  const phone = freshPhone()

  await svc.sendOtp(phone, freshIp())
  const code = sms.peek('+86' + phone)!

  const args = {
    rawPhone: phone,
    code,
    platform: 'app' as const,
    deviceLabel: null,
    termsVersion: 'v1',
    privacyVersion: 'v1',
  }
  // ⚠️ 真的并发，不是顺序调两次
  const [a, b] = await Promise.all([svc.verifyOtp(args), svc.verifyOtp(args)])
  const okCount = [a, b].filter((x) => x.ok).length
  assert.equal(okCount, 1, `应该恰好一次成功，实际 ${okCount} 次（一次性消费失效了）`)

  const failed = a.ok ? b : a
  assert.ok(!failed.ok)
  assert.ok(
    ['OTP_INVALID', 'OTP_ALREADY_CONSUMED'].includes(failed.error),
    `失败原因应该是"码已用过"，实际 ${!failed.ok ? failed.error : ''}`
  )

  // SQL 回读：只签了一个 session
  const n = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM auth_sessions s
       JOIN users u ON u.id = s.user_id
      WHERE u.phone_ciphertext = $1`,
    [`PLAINTEXT_PENDING_KMS:+86${phone}`]
  )
  assert.equal(n.rows[0]?.n, 1, `应该只有一个 session，实际 ${n.rows[0]?.n}`)
  await pool.end()
})

// 守的是：错满 5 次后连正确码也拒，且 attempts 真的记到库里。
// 红了 = 可以无限猜验证码，或计数没落库（重启就清零）
test('AC02 · 错 5 次后，正确的码也不给过', async (t) => {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return
  }
  const pool = new Pool({ connectionString: url, max: 5 })
  const { sms, svc } = makeService(pool)
  const phone = freshPhone()
  await svc.sendOtp(phone, freshIp())
  const code = sms.peek('+86' + phone)!

  const base = { rawPhone: phone, platform: 'app' as const, deviceLabel: null, termsVersion: 'v1', privacyVersion: 'v1' }
  for (let i = 0; i < 5; i++) {
    const r = await svc.verifyOtp({ ...base, code: '000000' })
    assert.equal(r.ok, false)
  }
  const good = await svc.verifyOtp({ ...base, code })
  assert.equal(good.ok, false, '错满 5 次后正确码也不该过')
  assert.equal(!good.ok && good.error, 'OTP_TOO_MANY_ATTEMPTS')

  // SQL 回读 attempts
  const a = await pool.query<{ attempts: number }>(
    `SELECT attempts FROM otp_challenges WHERE phone_hmac = $1 ORDER BY created_at DESC LIMIT 1`,
    [Buffer.from(createHmac('sha256', testConfig().phoneIndexKey).update('+86' + phone).digest('hex'), 'hex')]
  )
  assert.equal(a.rows[0]?.attempts, 5, `attempts 应该是 5，实际 ${a.rows[0]?.attempts}`)
  await pool.end()
})
