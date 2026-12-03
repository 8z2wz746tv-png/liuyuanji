/**
 * 密码注册 + 密码登录的集成测试。
 *
 * ⚠️ **这里测的是安全属性**，不是"接口能返回 200"：
 *    库里存的必须是哈希、错密码必须拒、爆破必须被锁、账号不能被枚举。
 *    少任何一条，密码登录就是个洞。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { randomUUID } from 'node:crypto'

import { Pool } from 'pg'

import { buildApp } from '../../src/app.ts'
import { DevSmsProvider } from '../../src/modules/auth/sms.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const ORIGIN = 'http://127.0.0.1:4399'

/**
 * 库里 `phone_ciphertext` 存的是**规范化后的号码**。
 *
 * ⚠️ 实测踩到：`normalizePhone` 会补成 E.164（`+86` 前缀），
 *    所以 `13912345678` 在库里是 `PLAINTEXT_PENDING_KMS:+8613912345678`。
 *    查的时候不加前缀就**一行都查不到**，而现象是
 *    "用户要建出来" 这条断言失败 —— 看起来像注册没建号，其实是查询写错了。
 */
// 库里 phone_ciphertext 的固定形状（号码已补 +86），查库时用它拼 WHERE，不带前缀一行都查不到
function cipherOf(phone: string): string {
  return `PLAINTEXT_PENDING_KMS:+86${phone}`
}

