/**
 * AC21 的完整面：四类实体的软删/恢复 + 统一回收站 + 依存检查。
 */
import assert from 'assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { ApiError } from '../../src/plugins/errors.ts'
import { listTrash, restoreSoftDeleted, softDelete, TRASH_RETENTION_DAYS } from '../../src/shared/soft-delete.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

// 夹具场景：用户 + 园子（根 plot）+「东片区」，四类实体的软删都挂在这个片区上
async function seed(pool: Pool) {
  const userId = randomUUID(); const farmId = randomUUID(); const blockId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,label) VALUES ($1,$1,'plot','园')`, [farmId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label) VALUES ($1,$2,'block',$3,'东片区')`, [blockId, farmId, farmId])
  return { farmId, userId, blockId }
}

/** 造一个 operation 并返回 id */
// 夹具：往东片区里塞一条农事，返回 id（回收站用例的删除对象）
async function mkOp(pool: Pool, farmId: string, blockId: string): Promise<string> {
  const id = randomUUID()
  await pool.query(`INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on) VALUES ($1,$2,$3,'irrigation','2026-03-01')`, [id, farmId, blockId])
  return id
}

// 守：农事/台账/采收/任务四类软删后回收站各出现一条（摘要非空、剩余天数在保留期内），恢复一条后剩 3 条；红了 = 某类删了看不见也恢复不了
test('AC21 · 四类实体都能软删 → 回收站出现 → 恢复', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)

  // 造四类
  const opId = await mkOp(pool, farmId, blockId)
  const leId = randomUUID()
  await pool.query(`INSERT INTO ledger_entries (id,farm_id,scope_id,direction,category,amount,occurred_on) VALUES ($1,$2,$3,'expense','material',88.00,'2026-03-01')`, [leId, farmId, blockId])
  const hvId = randomUUID()
  await pool.query(`INSERT INTO harvests (id,farm_id,scope_id,occurred_on,weight_kg) VALUES ($1,$2,$3,'2026-03-01',10.000)`, [hvId, farmId, blockId])
  const tkId = randomUUID()
  await pool.query(`INSERT INTO tasks (id,farm_id,scope_id,title,due_on,status) VALUES ($1,$2,$3,'打药','2026-03-20','open')`, [tkId, farmId, blockId])

  const rows: [Parameters<typeof softDelete>[1], string][] = [
    ['operation', opId], ['ledger_entry', leId], ['harvest', hvId], ['task', tkId],
  ]
  for (const [entity, id] of rows) {
    const c = await pool.connect()
    try {
      const r = await softDelete({ farmId, userId, operationId: randomUUID() }, entity, id, 1, { client: c })
      assert.equal(r.version, 2, `${entity} 删除后版本应该是 2`)
    } finally { c.release() }
  }

  // 回收站里应该有 4 条
  const c = await pool.connect()
  const trash = await listTrash(c, farmId)
  c.release()
  assert.equal(trash.length, 4, `回收站应该有 4 条，实际 ${trash.length}`)
  // ⚠️ 摘要里**不含用户正文**（这里没写备注，验的是结构）
  for (const item of trash) {
    assert.ok(item.label.length > 0, `${item.entity} 应该有摘要`)
    assert.ok(item.daysLeft <= TRASH_RETENTION_DAYS, '剩余天数不该超过保留期')
    assert.ok(item.daysLeft >= 0)
  }

  // 恢复一条
  const c2 = await pool.connect()
  try {
    const r = await restoreSoftDeleted({ farmId, userId, operationId: randomUUID() }, 'operation', opId, 2, { client: c2 })
    assert.equal(r.version, 3)
  } finally { c2.release() }

  const c3 = await pool.connect()
  const trash2 = await listTrash(c3, farmId)
  c3.release()
  assert.equal(trash2.length, 3, '恢复一条后回收站应该剩 3 条')
  await pool.end()
})

