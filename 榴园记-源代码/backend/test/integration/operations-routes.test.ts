/**
 * 农事 HTTP 路由的端到端测试：AC06（跨账号隔离）+ AC13（批量逐条结果）+ AC05（吊销）。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { buildApp } from '../../src/app.ts'
import { DevSmsProvider } from '../../src/modules/auth/sms.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const SUPER = process.env.DATABASE_URL_SUPER ?? url
const ORIGIN = 'http://127.0.0.1:4399'

function randPhone() {
  return `139${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`
}
function randIp() {
  return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`
}

/** 登录一个用户并给他建一个园子。返回 accessToken 和 farmId */
// 夹具：走真登录链路拿 access + farmId（farm 由登录时的 ensureFarm 开），每调用一次就是一个新账号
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
  const accessToken = b.data.accessToken as string
  const userId = b.data.userId as string

  // ⚠️ **不再自己插 farm** —— `verifyOtp` 登录时已经自动开园了
  //    （新用户第一次登录必须拿到园子，否则每个业务接口都报“还没有果园”）。
  //    自己再插一个会撞 `farms_one_per_owner` 唯一约束。
  //    用登录返回的 farmId 也更贴近真实 —— 前端就是这么拿的。
  const farmId = b.data.farmId as string | null
  if (farmId === null) throw new Error('登录没有开园 —— provision 没接上')
  return { accessToken, farmId, userId, phone }
}

// 夹具：真 buildApp（默认测试配置）+ 注入 DevSmsProvider 读验证码；没有库就整组跳过
async function setup(t: { skip: (s: string) => void }) {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return null }
  const pool = new Pool({ connectionString: url, max: 8 })
  const sup = new Pool({ connectionString: SUPER, max: 4 })
  const sms = new DevSmsProvider()
  const app = await buildApp({ config: testConfig(), pool, sms, db: null })
  return { pool, sup, sms, app }
}

// 业务请求的公共头：白名单 Origin、Bearer access、平台头、每次新的幂等键
const hdr = (tok: string) => ({
  origin: ORIGIN, authorization: `Bearer ${tok}`, 'x-client-platform': 'app',
  'idempotency-key': randomUUID(), 'content-type': 'application/json',
})

