/**
 * 内容管理接口的端到端测试。**重点不是"能存" ，是"错内容存不进去"**。
 *
 * ⚠️ 按项目规矩，守门要**注入验证**：绕过前端直接发违规内容必须被拒。
 *    这里测的就是"绕过前端"那条路（`inject` 就是 HTTP，等价于 curl）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Pool } from 'pg'

import { buildApp } from '../../src/app.ts'
import { AdminService } from '../../src/modules/admin/service.ts'
import { DevSmsProvider } from '../../src/modules/auth/sms.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

/** @returns 随机假 IP，填 `remoteAddress`，避开每 IP 的限流（不绕过，只是不撞） */
function randIp(): string {
  return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`
}
/** @returns 唯一的管理员邮箱，前缀带时间戳；收尾按它删 */
function randEmail(): string {
  return `c${Date.now()}${Math.floor(Math.random() * 1e6)}@test.local`
}

const PASSWORD = 'Str0ng-Passw0rd-2026'

/**
 * 每个用例的开场：连库 + 建 app + 建一个管理员并换 token，另挂 `t.after` 清理本次造的内容和管理员。
 * @param t node:test 上下文，没有 DATABASE_URL_TEST 时用它 skip
 * @returns `{ pool, app, token, email, sms, admin }`，或 null（已 skip）
 */
async function setup(t: { skip: (s: string) => void; after: (fn: () => Promise<void>) => void }) {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return null
  }
  const pool = new Pool({ connectionString: url, max: 6 })
  const sms = new DevSmsProvider()
  const app = await buildApp({ config: testConfig(), pool, sms, db: null })
  const email = randEmail()
  const admin = await new AdminService({ pool }).create(email, PASSWORD, '测试站长')
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    remoteAddress: randIp(),
    payload: { email, password: PASSWORD },
  })
  assert.equal(login.statusCode, 200, login.body)
  const token = (login.json() as { data: { token: string } }).data.token

  /**
   * ⚠️ **用例必须自己收尾**。
   *    之前不留清理，跑几轮之后数据库里堆着 `历史坏数据`、`膨大期控水` 这些
   *    测试条目 —— 而后台列表读的就是同一张表，打开界面第一眼看到的是测试垃圾。
   */
  t.after(async () => {
    await pool.query(`DELETE FROM content_items WHERE created_by = $1`, [admin])
    await pool.query(`DELETE FROM admin_users WHERE email = $1`, [email])
    await app.close()
    await pool.end()
  })

  return { pool, app, token, email, sms, admin }
}

/**
 * 一条合规的建议。
 * ⚠️ `stages` 是**数组**、`sourceType`/`adviceKind` 必填 —— 迁移 021 之后
 *    少任何一个都存不进去（建议必须有期别/产区/类型，否则端上永远不显示）。
 */
function goodAdvice(over: Record<string, unknown> = {}) {
  return {
    kind: 'advice',
    title: '膨大期控水',
    body: '土表发白了再浇，别大水漫灌。',
    stages: ['fruit_growth'],
    region: 'xx',
    sourceRef: '《xx石榴栽培手册》2023 版 p42',
    sourceDate: '2023-06-01',
    sourceType: 'manual',
    adviceKind: 'operation',
    ...over,
  }
}

// 守的是：建→提交→审定的整条状态机，且新建落在 draft、审定人真的落库。
// 红了 = 内容能跳过审定直接上架，或审定签字丢失
test('建 → 提交 → 审定 → 列表里能看到', async (t) => {
  const s = await setup(t)
  if (!s) return
  const H = { authorization: `Bearer ${s.token}` }

  const created = await s.app.inject({
    method: 'POST',
    url: '/api/v1/admin/content',
    headers: H,
    remoteAddress: randIp(),
    payload: goodAdvice(),
  })
  assert.equal(created.statusCode, 201, created.body)
  const id = (created.json() as { data: { id: string } }).data.id

  // ⚠️ 新建必须是 draft —— 能直接建成已审定的话，"审定"就白设了
  const list1 = await s.app.inject({ method: 'GET', url: '/api/v1/admin/content?kind=advice', headers: H, remoteAddress: randIp() })
  const row1 = (list1.json() as { data: { items: { id: string; status: string }[] } }).data.items.find((x) => x.id === id)
  assert.equal(row1?.status, 'draft', '新建的应该是草稿')

  const sub = await s.app.inject({ method: 'POST', url: `/api/v1/admin/content/${id}/submit`, headers: H, remoteAddress: randIp(), payload: {} })
  assert.equal(sub.statusCode, 200, sub.body)

  /**
   * ⚠️ **审定必须写谁签的字**。不写就拒 —— 出事要能追到人。
   *    先试空字符串，必须 400。
   */
  const noReviewer = await s.app.inject({
    method: 'POST',
    url: `/api/v1/admin/content/${id}/review`,
    headers: H,
    remoteAddress: randIp(),
    payload: { reviewer: '' },
  })
  assert.equal(noReviewer.statusCode, 400, `不写审定人应该 400，实际 ${noReviewer.statusCode}`)

  const rev = await s.app.inject({
    method: 'POST',
    url: `/api/v1/admin/content/${id}/review`,
    headers: H,
    remoteAddress: randIp(),
    payload: { reviewer: '王站长', reviewOrg: 'xx区农技站' },
  })
  assert.equal(rev.statusCode, 200, rev.body)

  const list2 = await s.app.inject({ method: 'GET', url: '/api/v1/admin/content?kind=advice', headers: H, remoteAddress: randIp() })
  const row2 = (list2.json() as { data: { items: { id: string; status: string; review: string | null }[] } }).data.items.find((x) => x.id === id)
  assert.equal(row2?.status, 'expert_approved')
  assert.equal(row2?.review, '王站长', '审定人要落库')

})

/**
 * ⚠️ **这个文件里最要紧的一组**：绕过前端直接发违规内容。
 *
 *    `inject` 就是 HTTP，等于 curl —— 所以这测的是"服务端真的拦得住"，
 *    而不是"前端表单不给填"。
 */
test('守门：绕过前端直接发违规内容，一律被拒', async (t) => {
  const s = await setup(t)
  if (!s) return
  const H = { authorization: `Bearer ${s.token}` }

  const cases: { name: string; payload: Record<string, unknown> }[] = [
    // ① 正文里出现剂量
    { name: '正文带 0.3%', payload: goodAdvice({ body: '喷 0.3% 磷酸二氢钾。' }) },
    { name: '正文带波美度', payload: goodAdvice({ body: '用 3～5 波美度石硫合剂。' }) },
    // ⑤ 没有来源
    { name: '来源是空串', payload: goodAdvice({ sourceRef: '' }) },
    // 形状层就该挡的
    { name: '标题为空', payload: goodAdvice({ title: '' }) },
  ]

  for (const c of cases) {
    // ⚠️ 显式标类型：`c.payload` 是 `Record<string, unknown>`，
    //    而 inject 的重载推不出来（TS7022 "referenced in its own initializer"）
    const r: { statusCode: number; body: string } = await s.app.inject({
      method: 'POST',
      url: '/api/v1/admin/content',
      headers: H,
      remoteAddress: randIp(),
      payload: c.payload,
    })
    assert.equal(r.statusCode, 400, `「${c.name}」应该 400，实际 ${r.statusCode}: ${r.body}`)
  }

})

/**
 * ⚠️ **实测踩到**：形状层被挡时，界面显示的是 Ajv 的英文原文
 *    （`must NOT have fewer than 1 characters`），而且 `path` 是 JSON 指针
 *    `/title` —— 契约文档写的是 `materials[0].quantity` 那种。
 *    后台是给站长用的中文界面，这句英语等于没说清是哪一格。
 */
test('形状层被挡：报错要说中文、点名是哪一格、路径是契约口径', async (t) => {
  const s = await setup(t)
  if (!s) return

  const r: { statusCode: number; body: string } = await s.app.inject({
    method: 'POST',
    url: '/api/v1/admin/content',
    headers: { authorization: `Bearer ${s.token}` },
    remoteAddress: randIp(),
    payload: { kind: 'advice', title: '', body: '', sourceRef: '', sourceDate: '' },
  })
  assert.equal(r.statusCode, 400, r.body)
  // ⚠️ 显式标了 `{statusCode, body}` 之后没有 `.json()` 了 —— 用 JSON.parse
  const fe = (JSON.parse(r.body) as { details: { fieldErrors: { path: string; message: string }[] } }).details
    .fieldErrors

  const paths = fe.map((f) => f.path)
  assert.ok(paths.includes('title'), `要能指出是 title，实际 ${JSON.stringify(paths)}`)
  assert.equal(paths.some((p) => p.startsWith('/')), false, 'path 不该是 JSON 指针')
  for (const f of fe) {
    assert.match(f.message, /[\u4e00-\u9fa5]/, `话术要是中文：${f.message}`)
    assert.equal(
      /must |should |invalid |expected /i.test(f.message),
      false,
      `不许把 Ajv 英文原文丢给界面：${f.message}`
    )
  }

})

// 守的是：已审定的条目直接改会被拒（INVALID_STATE）。
// 红了 = 签字审定过的内容能被改成另一份，审定结论失去意义
test('已审定的条目不许直接改（改了审定就对不上内容）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const H = { authorization: `Bearer ${s.token}` }

  const created = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: H, remoteAddress: randIp(), payload: goodAdvice(),
  })
  const id = (created.json() as { data: { id: string } }).data.id
  await s.app.inject({ method: 'POST', url: `/api/v1/admin/content/${id}/submit`, headers: H, remoteAddress: randIp(), payload: {} })
  await s.app.inject({
    method: 'POST', url: `/api/v1/admin/content/${id}/review`, headers: H, remoteAddress: randIp(), payload: { reviewer: '王站长', reviewOrg: 'xx区农技站' },
  })

  const edit = await s.app.inject({
    method: 'PUT', url: `/api/v1/admin/content/${id}`, headers: H, remoteAddress: randIp(),
    payload: goodAdvice({ body: '改过的正文。' }),
  })
  assert.equal(edit.statusCode, 400, `已审定不该能直接改，实际 ${edit.statusCode}`)
  assert.equal((edit.json() as { code: string }).code, 'INVALID_STATE')

})

// 守的是：作废时的 supersededBy 必须是另一条真实存在的条目。
// 红了 = 会留下一条指向空气的作废链，追问「被谁取代」时答不上来
test('作废必须指向存在的条目；不能指向自己', async (t) => {
  const s = await setup(t)
  if (!s) return
  const H = { authorization: `Bearer ${s.token}` }

  const created = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: H, remoteAddress: randIp(), payload: goodAdvice(),
  })
  const id = (created.json() as { data: { id: string } }).data.id

  // 指向自己 → 拒
  const self = await s.app.inject({
    method: 'POST', url: `/api/v1/admin/content/${id}/deprecate`, headers: H, remoteAddress: randIp(),
    payload: { supersededBy: id },
  })
  assert.equal(self.statusCode, 400, '不该能指向自己')

  // 指向一个不存在的 id → 守门规则④ 要拦（"指向不存在的 id"）
  const ghost = await s.app.inject({
    method: 'POST', url: `/api/v1/admin/content/${id}/deprecate`, headers: H, remoteAddress: randIp(),
    payload: { supersededBy: '99999999-9999-9999-9999-999999999999' },
  })
  assert.equal(ghost.statusCode, 400, `指向不存在的条目应该被拒，实际 ${ghost.statusCode}: ${ghost.body}`)
  assert.match(ghost.body, /不存在/, '话术要说清是指向的条目不存在')

})

/** ⚠️ 农户 token 打内容接口也必须 401（跟 admin/me 那条同一个性质） */
test('农户 token 打内容接口必须 401', async (t) => {
  const s = await setup(t)
  if (!s) return
  const ORIGIN = 'http://127.0.0.1:4399'

  // 走真注册流程拿一个真农户 token
  const phone = `139${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`
  const otp = await s.app.inject({
    method: 'POST', url: '/api/v1/auth/otp', headers: { origin: ORIGIN }, remoteAddress: randIp(), payload: { phone },
  })
  assert.equal(otp.statusCode, 200, otp.body)
  // ⚠️ 从 dev 收件箱取码（响应里不该有它 —— 那是泄漏）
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
  const farmer = (ver.json() as { data: { accessToken: string } }).data.accessToken

  // ⚠️ 三个内容接口都要试 —— 只在一条上挂 requireAdmin 是最常见的漏法
  const attempts = [
    { method: 'GET' as const, url: '/api/v1/admin/content?kind=advice', payload: undefined },
    { method: 'POST' as const, url: '/api/v1/admin/content', payload: goodAdvice() },
    // ⚠️ body 要**合法**：schema 校验在 preHandler 之前跑，
    //    故意写个残缺 body 的话拿到的是 400 而不是 401 —— 那这条用例就测不到权限了
    {
      method: 'POST' as const,
      url: '/api/v1/admin/content/11111111-1111-1111-1111-111111111111/review',
      payload: { reviewer: 'x', reviewOrg: '某站' },
    },
    // 发布接口也要试：漏挂 requireAdmin 的话任何人都能发布
    // ⚠️ `kind` 只能是 `kb`：schema 校验在 `preHandler` **之前**跑，
    //    用旧值的话这里先拿到 400，就验不到"农户 token 该被 401 拦下"了
    { method: 'POST' as const, url: '/api/v1/admin/publish', payload: { kind: 'kb' } },
    { method: 'GET' as const, url: '/api/v1/admin/releases?kind=kb', payload: undefined },
    { method: 'GET' as const, url: '/api/v1/admin/publish-jobs?kind=kb', payload: undefined },
  ]
  for (const a of attempts) {
    const r: { statusCode: number; body: string } = await s.app.inject({
      method: a.method,
      url: a.url,
      headers: { authorization: `Bearer ${farmer}` },
      remoteAddress: randIp(),
      ...(a.payload === undefined ? {} : { payload: a.payload }),
    })
    assert.equal(r.statusCode, 401, `${a.method} ${a.url} 用农户 token 应该 401，实际 ${r.statusCode}: ${r.body}`)
  }

})

/**
 * ⚠️ **回归测试：库里有一条历史坏数据时，别人还得能正常建内容**。
 *
 *    第一版守门是"把整张 advice 表拿去跑" —— 实测后果很严重：
 *    只要库里有一条坏数据（早期探测写的、或某条绕过守门的路径写的），
 *    `assertLintable` 就永远非空 → **任何人都再也建不了任何内容** ✗
 *    而且报错指的是**别的条目**，看的人完全不知道跟自己这条有什么关系。
 *
 *    现在改成"只判这一条 + 它引用的那条"。这条用例就是钉住那个行为。
 */
test('库里有历史坏数据，不影响新建（守门只判这一条）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const H = { authorization: `Bearer ${s.token}` }

  // 直接往库里塞一条**坏数据**（模拟历史遗留 / 某条绕过守门的路径）
  // ⚠️ `created_by` 必须挂**这次用例自己的**管理员 —— 收尾是按 `created_by` 删的。
  //    原来写的是 `SELECT id FROM admin_users LIMIT 1`（随便挑一个），
  //    于是收尾删不掉它，每跑一轮就往库里留一行 `历史坏数据`（实测留了 5 行）。
  await s.pool.query(
    `INSERT INTO content_items
       (id,kind,title,body,stages,region,advice_kind,source_type,status,superseded_by,source_ref,source_date,created_by)
     VALUES (gen_random_uuid(),'advice','历史坏数据','正文',ARRAY['ripe'],'xx','warning','manual',
             'deprecated','99999999-9999-9999-9999-999999999999','r','2024-01-01',$1)`,
    [s.admin]
  )

  // ⚠️ 这条**合规**的新建必须成功 —— 不该被别人的坏数据连坐
  const created = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: H, remoteAddress: randIp(), payload: goodAdvice(),
  })
  assert.equal(created.statusCode, 201, `有坏数据时建内容不该失败，实际 ${created.statusCode}: ${created.body}`)

})

/**
 * ⚠️ **剂量的唯一入口是审定**。
 *
 *    数据库约束是"`dosage` 非空 ⇒ 必须 `expert_approved`"，
 *    而新建/改动一律落成 `draft` —— 所以走新建表单填剂量**必然**被守门规则②拒。
 *    之前 `dosage` 只挂在新建表单上，实测结果是这个字段**谁都填不进去**（空壳）。
 *    现在把它挪到审定这一步：审定人签字时一并把剂量带上。
 */
test('剂量只能在审定时带进来：新建表单填剂量必被拒', async (t) => {
  const s = await setup(t)
  if (!s) return
  const H = { authorization: `Bearer ${s.token}` }

  const bad = await s.app.inject({
    method: 'POST',
    url: '/api/v1/admin/content',
    headers: H,
    remoteAddress: randIp(),
    payload: goodAdvice({ dosage: '0.3% 磷酸二氢钾' }),
  })
  assert.equal(bad.statusCode, 400, `草稿不该能带剂量，实际 ${bad.statusCode}: ${bad.body}`)
})

// 守的是：审定这一步带的剂量真落库、状态是 expert_approved、签字也在。
// 红了 = 剂量这个字段又是只收不存（空壳）
test('审定时带剂量：能落库，且列表里读得回来', async (t) => {
  const s = await setup(t)
  if (!s) return
  const H = { authorization: `Bearer ${s.token}` }

  const created = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: H, remoteAddress: randIp(), payload: goodAdvice(),
  })
  const id = (created.json() as { data: { id: string } }).data.id
  await s.app.inject({ method: 'POST', url: `/api/v1/admin/content/${id}/submit`, headers: H, remoteAddress: randIp(), payload: {} })

  const reviewed = await s.app.inject({
    method: 'POST',
    url: `/api/v1/admin/content/${id}/review`,
    headers: H,
    remoteAddress: randIp(),
    payload: { reviewer: '李技术员', reviewOrg: 'xx区农技站', dosage: '0.3% 磷酸二氢钾' },
  })
  assert.equal(reviewed.statusCode, 200, reviewed.body)

  const row = await s.pool.query<{ dosage: string | null; status: string; review: string | null }>(
    `SELECT dosage, status, review FROM content_items WHERE id = $1`,
    [id]
  )
  assert.equal(row.rows[0]!.status, 'expert_approved')
  assert.equal(row.rows[0]!.dosage, '0.3% 磷酸二氢钾')
  assert.equal(row.rows[0]!.review, '李技术员')
})

/**
 * ⚠️ **回归：作废一条已审定（且带剂量）的建议**。
 *
 *    这是**浏览器点一遍才发现的 bug**：接口 500，日志里是
 *    `violates check constraint "content_items_review_ck"`。
 *    根因是 019 的两条约束跟着**当前状态**走，`status` 一改成 `deprecated`，
 *    保留下来的审定人和剂量立刻变成违规 ——
 *    也就是"越认真审过的内容越作废不了"，完全反了。
 *
 *    ⚠️ 原来那批用例没露出来，是因为作废用例作废的是一条**草稿**（没有审定记录）。
 *       所以这条用例特意走完整条路：审定 + 带剂量 + 作废。
 *    ⚠️ 作废之后**审定人和剂量都要留着** —— 出事要能追到人。
 */
test('作废已审定且带剂量的条目：能成，且签字留着', async (t) => {
  const s = await setup(t)
  if (!s) return
  const H = { authorization: `Bearer ${s.token}` }

  const mk = async (title: string, body: string) => {
    const r = await s.app.inject({
      method: 'POST', url: '/api/v1/admin/content', headers: H, remoteAddress: randIp(),
      payload: goodAdvice({ title, body }),
    })
    assert.equal(r.statusCode, 201, r.body)
    return (r.json() as { data: { id: string } }).data.id
  }
  const oldId = await mk('作废回归·旧', '旧的说法。')
  const newId = await mk('作废回归·新', '新的说法。')
  for (const id of [oldId, newId]) {
    await s.app.inject({ method: 'POST', url: `/api/v1/admin/content/${id}/submit`, headers: H, remoteAddress: randIp(), payload: {} })
    // ⚠️ 显式标类型：`inject` 的重载在联合类型的 payload 上推不出来（TS7022）
    const rv: { statusCode: number; body: string } = await s.app.inject({
      method: 'POST', url: `/api/v1/admin/content/${id}/review`, headers: H, remoteAddress: randIp(),
      payload: { reviewer: '李技术员', reviewOrg: 'xx区农技站', dosage: '0.3% 磷酸二氢钾' },
    })
    assert.equal(rv.statusCode, 200, rv.body)
  }

  const dep = await s.app.inject({
    method: 'POST', url: `/api/v1/admin/content/${oldId}/deprecate`, headers: H, remoteAddress: randIp(),
    payload: { supersededBy: newId },
  })
  assert.equal(dep.statusCode, 200, `作废已审定内容不该 500，实际 ${dep.statusCode}: ${dep.body}`)

  const row = await s.pool.query<{ status: string; review: string | null; dosage: string | null; superseded_by: string | null }>(
    `SELECT status, review, dosage, superseded_by FROM content_items WHERE id = $1`,
    [oldId]
  )
  assert.equal(row.rows[0]!.status, 'deprecated')
  assert.equal(row.rows[0]!.superseded_by, newId)
  assert.equal(row.rows[0]!.review, '李技术员', '作废后签字必须留着 —— 出事要能追到人')
  assert.equal(row.rows[0]!.dosage, '0.3% 磷酸二氢钾', '作废后剂量也要留着（有出处的历史事实）')
})

/**
 * ⚠️ **回归：期别必须是词表里的 id**。
 *
 *    实测 bug：后台界面自己抄了一份期别词表，把"萌芽"写成了 `bud_break`
 *    （词表里是 `bud_burst`）。存进去的建议于是挂在一个**不存在的期别**上 ——
 *    端上 `stageById` 抛错、那条建议在任何期别都不显示，而且**从头到尾不报错**。
 *    现在后台用共享词表，后端也按词表挡。
 */
test('期别只认词表：bud_break 这种抄错的写法当场 400', async (t) => {
  const s = await setup(t)
  if (!s) return
  const H = { authorization: `Bearer ${s.token}` }

  const bad = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: H, remoteAddress: randIp(),
    payload: goodAdvice({ stages: ['bud_break'] }),
  })
  assert.equal(bad.statusCode, 400, `抄错的期别该被拒，实际 ${bad.statusCode}: ${bad.body}`)

  const ok = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: H, remoteAddress: randIp(),
    payload: goodAdvice({ stages: ['bud_burst'] }),
  })
  assert.equal(ok.statusCode, 201, `词表里的期别该通过，实际 ${ok.statusCode}: ${ok.body}`)
})
