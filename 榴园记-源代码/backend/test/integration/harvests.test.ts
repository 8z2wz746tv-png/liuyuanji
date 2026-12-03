/**
 * 采收：斤→公斤精确转换、采收不算收入、只能挂园/片区/树。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { HarvestService } from '../../src/modules/harvests/service.ts'
import { LedgerService } from '../../src/modules/ledger/service.ts'
import { ApiError } from '../../src/plugins/errors.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

/**
 * 造最小夹具：用户 → 农场（同时是根 plot 的 id，采收挂这一层）。
 * @returns `{ farmId, userId }`
 */
async function seed(pool: Pool) {
  const userId = randomUUID()
  const farmId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,label) VALUES ($1,$1,'plot','园')`, [farmId])
  return { farmId, userId }
}

// 守的是：斤→公斤按十进制精确换算并落库（含 3 位小数的截断方向）。
// 红了 = 用浮点算导致重量跟农户看到的不一致
test('AC17 · 斤 → 公斤：20.000 斤 = 10.000 kg（十进制精确）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new HarvestService({ pool, today: () => '2026-03-10' })

  const r = await svc.create({ farmId, userId, operationId: randomUUID() }, {
    scopeId: farmId, occurredOn: '2026-03-01', weightJin: '20.000',
  })
  assert.equal(r.weightKg, '10.000', `20 斤应该是 10.000 kg，实际 ${r.weightKg}`)
  // SQL 回读
  const db = await pool.query<{ w: string }>(`SELECT weight_kg::text AS w FROM harvests WHERE id=$1`, [r.id])
  assert.equal(db.rows[0]?.w, '10.000')

  // 三位小数的小数部分也要对：10.125 斤 = 5.062 kg（0.0625 → 截到 5.062）
  const r2 = await svc.create({ farmId, userId, operationId: randomUUID() }, {
    scopeId: farmId, occurredOn: '2026-03-01', weightJin: '10.125',
  })
  assert.equal(r2.weightKg, '5.062')
  await pool.end()
})

// 守的是：合计由数据库 SUM 算，两笔 5.125 + 4.875 得 10.000（不是 10.000000000000002）。
// 红了 = 产量合计会被 JS 浮点误差污染
test('AC17 · 合计产量在数据库里 SUM，不取出来用 JS 加', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new HarvestService({ pool, today: () => '2026-03-10' })
  for (const w of ['5.125', '4.875']) {
    await svc.create({ farmId, userId, operationId: randomUUID() }, { scopeId: farmId, occurredOn: '2026-03-01', weightKg: w })
  }
  const t2 = await svc.totalKg(farmId)
  assert.equal(t2.totalKg, '10.000', `应该是 10.000，实际 ${t2.totalKg}`)
  assert.equal(t2.count, 2)
  await pool.end()
})

// 守的是：采收是产量不是收入，不产生流水。红了 = 没卖出去的果子被算成钱
test('AC19 · 采收**不算收入**：记了 100 kg，收入仍是 0.00', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const h = new HarvestService({ pool, today: () => '2026-03-10' })
  const l = new LedgerService({ pool, today: () => '2026-03-10' })

  await h.create({ farmId, userId, operationId: randomUUID() }, { scopeId: farmId, occurredOn: '2026-03-01', weightKg: '100.000' })
  const s = await l.summary(farmId)
  assert.equal(s.income, '0.00', '采收是产量，不是收入 —— 卖出去才有钱')
  assert.equal(s.expense, '0.00')
  assert.equal(s.entryCount, 0, '采收不该出现在流水里')
  await pool.end()
})

// 守的是：采收 + 关联它的销售一起记，只有销售那条进流水、算收入。
// 红了 = 同一批果子被记成两份收入
test('AC19 · 采收 + 关联销售各一条 → 只有销售算收入', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const h = new HarvestService({ pool, today: () => '2026-03-10' })
  const l = new LedgerService({ pool, today: () => '2026-03-10' })

  const hv = await h.create({ farmId, userId, operationId: randomUUID() }, { scopeId: farmId, occurredOn: '2026-03-01', weightKg: '100.000' })
  await l.create({ farmId, userId, operationId: randomUUID() }, {
    scopeId: farmId, direction: 'income', category: 'sales', amount: '980.00',
    occurredOn: '2026-03-02', relatedHarvestId: hv.id,
  })
  const s = await l.summary(farmId)
  assert.equal(s.income, '980.00', '收入来自销售那条流水')
  assert.equal(s.entryCount, 1, '流水只有 1 条（采收不是流水）')
  await pool.end()
})

// 守的是：五种坏输入（两单位都给、都不给、未来日期、零重量、两位小数）全拒且一条不落库。
// 红了 = 库里会出现换算不出或日期在未来的采收记录
test('采收校验：斤和公斤都给 / 都不给 / 未来日期 都拒', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new HarvestService({ pool, today: () => '2026-03-10' })

  const cases: [string, Record<string, unknown>][] = [
    ['两个都给', { weightKg: '10.000', weightJin: '20.000' }],
    ['都不给', {}],
    ['未来日期', { weightKg: '10.000', occurredOn: '2026-04-01' }],
    ['零重量', { weightKg: '0.000' }],
    ['两位小数', { weightKg: '10.00' }],
  ]
  for (const [name, over] of cases) {
    await assert.rejects(
      () => svc.create({ farmId, userId, operationId: randomUUID() }, { scopeId: farmId, occurredOn: '2026-03-01', ...over }),
      (e: unknown) => e instanceof ApiError && e.code === 'VALIDATION_FAILED',
      `「${name}」应该被拒`
    )
  }
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM harvests WHERE farm_id=$1`, [farmId])
  assert.equal(n.rows[0]?.n, 0, '被拒的一条都不该落库')
  await pool.end()
})

// 守的是：采收只能挂园/片区/树，挂果实上被拒。
// 红了 = 采收记到一个会随识别记录消失的层级上，之后找不到归属
test('采收不能挂在果实上（果实不是长期实体）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new HarvestService({ pool, today: () => '2026-03-10' })
  // 造一个 fruit（要 observation_id，用假 UUID —— 数据库只校验非空）
  const fruitId = randomUUID()
  await pool.query(
    `INSERT INTO scopes (id,farm_id,kind,parent_id,label,observation_id,fruit_index)
     VALUES ($1,$2,'fruit',$2,'第 1 个',gen_random_uuid(),1)`,
    [fruitId, farmId]
  )
  await assert.rejects(
    () => svc.create({ farmId, userId, operationId: randomUUID() }, { scopeId: fruitId, occurredOn: '2026-03-01', weightKg: '1.000' }),
    (e: unknown) => e instanceof ApiError && /只能记在/.test(e.message),
    '采收挂在果实上应该被拒'
  )
  await pool.end()
})