function randPhone(): string {
  return `139${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`
}
/** ⚠️ 每个请求换一个 IP —— 不然跑满每 IP 20 条/小时的限额，后面全红 */
function randIp(): string {
  return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`
}

/**
 * ⚠️ **返回类型必须显式写出来**。
 *
 *    只靠推断的话，TS 会在 `const cnt = await s.pool.query(...)` 那里报
 *    `TS7022: 'cnt' implicitly has type 'any' because it does not have a type
 *    annotation and is referenced directly or indirectly in its own initializer`
 *    —— **报错行指向 `cnt`，真因是 `setup` 的推断链条太长**（它里面 await 了
 *    `buildApp`，而 `buildApp` 又反过来要推断整个 app 的类型）。
 *    显式标注就断开了这个环。
 */
// setup 的返回形状（显式标注是为了断开 buildApp 的类型推断环，见上面说明）
interface TestCtx {
  pool: Pool
  app: Awaited<ReturnType<typeof buildApp>>
  /** ⚠️ 内存短信通道 —— 测试靠 `peek()` 读验证码，不发真短信 */
  sms: InstanceType<typeof DevSmsProvider>
}

// 夹具：真 buildApp + 真库 + 注入 DevSmsProvider（靠 peek 读码）；没有 DATABASE_URL_TEST 整组跳过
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

// 注册请求体模板；code 的占位值只为过 schema，真注册由 register() 换成短信通道里的真码
function regBody(phone: string, password: string, code = '000000') {
  return {
    phone,
    // ⚠️ 这个默认值只是为了 `Type.Object` 的必填检查 —— 真注册一律走 `register()`，
    //    它会用短信通道里那个真码覆盖掉
    code,
    password,
    termsVersion: 'v1',
    privacyVersion: 'v1',
    deviceLabel: 'test',
  }
}

/**
 * 注册。⚠️ **注册现在要验证码**——
 * 它证明"这个手机号是他的"。所以这里先发一条码，再从内存短信通道读出来。
 */
// 夹具：走真链路注册（发码 → 从内存通道读码 → 带码注册），返回注册响应
async function register(
  ctx: { app: Awaited<ReturnType<typeof buildApp>>; sms: InstanceType<typeof DevSmsProvider> },
  phone: string,
  password: string
) {
  const sent = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/otp',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: randIp(),
    payload: { phone },
  })
  assert.equal(sent.statusCode, 200, `发码要成功：${sent.body}`)
  const code = ctx.sms.peek(`+86${phone}`)
  assert.ok(code, '内存短信通道里要有验证码')
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: randIp(),
    payload: { ...regBody(phone, password), code },
  })
}

// 夹具：密码登录请求（每个请求换一个来源 IP，避开每 IP 的发送限额）
async function login(
  app: Awaited<ReturnType<typeof buildApp>>,
  phone: string,
  password: string
) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: randIp(),
    payload: { phone, password, deviceLabel: 'test' },
  })
}

// 守：注册即登录（给 accessToken/userId/farmId）；红了 = 注册完还得再登一次，或新用户进去报「还没有果园」
test('注册：建号 + 直接登录 + 开园', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  const res = await register(s, phone, 'shiliu2026')
  assert.equal(res.statusCode, 200, res.body)
  const d = res.json().data
  assert.ok(d.accessToken, '要直接给 accessToken（注册即登录）')
  assert.ok(d.userId)
  assert.ok(d.farmId, '登录要顺手开园，不然用户进去是死胡同')
  await s.pool.end()
})

// 守：库里是 scrypt-v1 串（6 段、参数 32768/8/1）且不含明文；红了 = 明文或弱哈希落库，拖库即等于密码泄漏
test('⚠️ 库里存的是哈希，**不是明文密码**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  const password = 'shiliu2026'
  await register(s, phone, password)

  const r = await s.pool.query<{ password_hash: string; password_algo: string }>(
    'SELECT password_hash, password_algo FROM users WHERE phone_ciphertext = $1',
    [cipherOf(phone)]
  )
  const row = r.rows[0]
  assert.ok(row, '用户要建出来')
  assert.equal(row.password_algo, 'scrypt-v1')
  // ⚠️ **最关键的一条断言**：明文绝对不能出现在库里
  assert.equal(row.password_hash.includes(password), false, '库里不能有明文密码')
  assert.match(row.password_hash, /^scrypt\$32768\$8\$1\$/, '格式要带算法和参数')
  // 长度：4 段元信息 + 盐 + 哈希
  assert.equal(row.password_hash.split('$').length, 6)
  await s.pool.end()
})

// 守：正确密码 200 且带 accessToken，错误密码 401 + BAD_CREDENTIALS；红了 = 密码校验没生效或全拒
test('密码登录：对的密码进得来，错的进不来', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  await register(s, phone, 'shiliu2026')

  const ok = await login(s.app, phone, 'shiliu2026')
  assert.equal(ok.statusCode, 200, ok.body)
  assert.ok(ok.json().data.accessToken)

  const bad = await login(s.app, phone, 'shiliu2025')
  assert.equal(bad.statusCode, 401)
  assert.equal(bad.json().code, 'BAD_CREDENTIALS')
  await s.pool.end()
})

// 守：未注册号码与错密码的 code/message/statusCode 逐字一致；红了 = 攻击者能拿登录接口枚举出哪些手机号注册过
test('⚠️ 账号枚举防护：**号码不存在和密码错返回同一个错误**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const exists = randPhone()
  await register(s, exists, 'shiliu2026')

  const wrongPwd = await login(s.app, exists, 'shiliu2025')
  const noSuchUser = await login(s.app, randPhone(), 'shiliu2025')

  // ⚠️ 响应体必须**逐字一样**。差一个字，攻击者就能靠它枚举出哪些号注册过。
  assert.equal(
    wrongPwd.json().message,
    noSuchUser.json().message,
    '两种情况的 message 必须一样'
  )
  assert.equal(wrongPwd.json().code, noSuchUser.json().code)
  assert.equal(wrongPwd.statusCode, noSuchUser.statusCode)
  await s.pool.end()
})

// 守：第 5 次失败起 429 ACCOUNT_LOCKED 且带 retry-after/retryAfterSeconds，锁定期内正确密码也拒；红了 = 可无限撞库
test('⚠️ 爆破防护：连续 5 次失败 → 锁 15 分钟，**且正确密码也进不来**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  await register(s, phone, 'shiliu2026')

  // 前 4 次是普通的"凭据不对"
  for (let i = 0; i < 4; i++) {
    const r = await login(s.app, phone, `wrongpass${i}`)
    assert.equal(r.json().code, 'BAD_CREDENTIALS', `第 ${i + 1} 次失败该是 BAD_CREDENTIALS`)
  }

  // 第 5 次触发锁定
  const fifth = await login(s.app, phone, 'wrongpass5')
  assert.equal(fifth.statusCode, 429, fifth.body)
  assert.equal(fifth.json().code, 'ACCOUNT_LOCKED')
  // ⚠️ 必须带 Retry-After（规格 03 §1）—— 不带的话客户端只能瞎猜
  assert.ok(fifth.headers['retry-after'], '429 必须带 Retry-After')
  assert.ok(fifth.json().details.retryAfterSeconds > 0)

  // ⚠️ **锁定期内正确密码也要被拒** —— 否则锁定就没意义了
  const correct = await login(s.app, phone, 'shiliu2026')
  assert.equal(correct.statusCode, 429, '锁定期内即使密码对也不能放进来')
  assert.equal(correct.json().code, 'ACCOUNT_LOCKED')
  await s.pool.end()
})

// 守：2 次失败后 failed_logins=2，成功登录后清零；红了 = 偶尔记错几次就攒到锁定，用户被打成永久锁
test('登录成功会**清零**失败计数（不然打错几次就接近永久锁定）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  await register(s, phone, 'shiliu2026')

  await login(s.app, phone, 'wrongpass1')
  await login(s.app, phone, 'wrongpass2')
  const before = await s.pool.query<{ failed_logins: number }>(
    'SELECT failed_logins FROM users WHERE phone_ciphertext = $1',
    [cipherOf(phone)]
  )
  assert.equal(before.rows[0]!.failed_logins, 2, '两次失败要记上')

  const ok = await login(s.app, phone, 'shiliu2026')
  assert.equal(ok.statusCode, 200)

  const after = await s.pool.query<{ failed_logins: number; locked_until: Date | null }>(
    'SELECT failed_logins, locked_until FROM users WHERE phone_ciphertext = $1',
    [cipherOf(phone)]
  )
  assert.equal(after.rows[0]!.failed_logins, 0, '成功登录要清零')
  await s.pool.end()
})

// 守：已占用号码用假码注册也回 409 PHONE_TAKEN（不是 OTP_INVALID）；红了 = 先消费码再查占用，用户的码被白吃还要再等 60 秒
test('重复注册同一个号 → 409 PHONE_TAKEN，**且不消费验证码**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  await register(s, phone, 'shiliu2026')

  /**
   * ⚠️ 第二次**故意不发新验证码、传一个假码**（`000000`）。
   *
   *    这条同时测了 `register` 里的顺序决定：**先查号码占用，再消费验证码**。
   *    反过来的话，号码已存在时用户的码会被白白吃掉，
   *    他得重新等 60 秒才能再发一条 —— 而结果一样是"已被注册"。
   *
   *    ⚠️ 所以这里**必须**返回 PHONE_TAKEN 而不是 OTP_INVALID：
   *       顺序错了这条会红。
   */
  const again = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: randIp(),
    payload: regBody(phone, 'shiliu2026', '000000'),
  })
  assert.equal(again.statusCode, 409, again.body)
  assert.equal(
    again.json().code,
    'PHONE_TAKEN',
    '号码已存在时要先说"已被注册"，**不能**说"验证码不对" —— 顺序反了就是这样'
  )
  await s.pool.end()
})

// 守：假码注册回 401 OTP_INVALID 且 users 里没有这一行；红了 = 任何人能拿别人的手机号注册，号主永远拿不回自己的号
test('⚠️ 注册**必须带验证码**：假码 → 400，**且不建号**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  // 发一条真码（但不告诉接口），然后用一个假码去注册
  await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/otp',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: randIp(),
    payload: { phone },
  })
  const r = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: randIp(),
    payload: regBody(phone, 'shiliu2026', '999999'),
  })
  assert.equal(r.statusCode, 401, r.body)
  assert.equal(r.json().code, 'OTP_INVALID')

  // ⚠️ **没建号** —— 不然"验证码"就只是个摆设
  const cnt = await s.pool.query<{ one: number }>(
    'SELECT 1 AS one FROM users WHERE phone_ciphertext = $1',
    [cipherOf(phone)]
  )
  assert.equal(cnt.rows.length, 0, '验证码不对就不该建号')
  await s.pool.end()
})

// 守：4 个弱密码都被 400 WEAK_PASSWORD 拒且不建号；红了 = 12345678 这种能设上，拖库后几秒跑完
test('弱密码 → 400 WEAK_PASSWORD，**且不建号**', async (t) => {
  const s = await setup(t)
  if (!s) return
  for (const weak of ['12345678', 'abcdefgh', 'password1', 'aaaaaaaa']) {
    const phone = randPhone()
    const r = await register(s, phone, weak)
    assert.equal(r.statusCode, 400, `${weak} 该被拒: ${r.body}`)
    assert.equal(r.json().code, 'WEAK_PASSWORD')
    const cnt: { rows: unknown[] } = await s.pool.query(
      'SELECT 1 AS one FROM users WHERE phone_ciphertext = $1',
      [cipherOf(phone)]
    )
    assert.equal(cnt.rows.length, 0, `弱密码被拒后不该建号（${weak}）`)
  }
  await s.pool.end()
})

// 守：6 位密码在 schema 层就被判 VALIDATION_FAILED（还没进服务层）；红了 = 长度下限只在服务层，两处口径漂了
test('schema 挡住了太短的密码（8 位下限在接口层也生效）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const r = await register(s, randPhone(), 'a1b2c3')
  assert.equal(r.statusCode, 400)
  assert.equal(r.json().code, 'VALIDATION_FAILED', 'schema 层先拦下')
  await s.pool.end()
})

/* ══ 改密码 / 重置密码 ══ */

// 夹具：带 Bearer token 调 PUT /me/password；currentPassword 传 null 表示"走已验证码那条路"
async function changePwd(
  app: Awaited<ReturnType<typeof buildApp>>,
  token: string,
  newPassword: string,
  currentPassword: string | null
) {
  return app.inject({
    method: 'PUT',
    url: '/api/v1/me/password',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    remoteAddress: randIp(),
    payload: { newPassword, ...(currentPassword === null ? {} : { currentPassword }) },
  })
}

// 守：旧密码错 → 401「旧密码不对」，改成功后新密码能登、旧密码 401；红了 = 改密码没真正换哈希或旧密码仍可用
test('改密码：验过旧密码才能改，改完新密码能登、旧密码不能', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  const reg = await register(s, phone, 'shiliu2026')
  const token = reg.json().data.accessToken

  // ⚠️ 旧密码填错 → 拒
  const bad = await changePwd(s.app, token, 'xinshiliu2026', 'wrongold1')
  assert.equal(bad.statusCode, 401, bad.body)
  assert.equal(bad.json().message, '旧密码不对')

  const ok = await changePwd(s.app, token, 'xinshiliu2026', 'shiliu2026')
  assert.equal(ok.statusCode, 200, ok.body)

  assert.equal((await login(s.app, phone, 'xinshiliu2026')).statusCode, 200, '新密码要能登')
  assert.equal((await login(s.app, phone, 'shiliu2026')).statusCode, 401, '旧密码必须失效')
  await s.pool.end()
})

// 守：revokedOtherSessions≥1，被踢设备的 cookie 换不到 token，当前设备仍能刷；红了 = 偷到密码的人改完密码，受害者踢不掉他
test('⚠️ 改密码会**踢掉其他设备**，但保留当前这台', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  await register(s, phone, 'shiliu2026')

  // 模拟"另一台设备登录" —— 再登一次拿第二个 session
  const other = await login(s.app, phone, 'shiliu2026')
  assert.equal(other.statusCode, 200)
  const otherRefresh = other.cookies.find((c) => c.name === 'refresh_token')
  assert.ok(otherRefresh, '第二台设备要有 refresh cookie')

  // 当前设备（第一个 session）改密码
  const first = await login(s.app, phone, 'shiliu2026')
  const token = first.json().data.accessToken
  const changed = await changePwd(s.app, token, 'xinshiliu2026', 'shiliu2026')
  assert.equal(changed.statusCode, 200, changed.body)
  // ⚠️ 至少踢掉一台（第二台设备那个 session）
  assert.ok(
    changed.json().data.revokedOtherSessions >= 1,
    `要踢掉其他设备，实际踢了 ${changed.json().data.revokedOtherSessions} 个`
  )

  /**
   * ⚠️ **必须带 `x-client-platform: h5`** —— `clientPlatform()` 的默认值是 `'app'`，
   *    不带这个头的话它会去 **body** 里找 `refreshToken`，
   *    于是拿 cookie 的这条路根本走不到，报「没有可用的刷新凭证」。
   *    我第一版没带，测试红了而**看起来像"当前设备被踢了"** ——
   *    实际是请求压根没走 cookie 那条路。
   */
  // ⚠️ `key` 必须是**真 UUID** —— 后端会校验格式（非 UUID 返回 400 而不是 500）
  const refreshWith = (token: string, key: string) =>
    s.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/json',
        'x-client-platform': 'h5',
        'idempotency-key': key,
      },
      cookies: { refresh_token: token },
      remoteAddress: randIp(),
      payload: {},
    })

  // ⚠️ 被踢的那台设备**换不了 token 了**
  const stolen = await refreshWith(otherRefresh.value, randomUUID())
  assert.notEqual(stolen.statusCode, 200, `被踢的设备不该还能换 token：${stolen.body}`)

  // ⚠️ 当前这台**还能换**（不然用户改完密码自己也被登出）
  const mine = first.cookies.find((c) => c.name === 'refresh_token')
  assert.ok(mine)
  const stillOk = await refreshWith(mine.value, randomUUID())
  assert.equal(stillOk.statusCode, 200, `当前设备不该被踢：${stillOk.body}`)
  await s.pool.end()
})

// 守：已登录时 currentPassword 传 null 也能设新密码并立即可登；红了 = 验证码登录进来的老账号（没有旧密码）永远设不上密码
test('⚠️ 重置密码：`currentPassword` 传 null 就能设（验证码登录后的那条路）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  const reg = await register(s, phone, 'shiliu2026')
  const token = reg.json().data.accessToken

  const r = await changePwd(s.app, token, 'wangjile2026', null)
  assert.equal(r.statusCode, 200, `忘了旧密码也该能重设：${r.body}`)
  assert.equal((await login(s.app, phone, 'wangjile2026')).statusCode, 200)
  await s.pool.end()
})

// 守：新旧相同 → PASSWORD_UNCHANGED，弱密码 → WEAK_PASSWORD；红了 = 用户以为改了其实没改，或弱密码从改密这条路径进库
test('新密码不能跟旧密码一样 / 不能太弱', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  const reg = await register(s, phone, 'shiliu2026')
  const token = reg.json().data.accessToken

  const same = await changePwd(s.app, token, 'shiliu2026', 'shiliu2026')
  assert.equal(same.json().code, 'PASSWORD_UNCHANGED', same.body)

  const weak = await changePwd(s.app, token, '12345678', 'shiliu2026')
  assert.equal(weak.json().code, 'WEAK_PASSWORD', weak.body)
  await s.pool.end()
})

// 守：不带 Authorization 改密码一律 401；红了 = 任何人都能重设别人密码，「不验旧密码」变成提权入口
test('⚠️ 没登录态改不了密码（"不用旧密码"的正当性建立在已登录上）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const r = await s.app.inject({
    method: 'PUT',
    url: '/api/v1/me/password',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: randIp(),
    payload: { newPassword: 'hacked2026' },
  })
  assert.equal(r.statusCode, 401, r.body)
  await s.pool.end()
})

// 守：密码注册的账号 /me.hasPassword=true；红了 = 界面一律要求填旧密码，验证码登录的老账号卡死在这一步
test('/me 返回 hasPassword，前端靠它决定"改密码"还是"设密码"', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  const reg = await register(s, phone, 'shiliu2026')
  const token = reg.json().data.accessToken

  const me = await s.app.inject({
    method: 'GET',
    url: '/api/v1/me',
    headers: { origin: ORIGIN, authorization: `Bearer ${token}` },
    remoteAddress: randIp(),
  })
  assert.equal(me.statusCode, 200, me.body)
  assert.equal(me.json().data.hasPassword, true, '密码注册的账号 hasPassword 该是 true')
  await s.pool.end()
})

// 守：'zzzzzzzzzzzz' 当幂等键回 400 VALIDATION_FAILED 且 message 提到 UUID；红了 = 那串进 SQL 炸成 22P02→500，客户端查不出原因
test('⚠️ 非 UUID 的 Idempotency-Key → **400 而不是 500**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const phone = randPhone()
  const reg = await register(s, phone, 'shiliu2026')
  const c = reg.cookies.find((x) => x.name === 'refresh_token')
  assert.ok(c)

  const r = await s.app.inject({
    method: 'POST',
    url: '/api/v1/auth/refresh',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
      'x-client-platform': 'h5',
      'idempotency-key': 'zzzzzzzzzzzz',
    },
    cookies: { refresh_token: c.value },
    remoteAddress: randIp(),
    payload: {},
  })
  // ⚠️ 这条是**回归测试**：修之前 request_key 直接进 SQL，
  //    非 UUID 炸成 `22P02` → 500 INTERNAL，客户端看不出是 key 的问题
  assert.equal(r.statusCode, 400, `该是 400，实际 ${r.statusCode}：${r.body}`)
  assert.equal(r.json().code, 'VALIDATION_FAILED')
  assert.match(r.json().message, /UUID/)
  await s.pool.end()
})
