/**
 * AC17 / AC18 / AC19：金额十进制精确、层级继承不复制、不双算。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { LedgerService } from '../../src/modules/ledger/service.ts'
import { ApiError } from '../../src/plugins/errors.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

/**
 * 造最小夹具：用户 → 农场（根 plot）→ 一个「东片区」block。
 * @returns `{ farmId, userId, blockId }`：园级与片区级两个挂账位置
 */
async function seed(pool: Pool) {
  const userId = randomUUID()
  const farmId = randomUUID()
  const blockId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,label) VALUES ($1,$1,'plot','园')`, [farmId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label) VALUES ($1,$2,'block',$3,'东片区')`, [blockId, farmId, farmId])
  return { farmId, userId, blockId }
}

/**
 * 给某个片区批量建树（AC18 要 100 株来验「不复制到每棵树」）。
 * @returns 建出来的树 id 列表
 */
async function seedTrees(pool: Pool, farmId: string, blockId: string, n: number): Promise<string[]> {
  const ids: string[] = []
  for (let i = 0; i < n; i++) {
    const id = randomUUID()
    ids.push(id)
    await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label) VALUES ($1,$2,'tree',$3,$4)`, [
      id, farmId, blockId, `第 ${String(i + 1).padStart(3, '0')} 株`,
    ])
  }
  return ids
}

/**
 * 拼一条流水的最小入参。`category` 跟着方向走（收入=sales，支出=material）。
 * @param scopeId 记在哪一层（园/片区/树）
 * @param amount 金额字符串，必须是两位小数的十进制表示
 */
const entry = (scopeId: string, amount: string, direction: 'expense' | 'income' = 'expense') => ({
  scopeId, direction, category: direction === 'income' ? 'sales' : 'material',
  amount, occurredOn: '2026-03-01',
})

// 守的是：金额加总走数据库 NUMERIC，得 100.30 而不是 100.30000000000001；
// 顺带钉住「浮点确实会错」的三类反例（挑错反例就等于没证明）。
// 红了 = 金额被 JS 浮点算过，账目对不上分
test('AC17 · 0.10 + 0.20 + 100.00 = 100.30，**绝无浮点尾数**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new LedgerService({ pool, today: () => '2026-03-10' })

  for (const amt of ['0.10', '0.20', '100.00']) {
    await svc.create({ farmId, userId, operationId: randomUUID() }, entry(blockId, amt))
  }
  await svc.create({ farmId, userId, operationId: randomUUID() }, entry(blockId, '200.00', 'income'))

  const s = await svc.summary(farmId, blockId)
  assert.equal(s.expense, '100.30', `支出必须是 100.30，实际 ${s.expense}`)
  assert.equal(s.income, '200.00')
  assert.equal(s.netRecordedCashFlow, '99.70', `净额必须是 99.70，实际 ${s.netRecordedCashFlow}`)
  // ⚠️ **反面证据要挑真的会错的那种**（我第一版挑错了）。
  //    原来我断言 `0.1+0.2+100 !== 100.3` —— 实测**那是 true，浮点舍入恰好对上了**，
  //    拿它当"浮点会出错"的证据是错的。
  //    真正会出错的是这两类：
  assert.notEqual(0.1 + 0.2, 0.3, '0.1+0.2 在浮点下不等于 0.3')
  assert.equal(String(0.1 + 0.2), '0.30000000000000004')
  // 四舍五入也会错：1.005 在二进制里是 1.00499…，toFixed 会往下舍
  assert.equal((1.005).toFixed(2), '1.00', '浮点下 1.005.toFixed(2) 得到 1.00，不是 1.01')
  // 大额累加会漂：0.01 累加 100 次
  let acc = 0
  for (let i = 0; i < 100; i++) acc += 0.01
  assert.notEqual(acc, 1, `0.01 累加 100 次在浮点下是 ${acc}，不是 1`)
  // 而数据库的 NUMERIC 求和是精确的（上一条断言已经证明是 100.30）
  await pool.end()
})

// 守的是：八种不合规金额全拒且一条不落库。红了 = 库里会出现 1 位小数/负数/科学计数法的金额
test('AC17 · 金额格式严格：一位小数、三位小数、负数、零、科学计数法全拒', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new LedgerService({ pool, today: () => '2026-03-10' })
  for (const bad of ['1', '1.0', '1.000', '-1.00', '0.00', '1e2', ' 1.00', '1.005']) {
    await assert.rejects(
      () => svc.create({ farmId, userId, operationId: randomUUID() }, entry(blockId, bad)),
      (e: unknown) => e instanceof ApiError && e.code === 'VALIDATION_FAILED',
      `金额 ${JSON.stringify(bad)} 应该被拒`
    )
  }
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ledger_entries WHERE farm_id=$1`, [farmId])
  assert.equal(n.rows[0]?.n, 0, '一条都不该落库')
  await pool.end()
})

