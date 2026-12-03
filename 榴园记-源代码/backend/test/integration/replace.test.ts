/**
 * 「修改」的完整面：三类实体 + 乐观锁 + 已删记录不能改。
 * ⚠️ 这是 M1 放行条件里「修改」那半边的证据。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { HarvestService } from '../../src/modules/harvests/service.ts'
import { LedgerService } from '../../src/modules/ledger/service.ts'
import { TasksService } from '../../src/modules/tasks/service.ts'
import { ApiError } from '../../src/plugins/errors.ts'
import { softDelete } from '../../src/shared/soft-delete.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

// 夹具场景：用户 + 园子 + 根 plot（收支/采收/任务三类实体都挂在这个 plot 上）
async function seed(pool: Pool) {
  const userId = randomUUID(); const farmId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,label) VALUES ($1,$1,'plot','园')`, [farmId])
  return { farmId, userId }
}

// 每次写操作都要一个新的 operationId —— 复用同一个会被幂等挡成 duplicate，测不到"改"
const mkCtx = (farmId: string, userId: string) => ({ farmId, userId, operationId: randomUUID() })

// 守：replace 后库里金额/日期是新的、version 涨到 2、summary 立刻反映；红了 = 改了没落库或汇总还读旧值
test('收支：改金额 88.00 → 99.50，version 1→2；汇总跟着变', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new LedgerService({ pool, today: () => '2026-03-10' })
  const c = await svc.create(mkCtx(farmId, userId), { scopeId: farmId, direction: 'expense', category: 'material', amount: '88.00', occurredOn: '2026-03-01' })

  const r = await svc.replace(mkCtx(farmId, userId), c.id, 1, { scopeId: farmId, direction: 'expense', category: 'material', amount: '99.50', occurredOn: '2026-03-02' })
  assert.equal(r.version, 2)
  const db = await pool.query<{ a: string; d: string }>(`SELECT amount::text AS a, to_char(occurred_on,'YYYY-MM-DD') AS d FROM ledger_entries WHERE id=$1`, [c.id])
  assert.equal(db.rows[0]?.a, '99.50')
  assert.equal(db.rows[0]?.d, '2026-03-02')
  const sum = await svc.summary(farmId)
  assert.equal(sum.expense, '99.50', '汇总要跟着变')
  await pool.end()
})

// 守：拿旧 version 再改抛 VERSION_CONFLICT 且带 currentVersion=2、原金额不动；红了 = 后写的静默覆盖先写的
test('收支：过期版本 → VERSION_CONFLICT + currentVersion；原记录不变', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new LedgerService({ pool, today: () => '2026-03-10' })
  const c = await svc.create(mkCtx(farmId, userId), { scopeId: farmId, direction: 'expense', category: 'material', amount: '88.00', occurredOn: '2026-03-01' })
  await svc.replace(mkCtx(farmId, userId), c.id, 1, { scopeId: farmId, direction: 'expense', category: 'material', amount: '99.50', occurredOn: '2026-03-01' })

  await assert.rejects(
    () => svc.replace(mkCtx(farmId, userId), c.id, 1, { scopeId: farmId, direction: 'expense', category: 'material', amount: '1.00', occurredOn: '2026-03-01' }),
    (e: unknown) => {
      assert.ok(e instanceof ApiError)
      assert.equal(e.code, 'VERSION_CONFLICT')
      assert.equal((e.details as { currentVersion: number }).currentVersion, 2)
      return true
    }
  )
  const db = await pool.query<{ a: string }>(`SELECT amount::text AS a FROM ledger_entries WHERE id=$1`, [c.id])
  assert.equal(db.rows[0]?.a, '99.50', '过期的改动不能覆盖')
  await pool.end()
})

// 守：replace 走 weightJin 时按十进制精确换算出 15.000 kg；红了 = 斤/公斤换算漂了，产量对不上
test('采收：改用斤改重量，20 斤 → 30 斤 = 15.000 kg', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new HarvestService({ pool, today: () => '2026-03-10' })
  const c = await svc.create(mkCtx(farmId, userId), { scopeId: farmId, occurredOn: '2026-03-01', weightJin: '20.000' })
  const r = await svc.replace(mkCtx(farmId, userId), c.id, 1, { scopeId: farmId, occurredOn: '2026-03-01', weightJin: '30.000' })
  assert.equal(r.weightKg, '15.000', `30 斤 = 15 kg，实际 ${r.weightKg}`)
  const db = await pool.query<{ w: string }>(`SELECT weight_kg::text AS w FROM harvests WHERE id=$1`, [c.id])
  assert.equal(db.rows[0]?.w, '15.000')
  await pool.end()
})

// 守：replace 只改标题/截止日，status 仍是 done、completedAt 不被清；红了 = 改个名字把"已完成"改回未完成
test('任务：改标题和截止日，**状态不变**（改状态要另走 setStatus）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new TasksService({ pool, today: () => '2026-03-10' })
  const c = await svc.create(mkCtx(farmId, userId), { scopeId: farmId, title: '打药', dueOn: '2026-03-20' })
  await svc.setStatus(mkCtx(farmId, userId), c.id, 1, 'done')
  const r = await svc.replace(mkCtx(farmId, userId), c.id, 2, { scopeId: farmId, title: '改过的标题', dueOn: '2026-03-25' })
  assert.equal(r.version, 3)
  const row = (await svc.get(farmId, c.id))!
  assert.equal(row.title, '改过的标题')
  assert.equal(row.dueOn, '2026-03-25')
  // ⚠️ 状态和 completedAt 不该被 replace 动到
  assert.equal(row.status, 'done', 'replace 不该改状态')
  assert.ok(row.completedAt, 'completedAt 也不该被清掉')
  await pool.end()
})

// 守：软删的记录再改抛 NOT_FOUND 且 hint 指向回收站；红了 = 用错码（VERSION_CONFLICT）让客户端给不出正确提示
test('已删的记录不能改（NOT_FOUND，提示去回收站）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new LedgerService({ pool, today: () => '2026-03-10' })
  const c = await svc.create(mkCtx(farmId, userId), { scopeId: farmId, direction: 'expense', category: 'material', amount: '88.00', occurredOn: '2026-03-01' })
  const client = await pool.connect()
  try {
    await softDelete(mkCtx(farmId, userId), 'ledger_entry', c.id, 1, { client })
  } finally { client.release() }

  await assert.rejects(
    () => svc.replace(mkCtx(farmId, userId), c.id, 2, { scopeId: farmId, direction: 'expense', category: 'material', amount: '1.00', occurredOn: '2026-03-01' }),
    (e: unknown) => {
      assert.ok(e instanceof ApiError)
      // ⚠️ 是 NOT_FOUND 不是 VERSION_CONFLICT —— 客户端据此提示"去回收站恢复"
      assert.equal(e.code, 'NOT_FOUND')
      assert.ok(/回收站/.test(e.hint), `提示该指到回收站，实际：${e.hint}`)
      return true
    }
  )
  await pool.end()
})
