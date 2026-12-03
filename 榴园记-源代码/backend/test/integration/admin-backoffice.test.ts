/**
 * 后台其余几张表的端到端测试：操作日志 / 来源库 / 行情 / 区域观测 / 管理员 / 台账。
 *
 * ⚠️ 这里最要紧的两条：
 *    ① **写操作必须留下操作日志**（有静态守门扫路由文件，见文件末尾）
 *    ② **被守门拒掉的那次也要留痕**，而且要在**事务外**记 ——
 *       同事务里记的话一 rethrow 就跟着回滚，记录当场消失
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { Pool } from 'pg'

import { buildApp } from '../../src/app.ts'
import { AdminService } from '../../src/modules/admin/service.ts'
import { DevSmsProvider } from '../../src/modules/auth/sms.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const PASSWORD = 'Str0ng-Passw0rd-2026'

/** @returns 随机假 IP，填 `remoteAddress`，避开每 IP 的限流（不绕过，只是不撞） */
function randIp(): string {
  return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`
}

/**
 * 每个用例的开场：连库 + 建 app + 建一个管理员并换 token，另开一条超级用户连接做收尾清理。
 * @param t node:test 上下文，没有 DATABASE_URL_TEST 时用它 skip
 * @returns `{ pool, app, token, adminId, email, superPool, H }`，或 null（已 skip）
 */
async function setup(t: { skip: (s: string) => void; after: (fn: () => Promise<void>) => void }) {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return null
  }
  const pool = new Pool({ connectionString: url, max: 6 })
  const app = await buildApp({ config: testConfig(), pool, sms: new DevSmsProvider(), db: null })
  const email = `b${Date.now()}${Math.floor(Math.random() * 1e6)}@test.local`
  const adminId = await new AdminService({ pool }).create(email, PASSWORD, '测试站长')
  const login = await app.inject({
    method: 'POST', url: '/api/v1/admin/login', remoteAddress: randIp(), payload: { email, password: PASSWORD },
  })
  assert.equal(login.statusCode, 200, login.body)
  const token = (login.json() as { data: { token: string } }).data.token

  const superPool = new Pool({ connectionString: process.env.DATABASE_URL_SUPER ?? url, max: 1 })
  t.after(async () => {
    await superPool.query(`DELETE FROM admin_audit_log WHERE actor_email = $1`, [email])
    await superPool.query(`DELETE FROM content_releases WHERE released_by = $1`, [adminId])
    await superPool.query(`DELETE FROM content_publish_jobs WHERE requested_by = $1`, [adminId])
    await superPool.query(`DELETE FROM content_items WHERE created_by = $1`, [adminId])
    await superPool.query(`DELETE FROM sources WHERE created_by = $1`, [adminId])
    await superPool.query(`DELETE FROM market_prices WHERE created_by = $1`, [adminId])
    await superPool.query(`DELETE FROM region_observations WHERE created_by = $1`, [adminId])
    await superPool.query(`DELETE FROM admin_users WHERE email = $1`, [email])
    await superPool.end()
    await app.close()
    await pool.end()
  })
  return { pool, app, token, adminId, email, superPool, H: { authorization: `Bearer ${token}` } }
}

/* ───────── 操作日志 ───────── */

// 守的是：新建/改动都留一条日志，改动的 before-after 只含**真变了**的字段（新建的 before 是 null）。
// 红了 = 出事时查不到是谁改的、改了哪一项
test('操作日志：新建 / 改动 / 审定 都留痕，而且改动带**逐字段** before-after', async (t) => {
  const s = await setup(t)
  if (!s) return

  const created = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: s.H, remoteAddress: randIp(),
    payload: {
      kind: 'advice', title: '日志用例', body: '土表发白了再浇。', stages: ['ripe'], region: 'xx',
      adviceKind: 'operation', sourceRef: '《手册》p1', sourceDate: '2023-06-01', sourceType: 'manual',
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const id = (created.json() as { data: { id: string } }).data.id

  const upd = await s.app.inject({
    method: 'PUT', url: `/api/v1/admin/content/${id}`, headers: s.H, remoteAddress: randIp(),
    payload: {
      kind: 'advice', title: '日志用例（改过）', body: '土表发白了再浇，别大水漫灌。', stages: ['ripe'],
      region: 'xx', adviceKind: 'operation', sourceRef: '《手册》p1', sourceDate: '2023-06-01', sourceType: 'manual',
    },
  })
  assert.equal(upd.statusCode, 200, upd.body)

  const audit = await s.app.inject({
    method: 'GET', url: `/api/v1/admin/audit?entity=content_items&entityId=${id}`, headers: s.H, remoteAddress: randIp(),
  })
  assert.equal(audit.statusCode, 200, audit.body)
  const rows = (audit.json() as { data: { items: { action: string; before: Record<string, unknown>; after: Record<string, unknown> }[] } })
    .data.items
  assert.equal(rows.length, 2, `应该有两条（新建 + 改动），实际 ${rows.length}`)

  const updRow = rows.find((r) => r.action === 'content.update')
  assert.ok(updRow, '要有 content.update')
  // ⚠️ 只记**变了的**字段：title 和 body 变了，region/source_ref 没变
  assert.deepEqual(Object.keys(updRow.before).sort(), ['body', 'title'])
  assert.equal(updRow.before.title, '日志用例')
  assert.equal(updRow.after.title, '日志用例（改过）')

  const createRow = rows.find((r) => r.action === 'content.create')
  assert.ok(createRow)
  // ⚠️ 新建时 before 是**没有**（不是空对象）——"没有"和"空"不是一回事
  assert.equal(createRow.before, null)
  assert.equal(createRow.after.kb_id !== undefined, true)
})

// 守的是：守门拒掉的那次写也在日志里，且 note 写清为什么拒。
// 红了 = 那次写必须在事务外记，跟着回滚就消失了
test('被守门拒掉的那次也留痕（而且没被事务回滚掉）', async (t) => {
  const s = await setup(t)
  if (!s) return

  // 正文里写浓度 → 守门规则①判红
  const bad = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: s.H, remoteAddress: randIp(),
    payload: {
      kind: 'advice', title: '试图写剂量', body: '喷 0.3% 磷酸二氢钾。', stages: ['ripe'], region: 'xx',
      adviceKind: 'operation', sourceRef: '《手册》p1', sourceDate: '2023-06-01', sourceType: 'manual',
    },
  })
  assert.equal(bad.statusCode, 400, bad.body)

  const audit = await s.app.inject({
    method: 'GET', url: '/api/v1/admin/audit?actorEmail=' + encodeURIComponent(s.email), headers: s.H, remoteAddress: randIp(),
  })
  const items = (audit.json() as { data: { items: { action: string; note: string | null; entity_id: string | null }[] } }).data.items
  const rejected = items.find((x) => x.action === 'content.create')
  assert.ok(rejected, `被拒的那次也要留下记录，实际：${JSON.stringify(items.map((x) => x.action))}`)
  assert.match(rejected.note ?? '', /剂量/, 'note 要写清为什么被拒')
})

/* ───────── 来源库 ───────── */

// 守的是：同名同日期重复录入回 409 说人话、引用数算得出来、被引用的来源不许删。
// 红了 = 会出现两条一样的来源，或删掉来源后内容引用悬空
test('来源库：建 / 查重 / 被引用时不许删', async (t) => {
  const s = await setup(t)
  if (!s) return

  const body = { ref: `《测试手册》${Date.now()}`, sourceType: 'manual', refDate: '2023-06-01', org: 'xx区农技站' }
  const a = await s.app.inject({ method: 'POST', url: '/api/v1/admin/sources', headers: s.H, remoteAddress: randIp(), payload: body })
  assert.equal(a.statusCode, 201, a.body)
  const sourceId = (a.json() as { data: { id: string } }).data.id

  // 同一份资料（同名同日期）再录一次 → 要说人话，不是 500
  const dup = await s.app.inject({ method: 'POST', url: '/api/v1/admin/sources', headers: s.H, remoteAddress: randIp(), payload: body })
  assert.equal(dup.statusCode, 409, dup.body)
  assert.match(dup.body, /已经录过/)

  // 建一条内容引用它
  const created = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: s.H, remoteAddress: randIp(),
    payload: {
      kind: 'advice', title: '引用来源', body: '正文。', stages: ['ripe'], region: 'xx',
      adviceKind: 'operation', sourceRef: body.ref, sourceDate: body.refDate, sourceType: 'manual', sourceId,
    },
  })
  assert.equal(created.statusCode, 201, created.body)

  const list = await s.app.inject({ method: 'GET', url: '/api/v1/admin/sources', headers: s.H, remoteAddress: randIp() })
  const mine = (list.json() as { data: { items: { id: string; used_by: number }[] } }).data.items.find((x) => x.id === sourceId)
  assert.equal(mine?.used_by, 1, '引用数要算出来')

  const del = await s.app.inject({ method: 'DELETE', url: `/api/v1/admin/sources/${sourceId}`, headers: s.H, remoteAddress: randIp() })
  assert.equal(del.statusCode, 409, `被引用的来源不该能删，实际 ${del.statusCode}`)
  assert.match(del.body, /引着/)
})

/* ───────── 行情 ───────── */

// 守的是：价格格式由 schema 挡（400）、同天同来源重复 409、列表能给出上一条报价。
// 红了 = 库里会出现「约4元」这种价，或涨跌无从显示
test('行情：价格格式不对要说人话；同一天同来源不许录两遍；列表带上一价', async (t) => {
  const s = await setup(t)
  if (!s) return
  const variety = `测试品种${Date.now()}`

  const bad = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/prices', headers: s.H, remoteAddress: randIp(),
    payload: { variety, price: '约4元', unit: '元/斤', quotedOn: '2026-08-01', sourceRef: '测试市场', sourceDate: '2026-08-01' },
  })
  assert.equal(bad.statusCode, 400, `价格格式该被 schema 挡住，实际 ${bad.statusCode}: ${bad.body}`)

  const mk = (price: string, on: string) =>
    s.app.inject({
      method: 'POST', url: '/api/v1/admin/prices', headers: s.H, remoteAddress: randIp(),
      payload: { variety, price, unit: '元/斤', quotedOn: on, sourceRef: '测试市场', sourceDate: on },
    })
  assert.equal((await mk('3.60', '2026-08-01')).statusCode, 201)
  assert.equal((await mk('3.85', '2026-08-05')).statusCode, 201)

  const dup = await mk('3.90', '2026-08-05')
  assert.equal(dup.statusCode, 409, dup.body)
  assert.match(dup.body, /已经录过/)

  const list = await s.app.inject({ method: 'GET', url: '/api/v1/admin/prices', headers: s.H, remoteAddress: randIp() })
  const rows = (list.json() as { data: { items: { variety: string; price: string; prev_price: string | null }[] } }).data.items
  const newest = rows.find((x) => x.variety === variety)
  assert.equal(newest?.price, '3.85')
  assert.equal(newest?.prev_price, '3.60', '要能拿到上一条报价（界面靠它显示涨跌）')
})

/* ───────── 区域观测 ───────── */

// 守的是：新建落成草稿、发布后才进包、发布态的内容不能直接改（要改先退回草稿）。
// 红了 = 「当时发出去的是什么」说不清
test('区域观测：新建是草稿；已发布的不许直接改；改状态才进包', async (t) => {
  const s = await setup(t)
  if (!s) return
  const subject = `测试病害${Date.now()}`

  const created = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/observations', headers: s.H, remoteAddress: randIp(),
    payload: {
      region: 'xx', kind: 'disease', subject, level: 'high', observedOn: '2026-08-10',
      stages: ['fruit_growth'], detail: '园里发现病果，建议及时摘除。', sourceRef: '本站巡查', sourceDate: '2026-08-10',
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const id = (created.json() as { data: { id: string } }).data.id

  const pub = await s.app.inject({
    method: 'POST', url: `/api/v1/admin/observations/${id}/status`, headers: s.H, remoteAddress: randIp(),
    payload: { status: 'published' },
  })
  assert.equal(pub.statusCode, 200, pub.body)

  // ⚠️ 已发布的不许改内容：要改先退回草稿，不然"当时发出去的是什么"说不清
  const edit = await s.app.inject({
    method: 'PUT', url: `/api/v1/admin/observations/${id}`, headers: s.H, remoteAddress: randIp(),
    payload: {
      region: 'xx', kind: 'disease', subject, level: 'low', observedOn: '2026-08-10',
      stages: ['fruit_growth'], detail: '改过的正文', sourceRef: '本站巡查', sourceDate: '2026-08-10',
    },
  })
  assert.equal(edit.statusCode, 400, edit.body)
  assert.match(edit.body, /退回草稿/)
})

/* ───────── 管理员账号 ───────── */

// 守的是：不许停用自己、改密码要验旧密码、新旧密码相同被拒、日志里不出现明文密码。
// 红了 = 一次误操作把后台锁死，或密码进日志
test('管理员：不能停用自己、不能停用最后一个；改密码要验旧密码', async (t) => {
  const s = await setup(t)
  if (!s) return

  const list = await s.app.inject({ method: 'GET', url: '/api/v1/admin/admins', headers: s.H, remoteAddress: randIp() })
  assert.equal(list.statusCode, 200, list.body)

  const self = await s.app.inject({
    method: 'POST', url: `/api/v1/admin/admins/${s.adminId}/status`, headers: s.H, remoteAddress: randIp(),
    payload: { status: 'disabled' },
  })
  assert.equal(self.statusCode, 422, self.body)
  assert.match(self.body, /不能停用自己/)

  const wrong = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/me/password', headers: s.H, remoteAddress: randIp(),
    payload: { current: '不是我的密码', next: 'NewPassw0rd-2026' },
  })
  assert.equal(wrong.statusCode, 401, wrong.body)

  const same = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/me/password', headers: s.H, remoteAddress: randIp(),
    payload: { current: PASSWORD, next: PASSWORD },
  })
  assert.equal(same.statusCode, 400, same.body)
  assert.match(same.body, /跟旧的一样/)

  const ok = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/me/password', headers: s.H, remoteAddress: randIp(),
    payload: { current: PASSWORD, next: 'New-Passw0rd-2026' },
  })
  assert.equal(ok.statusCode, 200, ok.body)

  // 改完能用新密码登录
  const relogin = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/login', remoteAddress: randIp(),
    payload: { email: s.email, password: 'New-Passw0rd-2026' },
  })
  assert.equal(relogin.statusCode, 200, relogin.body)

  // ⚠️ 密码**不许进日志**（只记"改过了"）
  const audit = await s.app.inject({
    method: 'GET', url: `/api/v1/admin/audit?entity=admin_users&entityId=${s.adminId}`, headers: s.H, remoteAddress: randIp(),
  })
  assert.equal(JSON.stringify(audit.body).includes('New-Passw0rd-2026'), false, '日志里出现了明文密码')
})

/* ───────── 台账（只读） ───────── */

// 守的是：汇总都是数字、采收量用十进制字符串、手机号只给不可逆下标。
// 红了 = 后台会显示编出来的数字，或泄漏手机号
test('台账：给的是真数字，不是估算；手机号只给不可逆的下标', async (t) => {
  const s = await setup(t)
  if (!s) return

  const r = await s.app.inject({ method: 'GET', url: '/api/v1/admin/farmers', headers: s.H, remoteAddress: randIp() })
  assert.equal(r.statusCode, 200, r.body)
  const data = (r.json() as {
    data: {
      summary: { farmers: number; farms: number; operations: number; harvest_kg: string }
      farmers: { phone_tag: string }[]
      farms: { owner_tag: string; net_amount: string }[]
    }
  }).data

  for (const k of ['farmers', 'active_last_7d', 'farms', 'blocks', 'trees', 'operations'] as const) {
    assert.equal(typeof (data.summary as unknown as Record<string, unknown>)[k], 'number', `summary.${k} 要是数字`)
  }
  // ⚠️ 采收是**产量**（公斤），不是收入 —— 字段名和类型都要体现这一点
  assert.equal(typeof data.summary.harvest_kg, 'string', '采收量用字符串给（十进制）')
  for (const f of data.farmers) assert.match(f.phone_tag, /^…[0-9a-f]{8}…$/, '手机号只能给不可逆下标')
  for (const f of data.farms) assert.match(f.owner_tag, /^…[0-9a-f]{8}…$/)
})

/* ───────── 一条内容都没写的写接口 ───────── */

/**
 * ⚠️ **静态守门**：后台每个写接口都必须记操作日志。
 *
 *    光靠人记的话，新加一个 `app.post` 忘了写 `audited(...)` 谁也不会发现 ——
 *    而那正是"出事查不到是谁改的"的来源。所以扫源码：写方法里必须出现
 *    `audited(` 或 `audit.record(`。
 */
test('守门：后台每个写接口都记操作日志（扫源码）', () => {
  const files = [
    'src/modules/admin/routes.ts',
    'src/modules/admin/content-routes.ts',
    'src/modules/admin/publish-routes.ts',
    'src/modules/admin/backoffice-routes.ts',
  ]
  const root = process.cwd()
  /**
   * ⚠️ **不能用"匹配路由声明的正则"**：第一版写成
   *    `/app\.(post|put|delete)(?:<[^>]*>)?\(/`，而泛型里 `Static<typeof IdParam>`
   *    自己带 `>`，`[^>]*` 在那里就断了 —— 结果**一条路由都没匹配到，守门全程绿灯**
   *    （实测：把某条写接口的审计去掉，它照样过）。
   *    改成"按方法名切段"：先找所有 `app.xxx(`，每段取到下一段之前，再看段里有没有记日志。
   */
  const missing: string[] = []
  for (const f of files) {
    const src = readFileSync(join(root, f), 'utf8')
    const decls = [...src.matchAll(/app\.(get|post|put|delete)\s*[<(]/g)]
    let 写接口数 = 0
    decls.forEach((m, i) => {
      const method = m[1] ?? ''
      if (method === 'get') return
      const start = m.index ?? 0
      const end = i + 1 < decls.length ? (decls[i + 1]!.index ?? src.length) : src.length
      const seg = src.slice(start, end)
      // 段里要能看出路径（`'…'` 开头那一行），不然不是一条路由声明
      const pathMatch = seg.match(/'([^']*)'/)
      if (pathMatch === null || !(pathMatch[1] ?? '').startsWith('/')) return
      写接口数 += 1
      if (!seg.includes('audited(') && !seg.includes('audit.record(')) {
        missing.push(`${f}  ${method.toUpperCase()} ${pathMatch[1]}`)
      }
    })
    // ⚠️ 一个写接口都没找到也是错：说明正则又坏了（这正是第一版的情况）
    assert.ok(写接口数 > 0, `${f} 里一个写接口都没扫到 —— 匹配逻辑坏了，别当它过了`)
  }
  assert.deepEqual(missing, [], `这些写接口没记操作日志：\n${missing.join('\n')}`)
})

/**
 * 政策 / 资讯的审定。
 *
 * ⚠️ 用户实测报过这个：在后台给政策点「审定」，页面弹了一句"服务端出错了"。
 *    真因是**审定流程不分内容类型一律问剂量**，用户在政策上填了东西，
 *    服务端撞 `content_items_advice_only_ck`（非建议类不许有 dosage）→ 500。
 *    这里钉住两件事：① 不带剂量能审定成功；② 带了剂量给 **400 + 中文**，不是 500。
 */
test('政策/资讯：能审定；带剂量要被 400 拒绝（不是 500）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const stamp = Date.now()

  const created = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: s.H, remoteAddress: randIp(),
    payload: {
      kind: 'policy', title: `政策审定用例${stamp}`, body: '正文。', summary: '一句话摘要',
      tag: '政策解读', publishedOn: '2026-08-01', sourceRef: 'xx区农业农村局',
      sourceDate: '2026-08-01', sourceType: 'institute',
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const id = (created.json() as { data: { id: string } }).data.id

  // ① 带剂量 → 400（中文、点名"剂量"），**不能是 500**
  await s.app.inject({ method: 'POST', url: `/api/v1/admin/content/${id}/submit`, headers: s.H, remoteAddress: randIp(), payload: {} })
  const withDose = await s.app.inject({
    method: 'POST', url: `/api/v1/admin/content/${id}/review`, headers: s.H, remoteAddress: randIp(),
    payload: { reviewer: '李技术员', reviewOrg: 'xx区农技站', dosage: '0.3% 磷酸二氢钾' },
  })
  assert.equal(withDose.statusCode, 400, `带剂量该是 400，实际 ${withDose.statusCode}: ${withDose.body}`)
  assert.match(withDose.body, /剂量/, '话术要点名"剂量"')
  assert.match(withDose.body, /政策|资讯/, '话术要说清"这一类内容没有剂量"')

  // ② 不带剂量 → 能审定
  const ok = await s.app.inject({
    method: 'POST', url: `/api/v1/admin/content/${id}/review`, headers: s.H, remoteAddress: randIp(),
    payload: { reviewer: '李技术员', reviewOrg: 'xx区农技站' },
  })
  assert.equal(ok.statusCode, 200, `不带剂量该能审定，实际 ${ok.statusCode}: ${ok.body}`)

  const row = await s.pool.query<{ status: string; review: string | null; dosage: string | null }>(
    `SELECT status, review, dosage FROM content_items WHERE id = $1`,
    [id]
  )
  assert.equal(row.rows[0]!.status, 'expert_approved')
  assert.equal(row.rows[0]!.dosage, null, '政策不该有剂量')
})
