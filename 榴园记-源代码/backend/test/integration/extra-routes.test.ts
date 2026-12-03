/**
 * 收支 / 采收 / 任务 / 果园 四条路由的 HTTP 冒烟 + 跨账号隔离。
 * ⚠️ 只验"能从 HTTP 打进来并且落库"，业务规则各自的服务测试已经覆盖。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import type { LightMyRequestResponse } from 'fastify'
import { Pool } from 'pg'

import { buildApp } from '../../src/app.ts'
import { DevSmsProvider } from '../../src/modules/auth/sms.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const SUPER = process.env.DATABASE_URL_SUPER ?? url
const ORIGIN = 'http://127.0.0.1:4399'

const randIp = () => `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`
const randPhone = () => `139${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`

/**
 * 每个用例的开场：应用角色池（打接口）+ 超级用户池（SQL 回读）+ 真 app。
 * @param t node:test 上下文，没有 DATABASE_URL_TEST 时用它 skip
 */
async function setup(t: { skip: (s: string) => void }) {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return null }
  const pool = new Pool({ connectionString: url, max: 8 })
  const sup = new Pool({ connectionString: SUPER, max: 4 })
  const sms = new DevSmsProvider()
  const app = await buildApp({ config: testConfig(), pool, sms, db: null })
  return { pool, sup, sms, app }
}

/**
 * 走真发码→验码拿 token，**同时拿到登录时自动开的那个园子**。
 * @param app 被测 app；`sms` 用来 peek 验证码；`pool` 备用
 * @returns `{ token, farmId, userId }`；`farmId` 直接来自登录响应，跟前端拿法一致
 */
async function loginWithFarm(app: Awaited<ReturnType<typeof buildApp>>, sms: DevSmsProvider, pool: Pool) {
  const phone = randPhone()
  await app.inject({ method: 'POST', url: '/api/v1/auth/otp', headers: { origin: ORIGIN }, remoteAddress: randIp(), payload: { phone } })
  const code = sms.peek('+86' + phone)!
  const v = await app.inject({
    method: 'POST', url: '/api/v1/auth/verify',
    headers: { origin: ORIGIN, 'x-client-platform': 'app' }, remoteAddress: randIp(),
    payload: { phone, code, termsVersion: 'v1', privacyVersion: 'v1' },
  })
  const b = v.json()
  // ⚠️ **不再自己插 farm** —— `verifyOtp` 登录时已经自动开园了
  //    （新用户第一次登录必须拿到园子，否则每个业务接口都报“还没有果园”）。
  //    自己再插一个会撞 `farms_one_per_owner` 唯一约束。
  //    用登录返回的 farmId 也更贴近真实 —— 前端就是这么拿的。
  const farmId = b.data.farmId as string | null
  if (farmId === null) throw new Error('登录没有开园 —— provision 没接上')
  return { token: b.data.accessToken as string, farmId, userId: b.data.userId as string }
}

/** 拼一套写接口要的请求头：Origin + Bearer + 平台 + 幂等键（每次新 UUID） */
const H = (tok: string) => ({
  origin: ORIGIN, authorization: `Bearer ${tok}`, 'x-client-platform': 'app',
  'idempotency-key': randomUUID(), 'content-type': 'application/json',
})

