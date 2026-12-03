/**
 * AC22：任务状态、completedAt 一致性、不自动生成重复农事、重复回执。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { TasksService } from '../../src/modules/tasks/service.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

// 夹具场景：一个用户 + 一个园子 + 根 plot（任务都挂在这个 plot 上，scopeId=farmId）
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

// 守：四个状态来回切，completed_at 只在 done 时有值（转回 open 要清空）；红了 = 界面显示"已完成"但库里没有完成时间
test('AC22 · open → done → open → cancelled，completedAt 始终与 status 一致', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new TasksService({ pool, today: () => '2026-03-10' })

  const c = await svc.create({ farmId, userId, operationId: randomUUID() }, {
    scopeId: farmId, title: '打药', dueOn: '2026-03-20',
  })
  const id = c.id
  let row = (await svc.get(farmId, id))!
  assert.equal(row.status, 'open')
  assert.equal(row.completedAt, null, 'open 不该有 completedAt')

  // → done
  await svc.setStatus({ farmId, userId, operationId: randomUUID() }, id, 1, 'done')
  row = (await svc.get(farmId, id))!
  assert.equal(row.status, 'done')
  assert.ok(row.completedAt, 'done 必须有 completedAt')

  // → open（重新打开）
  await svc.setStatus({ farmId, userId, operationId: randomUUID() }, id, 2, 'open')
  row = (await svc.get(farmId, id))!
  assert.equal(row.status, 'open')
  assert.equal(row.completedAt, null, '转回 open 必须清掉 completedAt')

  // → cancelled
  await svc.setStatus({ farmId, userId, operationId: randomUUID() }, id, 3, 'cancelled')
  row = (await svc.get(farmId, id))!
  assert.equal(row.status, 'cancelled')
  assert.equal(row.completedAt, null, 'cancelled 不该有 completedAt')

  // SQL 回读：数据库层的约束也确认了一遍
  const db = await pool.query<{ ok: boolean }>(
    `SELECT ((status='done') = (completed_at IS NOT NULL)) AS ok FROM tasks WHERE id=$1`, [id]
  )
  assert.equal(db.rows[0]?.ok, true)
  await pool.end()
})

// 守：把任务标 done 不会往 operations 插行；红了 = 同一件事在台账里被算两次
test('AC22 · 完成任务**不自动生成农事**（否则统计双算）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new TasksService({ pool, today: () => '2026-03-10' })
  const c = await svc.create({ farmId, userId, operationId: randomUUID() }, { scopeId: farmId, title: '施肥', dueOn: '2026-03-20' })
  await svc.setStatus({ farmId, userId, operationId: randomUUID() }, c.id, 1, 'done')

  // ⚠️ 关键断言：operations 表**一条都不该多出来**
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE farm_id=$1`, [farmId])
  assert.equal(n.rows[0]?.n, 0, `完成任务不该自动生成农事，实际多了 ${n.rows[0]?.n} 条`)
  await pool.end()
})

// 守：同 operationId 重放状态变更返回 duplicate 且 version 不涨（只涨一次）；红了 = 弱网重发把版本推高，别的设备全冲突
test('AC22 · 重复回执：同 operationId 再调一次状态变更 → duplicate，版本不涨', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new TasksService({ pool, today: () => '2026-03-10' })
  const c = await svc.create({ farmId, userId, operationId: randomUUID() }, { scopeId: farmId, title: '修剪', dueOn: '2026-03-20' })

  const opId = randomUUID()
  const first = await svc.setStatus({ farmId, userId, operationId: opId }, c.id, 1, 'done')
  const again = await svc.setStatus({ farmId, userId, operationId: opId }, c.id, 1, 'done')
  assert.equal(first.duplicate, false)
  assert.equal(again.duplicate, true, '同 operationId 应该标 duplicate')
  assert.equal(again.version, first.version, '重放不该再涨版本')

  const db = await pool.query<{ version: number }>(`SELECT version FROM tasks WHERE id=$1`, [c.id])
  assert.equal(db.rows[0]?.version, 2, `版本应该只涨一次，实际 ${db.rows[0]?.version}`)
  await pool.end()
})

// 守：词表外状态抛「不认识的状态」，过期 expectedVersion 抛 VERSION_CONFLICT；红了 = 乱写状态能进库或后写的悄悄覆盖先写的
test('AC22 · 非法状态被拒；版本的乐观锁生效', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new TasksService({ pool, today: () => '2026-03-10' })
  const c = await svc.create({ farmId, userId, operationId: randomUUID() }, { scopeId: farmId, title: '套袋', dueOn: '2026-03-20' })

  await assert.rejects(
    () => svc.setStatus({ farmId, userId, operationId: randomUUID() }, c.id, 1, '乱写' as never),
    /不认识的状态/
  )
  await svc.setStatus({ farmId, userId, operationId: randomUUID() }, c.id, 1, 'done')
  await assert.rejects(
    () => svc.setStatus({ farmId, userId, operationId: randomUUID() }, c.id, 1, 'cancelled'),
    (e: unknown) => (e as { code?: string }).code === 'VERSION_CONFLICT'
  )
  await pool.end()
})

// 守：3 个任务全 done 之后 operations 仍是 0 条；红了 = 台账/统计把"计划"当成"干过的活"
test('AC22 · 统计口径：task 不算已完成农事', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new TasksService({ pool, today: () => '2026-03-10' })
  // 建 3 个任务，全标成 done
  for (let i = 0; i < 3; i++) {
    const c = await svc.create({ farmId, userId, operationId: randomUUID() }, { scopeId: farmId, title: `任务${i}`, dueOn: '2026-03-20' })
    await svc.setStatus({ farmId, userId, operationId: randomUUID() }, c.id, 1, 'done')
  }
  // ⚠️ 农事表仍然是 0 —— 任务的"完成"不是农事记录
  const op = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE farm_id=$1`, [farmId])
  assert.equal(op.rows[0]?.n, 0, 'task 不该出现在 operations 里')
  const tk = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM tasks WHERE farm_id=$1 AND status='done'`, [farmId])
  assert.equal(tk.rows[0]?.n, 3)
  await pool.end()
})
