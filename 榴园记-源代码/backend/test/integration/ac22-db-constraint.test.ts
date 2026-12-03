/**
 * AC22 的**数据库层**保证。
 *
 * ⚠️ **为什么单独一个文件**：
 *    我先写了 5 条 AC22 测试，全过。但把数据库约束
 *    `tasks_completed_consistency` **整个摘掉之后，那 5 条照样全过** ——
 *    因为它们走的是服务层，服务层自己会把 completed_at 设对。
 *
 *    **也就是说那 5 条没守住数据库约束。** 约束在不在，它们不知道。
 *    而规格要的是"不是只靠 UI 不提供按钮"——同一类要求：
 *    **不能只靠服务层代码写对**。
 *
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

const SUPER = process.env.DATABASE_URL_SUPER ?? process.env.DATABASE_URL_TEST ?? ''

/**
 * 造一整套最小夹具：用户 → 农场（同时是根 plot 的 id）→ 一条农事用的 scope。
 * @param pool 已连上的池（要能 INSERT，所以得是超级用户那条连接串）
 * @returns `{ farmId }`，测试末尾靠它把造出来的行全删掉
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
  return { farmId }
}

// 守的是：INSERT 路径上约束真的拒。前提：能直接写数据库（SUPER 连接串），绕过服务层。
// 红了 = 约束被摘掉/失效 —— 服务层写对时发现不了，这才是这条存在的理由
test('AC22 · 数据库**直接拒**completed_at 与 status 不一致的行', async (t) => {
  if (!SUPER) { t.skip('需要 DATABASE_URL_SUPER'); return }
  const pool = new Pool({ connectionString: SUPER, max: 4 })
  const { farmId } = await seed(pool)

  // ① status=done 但没有 completed_at
  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO tasks (id,farm_id,scope_id,title,due_on,status) VALUES ($1,$2,$2,'x','2026-03-20','done')`,
        [randomUUID(), farmId]
      ),
    /tasks_completed_consistency/,
    'done 没 completedAt 必须被数据库拒'
  )

  // ② status=open 但有 completed_at
  await assert.rejects(
    () =>
      pool.query(
        `INSERT INTO tasks (id,farm_id,scope_id,title,due_on,status,completed_at) VALUES ($1,$2,$2,'y','2026-03-20','open',now())`,
        [randomUUID(), farmId]
      ),
    /tasks_completed_consistency/,
    'open 有 completedAt 必须被数据库拒'
  )

  // ③ 一致的两行**应该通过**（约束不能过严）
  await pool.query(
    `INSERT INTO tasks (id,farm_id,scope_id,title,due_on,status) VALUES ($1,$2,$2,'ok-open','2026-03-20','open')`,
    [randomUUID(), farmId]
  )
  await pool.query(
    `INSERT INTO tasks (id,farm_id,scope_id,title,due_on,status,completed_at) VALUES ($1,$2,$2,'ok-done','2026-03-20','done',now())`,
    [randomUUID(), farmId]
  )
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM tasks WHERE farm_id=$1`, [farmId])
  assert.equal(n.rows[0]?.n, 2, '一致的两行应该都能插进去')

  // ⚠️ **这个测试会留下不一致的行**（③ 之前插的那两条是被拒的，没留下；
  //    但 ③ 的两条是一致的，留着无害）。真正的问题是**做注入验证时**：
  //    约束被摘掉的那段时间插进去的行，会在装回约束时让 ALTER TABLE 失败。
  //    实测踩到过 —— 恢复约束时报
  //    「check constraint is violated by some row」，得先手工清干净。
  //    所以这里**显式清掉本次测试造的数据**。
  await pool.query(`DELETE FROM tasks WHERE farm_id=$1`, [farmId])
  await pool.query(`DELETE FROM scopes WHERE farm_id=$1`, [farmId])
  await pool.query(`DELETE FROM farms WHERE id=$1`, [farmId])
  await pool.end()
})

// 守的是：UPDATE 路径上同样拒。红了 = 只改 status 就能造出不一致的行，约束只管 INSERT
test('AC22 · UPDATE 也不能造出不一致（约束对更新同样生效）', async (t) => {
  if (!SUPER) { t.skip('需要 DATABASE_URL_SUPER'); return }
  const pool = new Pool({ connectionString: SUPER, max: 4 })
  const { farmId } = await seed(pool)
  const id = randomUUID()
  await pool.query(
    `INSERT INTO tasks (id,farm_id,scope_id,title,due_on,status) VALUES ($1,$2,$2,'t','2026-03-20','open')`,
    [id, farmId]
  )
  // 只改 status 不改 completed_at（version 也得跟着涨，不然先被 version 触发器拦）
  await assert.rejects(
    () => pool.query(`UPDATE tasks SET status='done', version=version+1 WHERE id=$1`, [id]),
    /tasks_completed_consistency/,
    'UPDATE 绕过 completed_at 也必须被拒'
  )
  // 同样清干净，别给下一次"装回约束"埋雷
  await pool.query(`DELETE FROM tasks WHERE farm_id=$1`, [farmId])
  await pool.query(`DELETE FROM scopes WHERE farm_id=$1`, [farmId])
  await pool.query(`DELETE FROM farms WHERE id=$1`, [farmId])
  await pool.end()
})
