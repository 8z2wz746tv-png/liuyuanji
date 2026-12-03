/**
 * 开园：新用户登录后**必须能拿到园子**，否则后面全是死胡同。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { createFarm, ensureFarm } from '../../src/modules/farms/provision.ts'
import { ApiError } from '../../src/plugins/errors.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

// 夹具场景：一个刚注册、还没园子的用户（手机号存的是占位密文 + 随机 hmac）
async function mkUser(pool: Pool): Promise<string> {
  const id = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [id, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  return id
}

// 守：ensureFarm 一次就建出 farms 行 + 唯一一个 plot，label 用中性的「我的果园」；红了 = 新用户进去就写不进任何业务
test('新用户开园：建出 farm + **根 plot**（没有 plot 的话一条农事都记不了）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const userId = await mkUser(pool)

  const r = await ensureFarm({ pool }, userId)
  assert.equal(r.created, true, '第一次应该是新建的')
  assert.ok(r.farmId.length > 0)

  // SQL 回读
  const farm = await pool.query<{ archived: boolean }>(`SELECT archived FROM farms WHERE id=$1`, [r.farmId])
  assert.equal(farm.rows[0]?.archived, false, '新园子不能是归档的')
  const plot = await pool.query<{ kind: string; label: string }>(
    `SELECT kind, label FROM scopes WHERE farm_id=$1`, [r.farmId]
  )
  assert.equal(plot.rows.length, 1, '**必须有且只有一个根 plot** —— 没有它业务全都写不进去')
  assert.equal(plot.rows[0]?.kind, 'plot')
  assert.equal(plot.rows[0]?.label, '我的果园', '⚠️ 中性名字，不编"秦园 3 号地"')
  await pool.end()
})

// 守：调两次拿到同一个 farmId 且 created=false、scopes 仍只有一行；红了 = 每次登录都会多开一个园子，业务挂到查不到的那个上
test('开园**幂等**：调两次是同一个园子，不会建出第二个', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const userId = await mkUser(pool)
  const a = await ensureFarm({ pool }, userId)
  const b = await ensureFarm({ pool }, userId)
  assert.equal(b.farmId, a.farmId, '同一个园子')
  assert.equal(b.created, false, '第二次不是新建')
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM farms WHERE owner_user_id=$1`, [userId])
  assert.equal(n.rows[0]?.n, 1)
  // ⚠️ plot 也不能建出两个
  const p = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM scopes WHERE farm_id=$1`, [a.farmId])
  assert.equal(p.rows[0]?.n, 1, '**plot 也只该有一个**')
  await pool.end()
})

// 守：5 个并发 ensureFarm 只落一个园子（先查再建 + 唯一约束兜底）；红了 = 两台设备同时登录就多出孤儿园子
test('**并发**开园：两台设备同时第一次登录，只建一个园子', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 10 })
  const userId = await mkUser(pool)
  // ⚠️ 这是唯一约束真正要挡的场景：
  //    两个请求同时通过"先查"那一步，各自去建
  const results = await Promise.all(
    Array.from({ length: 5 }, () => ensureFarm({ pool }, userId))
  )
  const ids = new Set(results.map((r) => r.farmId))
  assert.equal(ids.size, 1, `并发 5 次只该有一个园子，实际 ${ids.size} 个：${[...ids].join(', ')}`)
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM farms WHERE owner_user_id=$1`, [userId])
  assert.equal(n.rows[0]?.n, 1)
  const p = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM scopes WHERE farm_id=$1`, [[...ids][0]!])
  assert.equal(p.rows[0]?.n, 1, '**plot 也不能多** —— 多了的话业务会挂到其中一个上')
  await pool.end()
})

// 守：createFarm 把用户起的名字写到根 plot 的 scopes.label；红了 = 引导页填的园名「看起来存了」其实没落库
test('手动开园：改根地块的名字', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const userId = await mkUser(pool)
  const r = await createFarm({ pool }, userId, '东坡石榴园')
  const plot = await pool.query<{ label: string }>(`SELECT label FROM scopes WHERE farm_id=$1 AND kind='plot'`, [r.farmId])
  assert.equal(plot.rows[0]?.label, '东坡石榴园')
  await pool.end()
})

// 守：已有园子再调 createFarm 抛带「已经有一个果园」的 ApiError；红了 = 用户点「新建果园」后什么反馈都没有
test('手动开园：**已经有园子时明确拒绝**，不静默忽略', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const userId = await mkUser(pool)
  await ensureFarm({ pool }, userId)
  await assert.rejects(
    () => createFarm({ pool }, userId, '第二个园'),
    (e: unknown) => e instanceof ApiError && /已经有一个果园/.test(e.message),
    '静默忽略的话，用户点完"新建果园"什么都没发生，不知道成没成'
  )
  await pool.end()
})

// 守：园名 1–40 字（纯空格与 41 字都拒）；红了 = 空名字/超长名字进库，列表页显示成空白
test('手动开园：名字长度校验', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const userId = await mkUser(pool)
  await assert.rejects(() => createFarm({ pool }, userId, '   '), (e: unknown) => e instanceof ApiError)
  await assert.rejects(() => createFarm({ pool }, userId, 'x'.repeat(41)), (e: unknown) => e instanceof ApiError)
  await pool.end()
})

// 守：ensureFarm 只认 archived=false 的园子，归档后重开一个新的；红了 = 业务会写进一个已经作废的园子
test('归档的园子**不算活的**：不会把归档的当成用户的园子', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const userId = await mkUser(pool)
  const a = await ensureFarm({ pool }, userId)
  // 归档它，再调一次 —— 应该开一个新的，而不是返回那个归档的
  await pool.query(`UPDATE farms SET archived = true WHERE id = $1`, [a.farmId])
  const b = await ensureFarm({ pool }, userId)
  assert.notEqual(b.farmId, a.farmId, '归档的不该被当成活的')
  assert.equal(b.created, true)
  // SQL 回读：一个归档一个活
  const n = await pool.query<{ arch: number; live: number }>(
    `SELECT count(*) FILTER (WHERE archived)::int AS arch, count(*) FILTER (WHERE NOT archived)::int AS live
       FROM farms WHERE owner_user_id=$1`, [userId]
  )
  assert.deepEqual(n.rows[0], { arch: 1, live: 1 })
  await pool.end()
})
