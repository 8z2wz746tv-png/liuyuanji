/**
 * AC04 的真库测试：refresh 轮换、响应丢失重试、旧 token 重用。
 *
 * ⚠️ 三个场景必须**分开断言**，不能都算"刷新失败" ——
 *    ② 要给回同一个 token（弱网下不能把农户登出），
 *    ③ 要撤销整个 session（token 被偷了）。
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { RefreshService } from '../../src/modules/auth/refresh.ts'
import { TokenService } from '../../src/modules/auth/token.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

// 夹具：每组用例现生成一对 ed25519 密钥，造真签名的 TokenService + RefreshService（不 mock 签名）
function make(pool: Pool) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const config = testConfig({
    JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    JWT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  })
  const tokens = new TokenService(config)
  return { svc: new RefreshService({ pool, config, tokens }), tokens }
}

/** 造一个用户 + session + refresh token，返回 token 原文 */
// 夹具场景：一个刚注册的用户、一个 app 端 30 天会话、一条未消费的 refresh（token 原文只在这里留一份）
async function seed(pool: Pool): Promise<{ sessionId: string; token: string }> {
  const uid = randomUUID()
  const sid = randomUUID()
  await pool.query(
    `INSERT INTO users (id, phone_ciphertext, phone_hmac, terms_version, privacy_version, consented_at)
     VALUES ($1,'t',$2,'v1','v1',now())`,
    [uid, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(
    `INSERT INTO auth_sessions (id, user_id, platform, expires_at) VALUES ($1,$2,'app', now() + interval '30 days')`,
    [sid, uid]
  )
  const token = randomUUID() + randomUUID()
  const { hashToken } = await import('../../src/modules/auth/token.ts')
  await pool.query(
    `INSERT INTO refresh_tokens (token_hash, session_id, expires_at) VALUES ($1,$2, now() + interval '30 days')`,
    [Buffer.from(hashToken(token), 'hex'), sid]
  )
  return { sessionId: sid, token }
}

// 守：一次 rotate 在行锁里把旧 token 标 consumed_at、插新 token、签出 sid 对得上的 access；红了 = 轮换没生效，用户会被无故登出
test('AC04 · 正常轮换：拿到新 token，旧的被消费', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 5 })
  const { svc, tokens } = make(pool)
  const { sessionId, token } = await seed(pool)

  const r = await svc.rotate(token, randomUUID())
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.ok(r.ok && !r.replayed, '第一次不该标成重放')
  assert.ok(r.ok && r.refreshToken !== token, '必须发新 token')
  // 新 access 能验
  const claims = r.ok ? await tokens.verifyAccess(r.accessToken) : null
  assert.equal(claims?.sid, sessionId)

  await pool.end()
})

// 守：同 Idempotency-Key 在 120 秒内重试，走 refresh_replays 回执拿回同一对 token；红了 = 弱网重发一次就把农户登出
test('AC04 · 响应丢失后同 key 重试：拿回**同一个**新 token（不登出农户）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 5 })
  const { svc } = make(pool)
  const { token } = await seed(pool)
  const key = randomUUID()

  const first = await svc.rotate(token, key)
  const retry = await svc.rotate(token, key)
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.ok(retry.ok && retry.replayed, '第二次应标成重放')
  assert.equal(first.ok && first.refreshToken, retry.ok ? retry.refreshToken : '', '必须是同一个 token')
  await pool.end()
})

// 守：旧 token 换个 key 再用 = 被偷，必须撤销整个 session（只拒这一次不够）；红了 = 小偷手里的新 token 还能续命
test('AC04 · 旧 token + 换 key = 被偷 → **撤销整个 session**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 5 })
  const { svc } = make(pool)
  const { sessionId, token } = await seed(pool)

  const first = await svc.rotate(token, randomUUID())
  assert.equal(first.ok, true)
  // 攻击者拿旧 token 换个 key 再用
  const attack = await svc.rotate(token, randomUUID())
  assert.equal(attack.ok, false)
  assert.equal(!attack.ok && attack.error, 'REFRESH_REUSED')

  // SQL 回读：session 真的被撤销了
  const s = await pool.query<{ revoked: boolean }>(
    `SELECT (revoked_at IS NOT NULL) AS revoked FROM auth_sessions WHERE id = $1`,
    [sessionId]
  )
  assert.equal(s.rows[0]?.revoked, true, 'session 必须被撤销 —— 只拒这一次不够，小偷手里还有新 token')
  // AC05：会话不活了
  assert.equal(await svc.isSessionLive(sessionId), false)
  await pool.end()
})

// 守：logout 立刻让 isSessionLive=false，且重复 logout 不报错；红了 = 退出登录形同虚设，偷来的 access 还能再用 15 分钟
test('AC05 · logout 后 isSessionLive 立刻 false（不等 15 分钟自然过期）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 5 })
  const { svc } = make(pool)
  const { sessionId } = await seed(pool)
  assert.equal(await svc.isSessionLive(sessionId), true)
  await svc.logout(sessionId)
  assert.equal(await svc.isSessionLive(sessionId), false)
  // 幂等：再 logout 一次不报错
  await svc.logout(sessionId)
  await pool.end()
})
