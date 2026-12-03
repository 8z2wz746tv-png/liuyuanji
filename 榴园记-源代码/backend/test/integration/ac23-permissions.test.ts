/**
 * AC23：**数据库层**挡住越权写，不是靠 UI 不提供按钮。
 *
 * 验收原文：
 *   > 尝试直接更新 revision/receipt，或插跨 farm 关联
 *   > → 普通 API DB 角色无权限/约束拒绝；不是只靠 UI 不提供按钮
 *
 * ⚠️ 这里连的是 **shiliu_app（应用角色）**，不是 shiliu（超级用户）。
 *    用超级用户测权限等于没测 —— 超级用户什么都过得去。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

const APP_URL = process.env.DATABASE_URL_TEST ?? ''      // shiliu_app
const SUPER_URL = process.env.DATABASE_URL_SUPER ?? ''   // shiliu（建夹具用）

/**
 * 造最小夹具：用户 → 农场（同时是根 plot 的 id）。
 * @param pool 必须是**超级用户**那条池 —— 应用角色连建用户都没权限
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

// 守的是：应用角色对回执/变更日志/迁移表只有读和插入，改删一律 permission denied。
// 红了 = 业务进程能篡改「这次操作发生过」的证据
test('AC23 · 应用角色**不能改也不能删** mutation_receipts / change_log', async (t) => {
  if (!APP_URL || !SUPER_URL) { t.skip('需要 DATABASE_URL_TEST 和 DATABASE_URL_SUPER'); return }
  const app = new Pool({ connectionString: APP_URL, max: 4 })
  const sup = new Pool({ connectionString: SUPER_URL, max: 4 })
  const { farmId, userId } = await seed(sup)
  const opId = randomUUID()
  const entityId = randomUUID()
  await sup.query(
    `INSERT INTO mutation_receipts (farm_id,operation_id,user_id,request_hash) VALUES ($1,$2,$3,'h')`,
    [farmId, opId, userId]
  )
  await sup.query(
    `INSERT INTO change_log (farm_id,seq,entity_type,entity_id,version,op,sync_epoch)
     SELECT $1, next_change_seq($1), 'operation', $2, 1, 'create', sync_epoch FROM farms WHERE id=$1`,
    [farmId, entityId]
  )

  // ① 改回执
  await assert.rejects(
    () => app.query(`UPDATE mutation_receipts SET request_hash='tampered' WHERE farm_id=$1`, [farmId]),
    /permission denied/i,
    '应用角色不该能改回执 —— 改了等于篡改"这次操作发生过"的证据'
  )
  // ② 删回执
  await assert.rejects(() => app.query(`DELETE FROM mutation_receipts WHERE farm_id=$1`, [farmId]), /permission denied/i)
  // ③ 改变更日志
  await assert.rejects(() => app.query(`UPDATE change_log SET version=99 WHERE farm_id=$1`, [farmId]), /permission denied/i)
  await assert.rejects(() => app.query(`DELETE FROM change_log WHERE farm_id=$1`, [farmId]), /permission denied/i)
  // ④ 应用角色不能改迁移表
  await assert.rejects(() => app.query(`UPDATE schema_migrations SET version=99`), /permission denied/i)

  // SQL 回读：值没变
  const r = await sup.query<{ request_hash: string }>(
    `SELECT request_hash FROM mutation_receipts WHERE farm_id=$1 AND operation_id=$2`, [farmId, opId]
  )
  assert.equal(r.rows[0]?.request_hash, 'h', '回执内容必须原样')
  await app.end(); await sup.end()
})

// 守的是：版本不变或变小都被拒，只有递增能过。红了 = 并发写能互相覆盖，乐观锁形同虚设
test('AC23 · version 必须严格递增（乐观锁不能被绕过）', async (t) => {
  if (!APP_URL || !SUPER_URL) { t.skip('需要两个连接串'); return }
  const app = new Pool({ connectionString: APP_URL, max: 4 })
  const sup = new Pool({ connectionString: SUPER_URL, max: 4 })
  const { farmId } = await seed(sup)
  const id = randomUUID()
  await sup.query(
    `INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on) VALUES ($1,$2,$2,'irrigation','2026-03-01')`,
    [id, farmId]
  )
  // 版本不变 → 拒
  await assert.rejects(() => app.query(`UPDATE operations SET version=1 WHERE id=$1`, [id]), /严格递增/)
  // 版本变小 → 拒
  await assert.rejects(() => app.query(`UPDATE operations SET version=0 WHERE id=$1`, [id]), /严格递增|check/i)
  // 递增 → 通过
  await app.query(`UPDATE operations SET version=2, note='改过了' WHERE id=$1`, [id])
  const r = await sup.query<{ version: number }>(`SELECT version FROM operations WHERE id=$1`, [id])
  assert.equal(r.rows[0]?.version, 2)
  await app.end(); await sup.end()
})

// 守的是：把 A 农场的实体写进 B 农场的变更日志会被拒。
// 红了 = 一个账号能看到/改到别人的实体
test('AC23 · change_log 的实体必须同 farm（跨账号关联被拒）', async (t) => {
  if (!APP_URL || !SUPER_URL) { t.skip('需要两个连接串'); return }
  const sup = new Pool({ connectionString: SUPER_URL, max: 4 })
  const a = await seed(sup)
  const b = await seed(sup)
  const opInA = randomUUID()
  await sup.query(
    `INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on) VALUES ($1,$2,$2,'irrigation','2026-03-01')`,
    [opInA, a.farmId]
  )
  // 把 A 的操作写进 B 的变更日志
  await assert.rejects(
    () =>
      sup.query(
        `INSERT INTO change_log (farm_id,seq,entity_type,entity_id,version,op,sync_epoch)
         SELECT $1, next_change_seq($1), 'operation', $2, 1, 'create', sync_epoch FROM farms WHERE id=$1`,
        [b.farmId, opInA]
      ),
    /跨账号关联被拒/,
    '跨 farm 的变更日志必须被拒'
  )
  await sup.end()
})

// 守的是：农事/层级/用户都不能被应用角色物理删（只走逻辑删）。
// 红了 = 一次误操作能把账本从库里抹掉
test('AC23 · 应用角色不能物理删除用户台账', async (t) => {
  if (!APP_URL || !SUPER_URL) { t.skip('需要两个连接串'); return }
  const app = new Pool({ connectionString: APP_URL, max: 4 })
  const sup = new Pool({ connectionString: SUPER_URL, max: 4 })
  const { farmId } = await seed(sup)
  await assert.rejects(() => app.query(`DELETE FROM operations WHERE farm_id=$1`, [farmId]), /permission denied/i)
  await assert.rejects(() => app.query(`DELETE FROM scopes WHERE farm_id=$1`, [farmId]), /permission denied/i)
  await assert.rejects(() => app.query(`DELETE FROM users WHERE id=$1`, [randomUUID()]), /permission denied/i)
  await app.end(); await sup.end()
})
