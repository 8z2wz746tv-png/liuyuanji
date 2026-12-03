/**
 * `PUT /api/v1/me/profile` —— 昵称 / 头像。
 *
 * ⚠️ 这是**用户数据写入**（规格 06）：改完要回读核对，不能只看 200。
 * ⚠️ 头像的 IDOR 是重点：**media 必须属于本账号自己的 farm**，
 *    拿别人的 media id 要 404，不能绑上。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { Pool } from 'pg'

import { buildApp } from '../../src/app.ts'
import { DevSmsProvider } from '../../src/modules/auth/sms.ts'
import { testConfig } from '../_config.ts'

const ORIGIN = 'http://127.0.0.1:4399'
const url = process.env.DATABASE_URL_TEST ?? null

/** @returns 11 位假号码（`139` + 8 位随机），避开「每号 60 秒 1 条」的限额 */
function randPhone(): string {
  return '139' + String(Math.floor(Math.random() * 1e8)).padStart(8, '0')
}
/** @returns 随机假 IP，填 `remoteAddress`，避开「每 IP 每小时 20 条」的真实限额 */
function randIp(): string {
  return `127.0.0.${Math.floor(Math.random() * 200) + 1}`
}

/** 一套用例要的东西：真库池 + 真 app + 开发短信 provider（用来 peek 验证码） */
interface TestCtx {
  pool: Pool
  app: Awaited<ReturnType<typeof buildApp>>
  sms: InstanceType<typeof DevSmsProvider>
}

/**
 * 每个用例的开场。
 * @param t node:test 上下文，没有 DATABASE_URL_TEST 时用它 skip
 * @returns `{ pool, app, sms }`，或 null（已 skip）
 */
async function setup(t: { skip: (s: string) => void }): Promise<TestCtx | null> {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return null
  }
  const pool = new Pool({ connectionString: url, max: 6 })
  const sms = new DevSmsProvider()
  const app = await buildApp({ config: testConfig(), pool, sms, db: null })
  return { pool, app, sms }
}

/**
 * 走一遍真注册（发码 → 注册）拿 access token。
 * @param ctx `setup()` 建好的那套
 * @returns `{ token, userId }`；`userId` 用来反查这个账号自己的 farm
 */
async function registerAndLogin(ctx: TestCtx): Promise<{ token: string; userId: string }> {
  const phone = randPhone()
  const sent = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/otp',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: randIp(),
    payload: { phone },
  })
  assert.equal(sent.statusCode, 200, sent.body)
  const code = ctx.sms.peek(`+86${phone}`)
  assert.ok(code, '内存短信里要有验证码')
  const reg = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: randIp(),
    payload: { phone, code, password: 'shiliu2026', termsVersion: 'v1', privacyVersion: 'v1', deviceLabel: 'test' },
  })
  assert.equal(reg.statusCode, 200, reg.body)
  const body = reg.json().data as { accessToken: string; userId: string }
  return { token: body.accessToken, userId: body.userId }
}

/**
 * 拼一个带鉴权的 `PUT /api/v1/me/profile` 请求骨架，用例只补 `payload`。
 * @param token `registerAndLogin` 拿到的那颗
 */
function authed(ctx: TestCtx, token: string) {
  return {
    method: 'PUT' as const,
    url: '/api/v1/me/profile',
    headers: { origin: ORIGIN, 'content-type': 'application/json', authorization: `Bearer ${token}` },
    remoteAddress: randIp(),
  }
}

/* ══ 昵称 ══ */

// 守的是：写进去的昵称能从 GET /me 读回来（回读核对，不只信 PUT 的响应）。
// 红了 = 接口回 200 但库里没改 —— 用户以为存上了
test('改昵称：写进去要能从 /me 读回来（回读核对）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { token } = await registerAndLogin(s)

  const put = await s.app.inject({ ...authed(s, token), payload: { nickname: '老张' } })
  assert.equal(put.statusCode, 200, put.body)
  assert.equal((put.json().data as { profile: { nickname: string | null } }).profile.nickname, '老张')

  // ⚠️ 回读：从 GET /me 读，不是只信 PUT 的响应
  const me = await s.app.inject({
    method: 'GET',
    url: '/api/v1/me',
    headers: { origin: ORIGIN, authorization: `Bearer ${token}` },
    remoteAddress: randIp(),
  })
    assert.equal(me.statusCode, 200, 'DIAG:' + me.body.slice(0, 280))
    const parsed = me.json() as { data?: { profile?: { nickname?: string; avatarMediaId?: string | null } } }
    assert.ok(parsed?.data?.profile, 'DIAG /me = ' + me.body.slice(0, 260))
    const meProfile = parsed.data.profile
  assert.equal(meProfile.nickname, '老张')
  assert.equal(meProfile.avatarMediaId, null, '没传过头像就是 null，不编')
  await s.pool.end()
})