// 守的是：收支/采收/任务/片区四类记录能从 HTTP 建、并真的落库（含斤→公斤转换）。
// 红了 = 路由没挂上、schema 对不上、或改完只回 200 没落库
test('四条路由都能从 HTTP 建记录并落库', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await loginWithFarm(s.app, s.sms, s.sup)

  // ① 收支
  const l = await s.app.inject({
    method: 'POST', url: '/api/v1/ledger-entries', headers: H(A.token), remoteAddress: randIp(),
    payload: { scopeId: A.farmId, direction: 'expense', category: 'material', amount: '88.00', occurredOn: '2026-03-01' },
  })
  assert.equal(l.statusCode, 200, l.body)

  // ② 采收（用斤，验证转换在 HTTP 层也生效）
  const h = await s.app.inject({
    method: 'POST', url: '/api/v1/harvests', headers: H(A.token), remoteAddress: randIp(),
    payload: { scopeId: A.farmId, occurredOn: '2026-03-01', weightJin: '20.000' },
  })
  assert.equal(h.statusCode, 200, h.body)
  assert.equal(h.json().data.weightKg, '10.000', '斤→公斤的转换在 HTTP 层也要生效')

  // ③ 任务
  const tk = await s.app.inject({
    method: 'POST', url: '/api/v1/tasks', headers: H(A.token), remoteAddress: randIp(),
    payload: { scopeId: A.farmId, title: '打药', dueOn: '2026-03-20' },
  })
  assert.equal(tk.statusCode, 200, tk.body)
  const taskId = tk.json().data.id

  // ④ 改任务状态
  const st = await s.app.inject({
    method: 'POST', url: `/api/v1/tasks/${taskId}/status`, headers: H(A.token), remoteAddress: randIp(),
    payload: { expectedVersion: 1, status: 'done' },
  })
  assert.equal(st.statusCode, 200, st.body)

  // ⑤ 片区（果园下面建一个片区）
  const sc = await s.app.inject({
    method: 'POST', url: '/api/v1/scopes', headers: H(A.token), remoteAddress: randIp(),
    payload: { kind: 'block', parentId: A.farmId, label: '东片区' },
  })
  assert.equal(sc.statusCode, 200, sc.body)

  // SQL 回读：四张表都有数据
  const counts = await s.sup.query<{ l: number; h: number; tk: number; sc: number }>(
    `SELECT
       (SELECT count(*) FROM ledger_entries WHERE farm_id=$1)::int AS l,
       (SELECT count(*) FROM harvests       WHERE farm_id=$1)::int AS h,
       (SELECT count(*) FROM tasks          WHERE farm_id=$1)::int AS tk,
       (SELECT count(*) FROM scopes         WHERE farm_id=$1)::int AS sc`,
    [A.farmId]
  )
  assert.deepEqual(counts.rows[0], { l: 1, h: 1, tk: 1, sc: 2 }, `SQL 回读：${JSON.stringify(counts.rows[0])}`)
  await s.app.close(); await s.pool.end(); await s.sup.end()
})

// 守的是：拿别人 farm 的 scopeId 打这四条路由一律 404，且 A 的库里不多行。
// 红了 = 知道一个 scopeId 就能往别人账本里塞记录
test('四条路由都跨账号隔离（B 用 A 的 scopeId 一律 404）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await loginWithFarm(s.app, s.sms, s.sup)
  const B = await loginWithFarm(s.app, s.sms, s.sup)

  const cases: [string, Record<string, unknown>][] = [
    ['/api/v1/ledger-entries', { scopeId: A.farmId, direction: 'expense', category: 'material', amount: '88.00', occurredOn: '2026-03-01' }],
    ['/api/v1/harvests', { scopeId: A.farmId, occurredOn: '2026-03-01', weightKg: '10.000' }],
    ['/api/v1/tasks', { scopeId: A.farmId, title: 'x', dueOn: '2026-03-20' }],
    ['/api/v1/scopes', { kind: 'block', parentId: A.farmId, label: '偷建片区' }],
  ]
  for (const [path, payload] of cases) {
    // ⚠️ 这里要显式声明响应类型（`import type { LightMyRequestResponse } from 'fastify'`）。
    //    不声明会报 TS7022「r 隐式 any，因为它在自己的初始化里被引用」——
    //    `path` 来自元组解构，TS 选不出 inject 的重载。
    const r: LightMyRequestResponse = await s.app.inject({
      method: 'POST',
      url: path,
      headers: H(B.token),
      remoteAddress: randIp(),
      payload,
    })
    assert.equal(r.statusCode, 404, `B 用 A 的 scopeId 打 ${path} 应该 404，实际 ${r.statusCode}: ${r.body}`)
  }

  // SQL 回读：B 那边一条都没落
  const n = await s.sup.query<{ n: number }>(`SELECT count(*)::int AS n FROM ledger_entries WHERE farm_id=$1`, [A.farmId])
  assert.equal(n.rows[0]?.n, 0, 'A 的库里不该多出 B 的记录')
  await s.app.close(); await s.pool.end(); await s.sup.end()
})

// 守的是：completedAt 只能服务端设，客户端传就 400 + VALIDATION_FAILED。
// 红了 = 客户端能自己编一个完成时间（AC22 的「只有服务端能说完成」就破了）
test('任务状态接口**不接 completedAt**（客户端传就被 Schema 拒）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await loginWithFarm(s.app, s.sms, s.sup)
  const tk = await s.app.inject({
    method: 'POST', url: '/api/v1/tasks', headers: H(A.token), remoteAddress: randIp(),
    payload: { scopeId: A.farmId, title: '打药', dueOn: '2026-03-20' },
  })
  const taskId = tk.json().data.id
  // ⚠️ AC22：completedAt 只能服务端设。客户端塞它必须被拒
  const r = await s.app.inject({
    method: 'POST', url: `/api/v1/tasks/${taskId}/status`, headers: H(A.token), remoteAddress: randIp(),
    payload: { expectedVersion: 1, status: 'done', completedAt: '2020-01-01T00:00:00Z' },
  })
  assert.equal(r.statusCode, 400, `客户端传 completedAt 必须被拒，实际 ${r.statusCode}: ${r.body}`)
  assert.equal(r.json().code, 'VALIDATION_FAILED')
  await s.app.close(); await s.pool.end(); await s.sup.end()
})