// 守：软删后 deleted_at IS NULL 的查询排除它、不带条件的查询还能看到；红了 = 回收站要么漏数据要么正常列表还在显示已删的
test('AC21 · 删除后普通读排除、回收站仍可见', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const opId = await mkOp(pool, farmId, blockId)
  const c = await pool.connect()
  try {
    await softDelete({ farmId, userId, operationId: randomUUID() }, 'operation', opId, 1, { client: c })
  } finally { c.release() }

  const live = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE farm_id=$1 AND deleted_at IS NULL`, [farmId])
  assert.equal(live.rows[0]?.n, 0, '普通读应该排除已删')
  const all = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE farm_id=$1`, [farmId])
  assert.equal(all.rows[0]?.n, 1, '回收站里还在')
  await pool.end()
})

// 守：片区下面有活树时抛 HAS_DEPENDENTS，库里该片区没被标删；红了 = 删片区把子节点变孤儿
test('AC21 · 有依存时删除被拒（HAS_DEPENDENTS），且不落任何改动', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  // 片区下面建一株树
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label) VALUES ($1,$2,'tree',$3,'第 01 株')`, [randomUUID(), farmId, blockId])

  const c = await pool.connect()
  try {
    await assert.rejects(
      () =>
        softDelete({ farmId, userId, operationId: randomUUID() }, 'scope', blockId, 1, {
          client: c,
          // ⚠️ 依存检查：片区下面还有活着的树
          checkDependents: async (cl, f, id) => {
            const r = await cl.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM scopes WHERE farm_id=$1 AND parent_id=$2 AND deleted_at IS NULL`, [f, id]
            )
            return (r.rows[0]?.n ?? 0) > 0 ? '先把下面的树处理掉' : null
          },
        }),
      (e: unknown) => e instanceof ApiError && e.code === 'HAS_DEPENDENTS',
      '有存活的子节点时必须拒删'
    )
  } finally { c.release() }

  // SQL 回读：片区没被删
  const r = await pool.query<{ deleted: boolean }>(`SELECT (deleted_at IS NOT NULL) AS deleted FROM scopes WHERE id=$1`, [blockId])
  assert.equal(r.rows[0]?.deleted, false, '被拒的删除不该留下任何改动')
  await pool.end()
})

// 守：软删后再拿旧 version 恢复抛 VERSION_CONFLICT + currentVersion=2；红了 = 回收站绕过乐观锁，恢复时覆盖别人的改动
test('AC12 · 回收站操作也走乐观锁：过期版本 → VERSION_CONFLICT + currentVersion', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const opId = await mkOp(pool, farmId, blockId)
  const c = await pool.connect()
  try {
    await softDelete({ farmId, userId, operationId: randomUUID() }, 'operation', opId, 1, { client: c })
    await assert.rejects(
      () => restoreSoftDeleted({ farmId, userId, operationId: randomUUID() }, 'operation', opId, 1, { client: c }),
      (e: unknown) => {
        assert.ok(e instanceof ApiError)
        assert.equal(e.code, 'VERSION_CONFLICT')
        assert.equal((e.details as { currentVersion: number }).currentVersion, 2, '冲突要带服务器最新版本')
        return true
      }
    )
  } finally { c.release() }
  await pool.end()
})

// 守：同 operationId 重放软删第二次是 duplicate 且 version 只涨一次（库里停在 2）；红了 = 重试把版本推高，别的设备全冲突
test('AC21 · 幂等：同一个 operationId 删两次 → 第二次 duplicate，版本不涨', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const opId = await mkOp(pool, farmId, blockId)
  const opKey = randomUUID()
  const c = await pool.connect()
  try {
    const a = await softDelete({ farmId, userId, operationId: opKey }, 'operation', opId, 1, { client: c })
    const b = await softDelete({ farmId, userId, operationId: opKey }, 'operation', opId, 1, { client: c })
    assert.equal(a.duplicate, false)
    assert.equal(b.duplicate, true, '同 operationId 重放应该 duplicate')
    assert.equal(b.version, a.version, '重放不该再涨版本')
  } finally { c.release() }
  const r = await pool.query<{ version: number }>(`SELECT version FROM operations WHERE id=$1`, [opId])
  assert.equal(r.rows[0]?.version, 2, '版本只涨一次')
  await pool.end()
})