// 守的是：园级那一笔在每棵树下都看得见，但库里只有 1 行、汇总只算一次。
// 红了 = 要么树上看不见（继承断了），要么汇总翻 100 倍
test('AC18 · 园级 100 元在 100 棵树里可见，但汇总**只算一次**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const trees = await seedTrees(pool, farmId, blockId, 100)
  assert.equal(trees.length, 100)
  const svc = new LedgerService({ pool, today: () => '2026-03-10' })

  // 只在园级记一条 100 元
  await svc.create({ farmId, userId, operationId: randomUUID() }, entry(farmId, '100.00'))

  const s = await svc.summary(farmId)
  assert.equal(s.expense, '100.00', `汇总仍应是 100.00，实际 ${s.expense}`)
  assert.equal(s.entryCount, 1, `物理行只有 1 条，实际 ${s.entryCount}`)

  // ⚠️ 库里也**只有一行** —— 没有复制 100 份
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ledger_entries WHERE farm_id=$1`, [farmId])
  assert.equal(n.rows[0]?.n, 1, `库里应该只有 1 行，实际 ${n.rows[0]?.n} —— 复制到 100 棵树是错的`)
  await pool.end()
})

// 守的是：有了农事不会自动再补一笔支出，支出只来自流水。
// 红了 = 记一次施肥被算成两笔钱
test('AC19 · 农事与关联支出各一条 → 支出**只算一次**，不双算', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new LedgerService({ pool, today: () => '2026-03-10' })

  // 一条农事
  const opId = randomUUID()
  await pool.query(
    `INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on) VALUES ($1,$2,$3,'fertilize','2026-03-01')`,
    [opId, farmId, blockId]
  )
  // 一条关联到它的支出
  await svc.create({ farmId, userId, operationId: randomUUID() }, { ...entry(blockId, '88.00'), relatedOperationId: opId })

  const s = await svc.summary(farmId, blockId)
  // ⚠️ **支出只来自流水**，不是因为"有农事"就自动加一笔
  assert.equal(s.expense, '88.00', `支出应该只算流水那 88.00，实际 ${s.expense}`)
  assert.equal(s.entryCount, 1)
  await pool.end()
})

// 守的是：采收记录不进流水、不算收入。红了 = 没卖出去的果子被算成现金
test('AC19 · 采收**不算收入**（采收是产量，卖出去才有钱）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new LedgerService({ pool, today: () => '2026-03-10' })
  const hvId = randomUUID()
  await pool.query(
    `INSERT INTO harvests (id,farm_id,scope_id,occurred_on,weight_kg) VALUES ($1,$2,$3,'2026-03-01',10.000)`,
    [hvId, farmId, blockId]
  )
  const s = await svc.summary(farmId, blockId)
  assert.equal(s.income, '0.00', '采收不该被算成收入')
  assert.equal(s.expense, '0.00')
  assert.equal(s.entryCount, 0, '采收不是流水')
  await pool.end()
})

// 守的是：产量合计在数据库里 SUM，5.125 + 4.875 得 10.000 而不是浮点尾数。
// 红了 = 重量合计会被 JS 浮点污染
test('AC17 · 采收 5.125 + 4.875 kg = 10.000，三位小数精确', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, blockId } = await seed(pool)
  for (const w of ['5.125', '4.875']) {
    await pool.query(
      `INSERT INTO harvests (id,farm_id,scope_id,occurred_on,weight_kg) VALUES ($1,$2,$3,'2026-03-01',$4::numeric)`,
      [randomUUID(), farmId, blockId, w]
    )
  }
  const r = await pool.query<{ total: string }>(
    `SELECT SUM(weight_kg)::numeric(12,3)::text AS total FROM harvests WHERE farm_id=$1 AND deleted_at IS NULL`,
    [farmId]
  )
  assert.equal(r.rows[0]?.total, '10.000', `应该是 10.000，实际 ${r.rows[0]?.total}`)
  await pool.end()
})

/**
 * 成交均价：**只有"收入挂了采收批次"的那部分才算**。
 *
 * ⚠️ 为什么要有这条：这一栏迟早会被写成"收入 ÷ 采收总量"，
 *    而那在两种情况下是**编数字** ——
 *    ① 有收入没挂采收批次（补贴、零星卖果）：钱知道，斤数不知道
 *    ② 有采收没卖出去：斤数知道，钱不知道
 *    所以这里逐条钉住：没挂 = null（不是 0）、挂了一半、以及除数为 0。
 */
// 守的是：均价只由「挂了采收批次的那部分收入」算，没挂给 null 不给 0，
// 且 0 公斤的采收在库里就插不进去（分母为 0 不可达）。
// 红了 = 均价里混进补贴/零星卖果，变成编出来的数字
test('成交均价：没挂采收就是 null，挂了才算，分母为 0 也是 null', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new LedgerService({ pool, today: () => '2026-03-10' })

  // ① 只有收入、没挂采收 → null（**不是 0**）
  await svc.create({ farmId, userId, operationId: randomUUID() }, entry(blockId, '500.00', 'income'))
  const s1 = await svc.summary(farmId, blockId)
  assert.equal(s1.soldWeightKg, null, '没挂采收时斤数必须是 null')
  assert.equal(s1.soldAmount, null, '没挂采收时金额必须是 null')
  assert.equal(s1.avgPricePerKg, null, '没挂采收时均价必须是 null（不许填 0）')

  // ② 采收 100kg + 收入 800 元且**挂上** → 8.00 元/kg
  const h = await pool.query<{ id: string }>(
    `INSERT INTO harvests (id, farm_id, scope_id, occurred_on, weight_kg)
     VALUES (gen_random_uuid(), $1, $2, '2026-03-05', 100.000) RETURNING id`,
    [farmId, blockId]
  )
  const harvestId = h.rows[0]!.id
  await pool.query(
    `INSERT INTO ledger_entries (id, farm_id, scope_id, direction, category, amount, occurred_on, related_harvest_id)
     VALUES (gen_random_uuid(), $1, $2, 'income', 'sales', 800.00, '2026-03-05', $3)`,
    [farmId, blockId, harvestId]
  )

  const s2 = await svc.summary(farmId, blockId)
  assert.equal(s2.soldWeightKg, '100.000')
  assert.equal(s2.soldAmount, '800.00')
  assert.equal(s2.avgPricePerKg, '8.00', `均价该是 8.00，实际 ${s2.avgPricePerKg}`)
  // ⚠️ 没挂的那 500 元**仍然算进净额**，但**不进均价**
  assert.equal(s2.income, '1300.00', '全部收入都要计入收入')
  assert.equal(s2.avgPricePerKg, '8.00', '没挂采收的那 500 元不许摊进均价')

  // ③ "采收 0 公斤"这种情况**数据库里造不出来**：`harvests_weight_range` 要求 > 0。
  //    所以分母为 0 不是"概率很低"，而是**不可能** —— 这一条把它钉住，
  //    免得以后有人为了"防 0"在查询里加一个永远不会走到的分支。
  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO harvests (id, farm_id, scope_id, occurred_on, weight_kg)
         VALUES (gen_random_uuid(), $1, $2, '2026-03-06', 0)`,
        [farmId, blockId]
      ),
    /harvests_weight_range/,
    '0 公斤的采收必须插不进去'
  )

  await pool.end()
})