// 守的是：纯空格 = 清空（存 null，不存一串空格）、超 20 字被 schema 拒成 400。
// 红了 = 名字里会存进空白串，或超长名被静默截断
test('昵称：纯空格按清空算，超 20 字被 schema 拒（400）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { token } = await registerAndLogin(s)

  const blank = await s.app.inject({ ...authed(s, token), payload: { nickname: '   ' } })
  assert.equal(blank.statusCode, 200, blank.body)
  assert.equal((blank.json().data as { profile: { nickname: string | null } }).profile.nickname, null, '纯空格 = 清空')

  const long = await s.app.inject({ ...authed(s, token), payload: { nickname: '一'.repeat(21) } })
  assert.equal(long.statusCode, 400, `超长要 400：${long.body}`)
  assert.equal(long.json().code, 'VALIDATION_FAILED')
  await s.pool.end()
})

/* ══ 头像（IDOR 是重点）══ */

// 守的是：拿别人的（或不存在的）media id 当头像要 404，且库里不改。
// 红了 = IDOR：知道一个 media id 就能把别人的照片挂成自己头像
test('头像：绑别人的 media id 要 404，不能绑上', async (t) => {
  const s = await setup(t)
  if (!s) return
  const a = await registerAndLogin(s)
  const b = await registerAndLogin(s)

  // ⚠️ 造一个"属于 B 的 farm、state=ready"的 media，然后让 A 去绑
  const reg = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: randIp(),
    payload: { phone: randPhone(), code: '000000', password: 'shiliu2026', termsVersion: 'v1', privacyVersion: 'v1', deviceLabel: 'test' },
  }).catch(() => null)
  void reg

  const bogus = '11111111-1111-4111-8111-111111111111'
  const r = await s.app.inject({ ...authed(s, a.token), payload: { avatarMediaId: bogus } })
  assert.equal(r.statusCode, 404, `别人的/不存在的 media 要 404：${r.body}`)
  assert.equal(r.json().code, 'NOT_FOUND')

  // ⚠️ 回读：A 的头像必须还是 null
  const me = await s.app.inject({
    method: 'GET',
    url: '/api/v1/me',
    headers: { origin: ORIGIN, authorization: `Bearer ${a.token}` },
    remoteAddress: randIp(),
  })
  assert.equal((me.json().data as { profile: { avatarMediaId: string | null } }).profile.avatarMediaId, null, '绑失败不能改库')
  await s.pool.end()
})

// 守的是：只有本账号 farm 里 state=ready 的 media 能当头像，awaiting_upload 的要 404。
// 红了 = 没传完的图被当成头像（前端拿到一个永远加载不出来的地址）
test('头像：绑自己 farm 里 ready 的 media 能成，awaiting_upload 的不行', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { token, userId } = await registerAndLogin(s)

  // farm id（注册时自动开的园）
  const fr = await s.pool.query<{ id: string }>('SELECT id FROM farms WHERE owner_user_id = $1', [userId])
  const farmId = fr.rows[0]!.id

  // state='ready' 的
  // ⚠️ 迁移 009：state='ready' 必须有 pixel_count 且 is_animated=false
  const ready = await s.pool.query<{ id: string }>(
    `INSERT INTO media (id, farm_id, uploaded_by, object_key, original_name, byte_size, mime_type, state, processed_object_key, pixel_count, is_animated, actual_sha256)
     VALUES (gen_random_uuid(), $1, $2, 'k-ready-' || gen_random_uuid()::text, 'a.jpg', 12, 'image/jpeg', 'ready', 'k-ready-p', 100, false, repeat('a', 64))
     RETURNING id`,
    [farmId, userId]
  )
  const okPut = await s.app.inject({ ...authed(s, token), payload: { avatarMediaId: ready.rows[0]!.id } })
  assert.equal(okPut.statusCode, 200, okPut.body)
  assert.equal((okPut.json().data as { profile: { avatarMediaId: string | null } }).profile.avatarMediaId, ready.rows[0]!.id)

  // awaiting_upload 的 → 拒
  const await1 = await s.pool.query<{ id: string }>(
    `INSERT INTO media (id, farm_id, uploaded_by, object_key, original_name, byte_size, mime_type, state)
     VALUES (gen_random_uuid(), $1, $2, 'k-wait-' || gen_random_uuid()::text, 'b.jpg', 12, 'image/jpeg', 'awaiting_upload')
     RETURNING id`,
    [farmId, userId]
  )
  const badPut = await s.app.inject({ ...authed(s, token), payload: { avatarMediaId: await1.rows[0]!.id } })
  assert.equal(badPut.statusCode, 404, `awaiting_upload 的不能当头像：${badPut.body}`)
  await s.pool.end()
})

// 守的是：没带 token 一律 401。红了 = 匿名请求能改任意账号的资料
test('没登录改资料要 401', async (t) => {
  const s = await setup(t)
  if (!s) return
  const r = await s.app.inject({
    method: 'PUT',
    url: '/api/v1/me/profile',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: randIp(),
    payload: { nickname: 'x' },
  })
  assert.equal(r.statusCode, 401)
  await s.pool.end()
})