// 守：无 token 401；session 被吊销后**同一个 access** 立刻 401（不等 15 分钟过期）；红了 = 退出登录后别人还能继续用
test('AC05 · 没有 access 就 401；吊销后旧 access 立刻 401', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { accessToken, farmId, userId } = await loginWithFarm(s.app, s.sms, s.sup)
  void farmId

  // ① 没带 token
  const noTok = await s.app.inject({ method: 'GET', url: '/api/v1/operations', headers: { origin: ORIGIN }, remoteAddress: randIp() })
  assert.equal(noTok.statusCode, 401, noTok.body)

  // ② 带了 token → 200
  const ok = await s.app.inject({ method: 'GET', url: '/api/v1/operations', headers: hdr(accessToken), remoteAddress: randIp() })
  assert.equal(ok.statusCode, 200, ok.body)

  // ③ 把这个 session 撤销（模拟"在别的设备点了退出"）
  await s.sup.query(
    `UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId]
  )
  // ⚠️ **同一个 access token** 再请求 —— 必须立刻 401，不能等 15 分钟自然过期
  const after = await s.app.inject({ method: 'GET', url: '/api/v1/operations', headers: hdr(accessToken), remoteAddress: randIp() })
  assert.equal(after.statusCode, 401, `吊销后必须立刻 401，实际 ${after.statusCode}: ${after.body}`)
  await s.app.close(); await s.pool.end(); await s.sup.end()
})

// 守：B 对 A 的记录读/改/删、以及拿 A 的 scopeId 建记录全部 404，A 的数据没动；红了 = IDOR
test('AC06 · 跨账号：B 读/改/删 A 的记录一律 404，不泄漏存在性', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await loginWithFarm(s.app, s.sms, s.sup)
  const B = await loginWithFarm(s.app, s.sms, s.sup)

  // A 建一条
  const created = await s.app.inject({
    method: 'POST', url: '/api/v1/operations',
    headers: hdr(A.accessToken), remoteAddress: randIp(),
    payload: { scopeId: A.farmId, kind: 'irrigation', occurredOn: '2026-03-01' },
  })
  assert.equal(created.statusCode, 200, created.body)
  const opId = created.json().data.id as string

  // B 读 A 的
  const bGet = await s.app.inject({ method: 'GET', url: `/api/v1/operations/${opId}`, headers: hdr(B.accessToken), remoteAddress: randIp() })
  assert.equal(bGet.statusCode, 404, `B 读 A 的应该 404（不泄漏存在性），实际 ${bGet.statusCode}`)

  // B 改 A 的
  const bPut = await s.app.inject({
    method: 'PUT', url: `/api/v1/operations/${opId}`, headers: hdr(B.accessToken), remoteAddress: randIp(),
    payload: { scopeId: B.farmId, kind: 'spray', occurredOn: '2026-03-02', expectedVersion: 1 },
  })
  assert.equal(bPut.statusCode, 404, `B 改 A 的应该 404，实际 ${bPut.statusCode}`)

  // B 删 A 的
  const bDel = await s.app.inject({
    method: 'DELETE', url: `/api/v1/operations/${opId}`, headers: hdr(B.accessToken), remoteAddress: randIp(),
    payload: { expectedVersion: 1 },
  })
  assert.equal(bDel.statusCode, 404, `B 删 A 的应该 404，实际 ${bDel.statusCode}`)

  // B 拿 A 的 scopeId 建自己的记录
  const bCreate = await s.app.inject({
    method: 'POST', url: '/api/v1/operations', headers: hdr(B.accessToken), remoteAddress: randIp(),
    payload: { scopeId: A.farmId, kind: 'irrigation', occurredOn: '2026-03-01' },
  })
  assert.equal(bCreate.statusCode, 404, `B 用 A 的 scopeId 应该 404，实际 ${bCreate.statusCode}`)

  // SQL 回读：A 的记录没被改没被删
  const r = await s.sup.query<{ kind: string; deleted: boolean }>(
    `SELECT kind, (deleted_at IS NOT NULL) AS deleted FROM operations WHERE id=$1`, [opId]
  )
  assert.equal(r.rows[0]?.kind, 'irrigation', 'A 的记录不该被 B 改')
  assert.equal(r.rows[0]?.deleted, false, 'A 的记录不该被 B 删')
  await s.app.close(); await s.pool.end(); await s.sup.end()
})

// 守：批量里第 2 条非法不影响 1/3，results 逐条是 applied/rejected/applied 且落库恰好 2 条；红了 = 一条失败带垮整批
test('AC13 · 批 3 条，第 2 条业务校验失败 → 第 1/3 成功，逐条结果准确', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await loginWithFarm(s.app, s.sms, s.sup)
  const ids = [randomUUID(), randomUUID(), randomUUID()]

  const batch = await s.app.inject({
    method: 'POST', url: '/api/v1/mutations',
    headers: { ...hdr(A.accessToken), 'idempotency-key': randomUUID() }, remoteAddress: randIp(),
    payload: {
      commands: [
        { operationId: ids[0], type: 'operation.create', data: { scopeId: A.farmId, kind: 'irrigation', occurredOn: '2026-03-01' } },
        // ⚠️ 第 2 条：other 但没写自定义名 → 业务校验失败
        { operationId: ids[1], type: 'operation.create', data: { scopeId: A.farmId, kind: 'other', occurredOn: '2026-03-01' } },
        { operationId: ids[2], type: 'operation.create', data: { scopeId: A.farmId, kind: 'fertilize', occurredOn: '2026-03-01' } },
      ],
    },
  })
  assert.equal(batch.statusCode, 200, batch.body)
  const results = batch.json().data.results
  assert.equal(results.length, 3)
  assert.equal(results[0].status, 'applied', `第 1 条应该成功：${JSON.stringify(results[0])}`)
  assert.equal(results[1].status, 'rejected', `第 2 条应该被拒：${JSON.stringify(results[1])}`)
  assert.equal(results[1].error, 'VALIDATION_FAILED')
  assert.equal(results[2].status, 'applied', `第 3 条应该成功（一条失败不带垮其余）：${JSON.stringify(results[2])}`)

  // SQL 回读：恰好 2 条落库
  const n = await s.sup.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE farm_id=$1`, [A.farmId])
  assert.equal(n.rows[0]?.n, 2, `应该落库 2 条，实际 ${n.rows[0]?.n}`)
  await s.app.close(); await s.pool.end(); await s.sup.end()
})

// 守：整批用同 operationId 再发一次，结果全是 duplicate、业务行仍 2 条；红了 = 弱网重发批量请求就把农事记两遍
test('AC13 · 批量重放：同 operationId 再来一次，全部 duplicate，业务行不增', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await loginWithFarm(s.app, s.sms, s.sup)
  const ids = [randomUUID(), randomUUID()]
  const payload = {
    commands: ids.map((id) => ({
      operationId: id, type: 'operation.create',
      data: { scopeId: A.farmId, kind: 'irrigation', occurredOn: '2026-03-01' },
    })),
  }
  const mkHeaders = () => ({ ...hdr(A.accessToken), 'idempotency-key': randomUUID() })

  const first = await s.app.inject({ method: 'POST', url: '/api/v1/mutations', headers: mkHeaders(), remoteAddress: randIp(), payload })
  assert.deepEqual(first.json().data.results.map((r: { status: string }) => r.status), ['applied', 'applied'])
  const second = await s.app.inject({ method: 'POST', url: '/api/v1/mutations', headers: mkHeaders(), remoteAddress: randIp(), payload })
  assert.deepEqual(second.json().data.results.map((r: { status: string }) => r.status), ['duplicate', 'duplicate'])

  const n = await s.sup.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE farm_id=$1`, [A.farmId])
  assert.equal(n.rows[0]?.n, 2, '重放不该新增业务行')
  await s.app.close(); await s.pool.end(); await s.sup.end()
})