// 守的是：逻辑删（version+1）→ 列表排除 → 回收站能列出（带剩余天数）→ 恢复回原状。
// 红了 = 删掉的数据找不回来，或删除后列表还显示
test('回收站路由：删除 → 回收站列出 → 恢复', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await loginWithFarm(s.app, s.sms, s.sup)

  // 建一条收支
  const l = await s.app.inject({
    method: 'POST', url: '/api/v1/ledger-entries', headers: H(A.token), remoteAddress: randIp(),
    payload: { scopeId: A.farmId, direction: 'expense', category: 'material', amount: '88.00', occurredOn: '2026-03-01' },
  })
  assert.equal(l.statusCode, 200, l.body)
  const id = l.json().data.id

  // 删
  const del = await s.app.inject({
    method: 'DELETE', url: `/api/v1/ledger-entries/${id}`, headers: H(A.token), remoteAddress: randIp(),
    payload: { expectedVersion: 1 },
  })
  assert.equal(del.statusCode, 200, del.body)
  assert.equal(del.json().data.version, 2)

  // 列表排除
  const list = await s.app.inject({ method: 'GET', url: '/api/v1/ledger-entries', headers: H(A.token), remoteAddress: randIp() })
  assert.equal(list.json().data.items.length, 0, '删除后列表应该排除')

  // 回收站里有
  const trash = await s.app.inject({ method: 'GET', url: '/api/v1/trash', headers: H(A.token), remoteAddress: randIp() })
  assert.equal(trash.statusCode, 200, trash.body)
  const items = trash.json().data.items
  assert.equal(items.length, 1, `回收站应该有 1 条，实际 ${items.length}`)
  assert.equal(items[0].entity, 'ledger_entry')
  assert.ok(items[0].daysLeft > 0, '应该有剩余天数')

  // 恢复
  const res = await s.app.inject({
    method: 'POST', url: `/api/v1/ledger-entries/${id}/restore`, headers: H(A.token), remoteAddress: randIp(),
    payload: { expectedVersion: 2 },
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().data.version, 3)

  const trash2 = await s.app.inject({ method: 'GET', url: '/api/v1/trash', headers: H(A.token), remoteAddress: randIp() })
  assert.equal(trash2.json().data.items.length, 0, '恢复后回收站应该空了')

  // SQL 回读
  const db = await s.sup.query<{ v: number; d: boolean }>(`SELECT version AS v, (deleted_at IS NOT NULL) AS d FROM ledger_entries WHERE id=$1`, [id])
  assert.equal(db.rows[0]?.v, 3)
  assert.equal(db.rows[0]?.d, false)
  await s.app.close(); await s.pool.end(); await s.sup.end()
})

// 守的是：回收站和恢复都按账号隔离。红了 = B 能看到并恢复 A 删掉的记录
test('回收站跨账号隔离：B 看不到 A 的回收站', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await loginWithFarm(s.app, s.sms, s.sup)
  const B = await loginWithFarm(s.app, s.sms, s.sup)
  const l = await s.app.inject({
    method: 'POST', url: '/api/v1/ledger-entries', headers: H(A.token), remoteAddress: randIp(),
    payload: { scopeId: A.farmId, direction: 'expense', category: 'material', amount: '88.00', occurredOn: '2026-03-01' },
  })
  const id = l.json().data.id
  await s.app.inject({ method: 'DELETE', url: `/api/v1/ledger-entries/${id}`, headers: H(A.token), remoteAddress: randIp(), payload: { expectedVersion: 1 } })

  const bTrash = await s.app.inject({ method: 'GET', url: '/api/v1/trash', headers: H(B.token), remoteAddress: randIp() })
  assert.equal(bTrash.json().data.items.length, 0, 'B 的回收站不该看到 A 删的东西')

  // B 也不能恢复 A 的
  const bRestore = await s.app.inject({
    method: 'POST', url: `/api/v1/ledger-entries/${id}/restore`, headers: H(B.token), remoteAddress: randIp(),
    payload: { expectedVersion: 2 },
  })
  assert.equal(bRestore.statusCode, 404, `B 恢复 A 的应该 404，实际 ${bRestore.statusCode}`)
  await s.app.close(); await s.pool.end(); await s.sup.end()
})
