/**
 * AC09 / AC10 / AC11 / AC30 的真库测试：写入口、幂等、水位单调。
 *
 * ⚠️ 这些都是**并发/崩溃相关**的保证，mock 测不出来 ——
 *    必须真数据库真事务。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { ApiError } from '../../src/plugins/errors.ts'
import { runMutation } from '../../src/shared/mutation.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

/** 造一个 farm（含 root plot）。返回 farmId / userId */
// 夹具场景：一个用户 + 一个带根 plot 的园子（每个用例都从干净的园子起，避免 change_seq 互相干扰）
async function seedFarm(pool: Pool): Promise<{ farmId: string; userId: string }> {
  const userId = randomUUID()
  const farmId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at)
     VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,label) VALUES ($1,$1,'plot','测试园')`, [farmId])
  return { farmId, userId }
}

// 守：同 operationId 连打 100 次，operations/change_log/mutation_receipts 各恰好 1 条；红了 = 重发就多记一笔农事
test('AC10 · 同一个 operationId 重放 100 次 → 业务行只有 1 条，且是 duplicate', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seedFarm(pool)
  const ctx = { farmId, userId, operationId: randomUUID() }
  const entityId = randomUUID()
  const payload = { kind: 'irrigation', occurredOn: '2026-03-01' }

  let first = true
  for (let i = 0; i < 100; i++) {
    const c = await pool.connect()
    try {
      const r = await runMutation(c, ctx, {
        entityType: 'operation',
        entityId,
        payload,
        version: 1,
        op: 'create',
        changedFields: ['kind', 'occurredOn'],
        apply: async (client) => {
          await client.query(
            `INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on) VALUES ($1,$2,$3,$4,$5)`,
            [entityId, farmId, farmId, 'irrigation', '2026-03-01']
          )
          return { kind: 'irrigation' }
        },
      })
      assert.equal(r.ok, true)
      if (first) { assert.equal(r.ok && r.duplicate, false, '第一次不该标 duplicate'); first = false }
      else assert.equal(r.ok && r.duplicate, true, `第 ${i + 1} 次应该标 duplicate`)
    } finally { c.release() }
  }

  // SQL 回读
  const ops = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE id=$1`, [entityId])
  assert.equal(ops.rows[0]?.n, 1, '业务行必须恰好 1 条')
  const logs = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM change_log WHERE entity_id=$1`, [entityId])
  assert.equal(logs.rows[0]?.n, 1, 'change_log 必须恰好 1 条')
  const rec = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM mutation_receipts WHERE entity_id=$1`, [entityId])
  assert.equal(rec.rows[0]?.n, 1, '回执必须恰好 1 条')
  await pool.end()
})

// 守：同 operationId 换内容抛 IDEMPOTENCY_CONFLICT 且原行不被改；红了 = 客户端把旧回执复用成新写入，数据被偷改
test('AC11 · 同 operationId 换 payload → IDEMPOTENCY_CONFLICT，原记录不被改', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seedFarm(pool)
  const ctx = { farmId, userId, operationId: randomUUID() }
  const entityId = randomUUID()

  const c1 = await pool.connect()
  const r1 = await runMutation(c1, ctx, {
    entityType: 'operation', entityId, payload: { kind: 'irrigation' }, version: 1, op: 'create', changedFields: ['kind'],
    apply: async (client) => {
      await client.query(`INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on) VALUES ($1,$2,$3,'irrigation','2026-03-01')`, [entityId, farmId, farmId])
      return {}
    },
  })
  c1.release()
  assert.equal(r1.ok, true)

  // 换个 payload 再用同一个 operationId
  const c2 = await pool.connect()
  // ⚠️ 幂等冲突是**抛 ApiError**（跟版本冲突一套机制），不是返回值 ——
  //    原来这里是两套机制，实测 AC12 的并发测试因此走不到分支
  await assert.rejects(
    () =>
      runMutation(c2, ctx, {
        entityType: 'operation', entityId, payload: { kind: 'spray' }, version: 1, op: 'create', changedFields: ['kind'],
        apply: async (client) => {
          await client.query(`UPDATE operations SET kind='spray' WHERE id=$1`, [entityId])
          return {}
        },
      }),
    (e: unknown) => e instanceof ApiError && e.code === 'IDEMPOTENCY_CONFLICT',
    '同 operationId 换 payload 应该抛 IDEMPOTENCY_CONFLICT'
  )
  c2.release()

  // SQL 回读：原记录没被改
  const o = await pool.query<{ kind: string }>(`SELECT kind FROM operations WHERE id=$1`, [entityId])
  assert.equal(o.rows[0]?.kind, 'irrigation', '原记录不该被改')
  await pool.end()
})

// 守：20 个并发事务取到的 change_seq 恰好是 1..20（不重不乱），farms.change_seq 收在 20；红了 = 增量同步会漏或重
test('AC30 · 提交水位严格单调（并发 20 个事务，序号不重不乱）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 25 })
  const { farmId, userId } = await seedFarm(pool)

  // ⚠️ 并发起 20 个独立事务，每个取一次号
  const ids = Array.from({ length: 20 }, () => randomUUID())
  const results = await Promise.all(
    ids.map(async (id) => {
      const c = await pool.connect()
      try {
        return await runMutation(c, { farmId, userId, operationId: randomUUID() }, {
          entityType: 'operation', entityId: id, payload: { id }, version: 1, op: 'create', changedFields: ['kind'],
          apply: async (client) => {
            await client.query(`INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on) VALUES ($1,$2,$3,'irrigation','2026-03-01')`, [id, farmId, farmId])
            return {}
          },
        })
      } finally { c.release() }
    })
  )

  const seqs = results.filter((r) => r.ok).map((r) => (r.ok ? r.changeSequence : 0)).sort((a, b) => a - b)
  assert.equal(seqs.length, 20, `20 个都该成功，实际 ${seqs.length}`)
  // ⚠️ 严格单调且不重复 —— 这是"增量同步不漏不重"的前提
  assert.deepEqual(seqs, Array.from({ length: 20 }, (_, i) => i + 1), `序号应该是 1..20，实际 ${seqs.join(',')}`)

  const f = await pool.query<{ change_seq: string }>(`SELECT change_seq FROM farms WHERE id=$1`, [farmId])
  assert.equal(Number(f.rows[0]?.change_seq), 20)
  await pool.end()
})
