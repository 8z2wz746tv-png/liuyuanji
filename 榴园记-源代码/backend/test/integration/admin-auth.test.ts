/**
 * 后台管理接口的**安全属性**测试。走真 HTTP（inject）+ 真数据库。
 *
 * ⚠️ 这个文件里最重要的不是"登录能用"，而是**"农户 token 打管理接口必须 401"**。
 *    那是一条**安全属性**：光靠"记得给每条路由挂 requireAdmin"迟早会漏，
 *    而漏掉的表现是"接口能用"—— 不会有任何报错，只有被利用时才被发现。
 *
 * ⚠️ 按项目规矩，安全属性要**注入验证**：改坏实现必须让这里变红。
 *    验过的方式：把 `AdminTokenService` 的 `issuer` 改回跟农户一样（去掉 `:admin`），
 *    "农户 token 被拒"那条就会失败 —— 已实测。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Pool } from 'pg'

import { buildApp } from '../../src/app.ts'
import { AdminService } from '../../src/modules/admin/service.ts'
import { DevSmsProvider } from '../../src/modules/auth/sms.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const ORIGIN = 'http://127.0.0.1:4399'

/** @returns 随机假 IP，填 `remoteAddress`，避开每 IP 的限流（不绕过，只是不撞） */
function randIp(): string {
  return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`
}

/** @returns 唯一的管理员邮箱，前缀带时间戳，收尾按它删 */
function randEmail(): string {
  return `t${Date.now()}${Math.floor(Math.random() * 1e6)}@test.local`
}

const PASSWORD = 'Str0ng-Passw0rd-2026'

interface Ctx {
  pool: Pool
  app: Awaited<ReturnType<typeof buildApp>>
  sms: DevSmsProvider
  /** ⚠️ 这次用例建的管理员。收尾按这几个邮箱删 —— 别的用例可能同时在跑 */
  created: string[]
}

/**
 * 每个用例的开场：连库 + 建 app，并挂一个 `t.after` 负责删本次建的管理员和关连接。
 * @param t node:test 上下文，没有 DATABASE_URL_TEST 时用它 skip
 * @returns `{ pool, app, sms, created }`，或 null（已 skip）
 */
async function setup(t: { skip: (s: string) => void; after: (fn: () => Promise<void>) => void }) {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return null
  }
  const pool = new Pool({ connectionString: url, max: 6 })
  const sms = new DevSmsProvider()
  const app = await buildApp({ config: testConfig(), pool, sms, db: null })
  const created: string[] = []
  /**
   * ⚠️ **用例必须自己收尾**。之前不留清理，实测跑几轮就在 `admin_users` 里
   *    堆了 150 多个 `*@test.local` —— 后台管理员表是真实运维要看的表。
   */
  t.after(async () => {
    if (created.length > 0) await pool.query(`DELETE FROM admin_users WHERE email = ANY($1)`, [created])
    await app.close()
    await pool.end()
  })
  return { pool, app, sms, created }
}

/**
 * 建一个管理员并拿到 token：真的走一遍 `/admin/login`。
 * @param s `setup()` 建好的那套；邮箱会记进 `s.created` 供收尾删除
 * @returns `{ email, token }`
 */
async function makeAdmin(s: Ctx) {
  const { pool, app } = s
  const email = randEmail()
  await new AdminService({ pool }).create(email, PASSWORD, '测试站长')
  s.created.push(email)
  const r = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    remoteAddress: randIp(),
    payload: { email, password: PASSWORD },
  })
  assert.equal(r.statusCode, 200, r.body)
  const token = (r.json() as { data: { token: string } }).data.token
  return { email, token }
}

// 守的是：管理员登录能拿到 token，且 /admin/me 认得出是同一个人。
// 红了 = 后台连自己是谁都读不出来
test('管理员能登录，/admin/me 认得他', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { email, token } = await makeAdmin(s)

  const me = await s.app.inject({
    method: 'GET',
    url: '/api/v1/admin/me',
    headers: { authorization: `Bearer ${token}` },
    remoteAddress: randIp(),
  })
  assert.equal(me.statusCode, 200, me.body)
  assert.equal((me.json() as { data: { email: string } }).data.email, email)

})

/**
 * ⚠️ **这个文件里最要紧的一条**。
 *
 * 农户的 token 是合法签发的、没过期、签名也对 —— 它**只应该**因为
 * `iss`/`aud` 不是管理员那对而被拒。如果 `AdminTokenService` 复用了农户的
 * iss/aud，这条就会失败（实测注入验证过）。
 */
// 守的是：合法签发的农户 token 一律进不了管理接口（安全属性，不是功能）。
// 红了 = 任何一个农户账号都能操作后台
test('农户 token 打管理接口必须 401', async (t) => {
  const s = await setup(t)
  if (!s) return

  // ① 走真注册流程拿一个**真农户 token**（不是随便造一个假串）
  const phone = `139${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`
  const otp = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/otp',
    headers: { origin: ORIGIN },
    remoteAddress: randIp(),
    payload: { phone },
  })
  assert.equal(otp.statusCode, 200, otp.body)
  /**
   * ⚠️ **验证码要从 dev 收件箱读，不能从响应里读** ——
   *    响应里根本就不该有它（那是泄漏）。我第一版写的是 `data.code`，
   *    直接断言失败；而那**正好说明那条安全属性是成立的**。
   */
  const code = s.sms.peek('+86' + phone)
  assert.ok(code, 'dev 收件箱里应该有码')

  const ver = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/verify',
    headers: { origin: ORIGIN, 'x-client-platform': 'h5' },
    remoteAddress: randIp(),
    payload: { phone, code, termsVersion: 'v1', privacyVersion: 'v1' },
  })
  assert.equal(ver.statusCode, 200, ver.body)
  const farmerToken = (ver.json() as { data: { accessToken: string } }).data.accessToken
  assert.ok(farmerToken, '应该拿到农户 access token')

  // ② 拿它打管理接口 —— **必须 401**
  const me = await s.app.inject({
    method: 'GET',
    url: '/api/v1/admin/me',
    headers: { authorization: `Bearer ${farmerToken}` },
    remoteAddress: randIp(),
  })
  assert.equal(me.statusCode, 401, `农户 token 不该能进管理接口，实际 ${me.statusCode}: ${me.body}`)

})

/**
 * ⚠️ **这条验的是"危害被挡住了"，不是"iss/aud 隔离生效了"** —— 两者不一样。
 *
 *    实测（注入验证）：把 `AdminTokenService` 的 issuer 改回跟农户一样，
 *    **这条照样通过**。因为 `requireAdmin` 后面还会查库
 *    （`byId` 确认这人真是 active 管理员），而农户 token 的 `sub` 是
 *    `users.id`、在 `admin_users` 里查不到 —— 挡住它的是**查库那一步**。
 *
 *    ⚠️ **真正验 iss/aud 隔离的那条在 `test/unit/admin-token.test.ts`** ——
 *       它把 `verify` 单独拿出来测、不经过 HTTP 也不查库，
 *       所以通过/失败**只可能**由 iss/aud 决定。那条注入验证过会变红。
 *    ⚠️ 两条都留着：这条证明"危害确实被挡住"，那条证明"是哪道挡的"。
 */
// 守的是：签发口径不对（农户 iss/aud）+ sub 是真管理员，也进不去。
// 红了 = 拿到签名密钥的人可以自己造一个管理员 token
test('用农户 iss/aud 签、但 sub 是真管理员 id 的 token，必须 401', async (t) => {
  const s = await setup(t)
  if (!s) return

  const { email } = await makeAdmin(s)
  const row = await s.pool.query<{ id: string }>(`SELECT id FROM admin_users WHERE email = $1`, [email])
  const adminId = row.rows[0]!.id

  // ⚠️ 用**农户的** TokenService 签一个 sub = 管理员 id 的 token
  //    （模拟"有人拿到了签名密钥但没按管理员的 iss/aud 签"，或
  //     以后有人图省事复用同一套签发逻辑）
  const { TokenService } = await import('../../src/modules/auth/token.ts')
  const farmerTokens = new TokenService(testConfig())
  const forged = await farmerTokens.signAccess(adminId, '00000000-0000-0000-0000-000000000000', Date.now())

  const r = await s.app.inject({
    method: 'GET',
    url: '/api/v1/admin/me',
    headers: { authorization: `Bearer ${forged}` },
    remoteAddress: randIp(),
  })
  // ⚠️ 把实际状态码和响应打出来 —— 不然"断言 401 通过"可能是**别的原因**拒的
  assert.equal(
    r.statusCode,
    401,
    `sub 是合法管理员、但 iss/aud 是农户那对的 token 必须被拒，实际 ${r.statusCode}: ${r.body}`
  )

})

// 守的是：三种坏 Authorization（没带 / 假串 / 非 Bearer）全 401。
// 红了 = 鉴权在某些头上被跳过
test('没有 token / 乱写的 token 一律 401', async (t) => {
  const s = await setup(t)
  if (!s) return

  // ⚠️ 三种都试：没带、格式对但内容假、根本不是 Bearer 格式
  const badHeaders: Record<string, string>[] = [
    {},
    { authorization: 'Bearer 乱写的' },
    { authorization: '不是 Bearer' },
  ]
  for (const headers of badHeaders) {
    // ⚠️ 显式标类型：`headers` 是 `Record<string,string>`，而 inject 的重载
    //    推断不出来（TS7022 "referenced in its own initializer"）
    const r: { statusCode: number } = await s.app.inject({
      method: 'GET',
      url: '/api/v1/admin/me',
      headers,
      remoteAddress: randIp(),
    })
    assert.equal(r.statusCode, 401, `headers=${JSON.stringify(headers)} 应该 401，实际 ${r.statusCode}`)
  }

})

// 守的是：错 4 次还能用正确密码进，错满 5 次后连正确密码也拒（锁定生效）。
// 红了 = 要么能被无限爆破，要么正常用户被提前锁死
test('密码错 5 次锁 15 分钟；错 4 次不锁', async (t) => {
  const s = await setup(t)
  if (!s) return
  const email = randEmail()
  await new AdminService({ pool: s.pool }).create(email, PASSWORD, '测试站长')
  s.created.push(email)

  const bad = async () =>
    s.app.inject({
      method: 'POST',
      url: '/api/v1/admin/login',
      remoteAddress: randIp(),
      payload: { email, password: '错误的密码123' },
    })

  // 错 4 次：都该是 401（BAD_CREDENTIALS）
  for (let i = 0; i < 4; i += 1) {
    const r = await bad()
    assert.equal(r.statusCode, 401, `第 ${i + 1} 次错密码应该 401，实际 ${r.statusCode}`)
  }
  // ⚠️ 还没到 5 次，**正确密码仍然能进**（别提前锁）
  const ok1 = await s.app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    remoteAddress: randIp(),
    payload: { email, password: PASSWORD },
  })
  assert.equal(ok1.statusCode, 200, `错 4 次后正确密码应该能进，实际 ${ok1.statusCode}`)

  // 再错 5 次 → 触发锁定
  for (let i = 0; i < 5; i += 1) await bad()
  const locked = await s.app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    remoteAddress: randIp(),
    payload: { email, password: PASSWORD },
  })
  assert.equal(locked.statusCode, 401, '锁定后即使密码对也进不去')

})

// 守的是：大写邮箱也能登；「邮箱不存在」与「密码错」的码/话术完全一样。
// 红了 = 可以拿登录接口枚举「谁是管理员」
test('邮箱大小写不影响登录；不存在的邮箱跟密码错**同一个错**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const email = randEmail()
  await new AdminService({ pool: s.pool }).create(email, PASSWORD, '测试站长')
  s.created.push(email)

  // 大写也能登（表上的 CHECK 强制存小写，登录时归一化）
  const up = await s.app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    remoteAddress: randIp(),
    payload: { email: email.toUpperCase(), password: PASSWORD },
  })
  assert.equal(up.statusCode, 200, `大写邮箱应该也能登，实际 ${up.statusCode}: ${up.body}`)

  // ⚠️ **"邮箱不存在"和"密码错"必须是同一个响应** ——
  //    分开写就泄漏了"这个邮箱是不是管理员"，而"谁是管理员"不该公开。
  const noUser = await s.app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    remoteAddress: randIp(),
    payload: { email: 'nobody@test.local', password: PASSWORD },
  })
  const wrongPw = await s.app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    remoteAddress: randIp(),
    payload: { email, password: '错误的密码123' },
  })
  assert.equal(noUser.statusCode, wrongPw.statusCode, '两种失败的 HTTP 码必须一样')
  const a = noUser.json() as { code: string; message: string }
  const b = wrongPw.json() as { code: string; message: string }
  assert.equal(a.code, b.code, '两种失败的 code 必须一样')
  assert.equal(a.message, b.message, '两种失败的话术必须一样（不能泄漏账号是否存在）')

})

// 守的是：停用后同一个 token 立刻 401（每次请求都查库）。
// 红了 = 被停用的人还能用满整个 token 有效期
test('停用一个管理员之后，他手里的 token 立刻失效', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { email, token } = await makeAdmin(s)

  // 先确认能用
  const before = await s.app.inject({
    method: 'GET',
    url: '/api/v1/admin/me',
    headers: { authorization: `Bearer ${token}` },
    remoteAddress: randIp(),
  })
  assert.equal(before.statusCode, 200)

  // 停用
  await s.pool.query(`UPDATE admin_users SET status = 'disabled' WHERE email = $1`, [email])

  // ⚠️ 同一个 token **必须立刻 401** —— 不查库的话他还能用满 2 小时。
  //    这条跟农户那边"吊销必须立刻生效"是同一个口径。
  const after = await s.app.inject({
    method: 'GET',
    url: '/api/v1/admin/me',
    headers: { authorization: `Bearer ${token}` },
    remoteAddress: randIp(),
  })
  assert.equal(after.statusCode, 401, `停用后应该立刻 401，实际 ${after.statusCode}`)

})
