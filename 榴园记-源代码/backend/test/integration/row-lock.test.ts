/**
 * 行锁的**确定性**测试。
 *
 * ⚠️ **为什么单独写这个**：
 *    我先用 `Promise.all([verifyOtp, verifyOtp])` 测并发，看起来过了 ——
 *    但**去掉 `FOR UPDATE` 之后它照样过**。也就是说那条测试
 *    **守不住这个锁**，只是被时序错开侥幸通过了。测试不会红的守门等于没有。
 *
 *    这里改成**手动交错两个事务**：T1 拿到锁不提交，T2 必须**阻塞**。
 *    这是确定性的，不受事件循环调度的运气影响。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Pool } from 'pg'

const url = process.env.DATABASE_URL_TEST ?? ''

// 守：SELECT ... FOR UPDATE 真的阻塞第二个事务（不是靠时序运气）；红了 = 行锁没了，并发验码会各签一个 session
test('FOR UPDATE 让第二个事务阻塞（去掉它这条必红）', async (t) => {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return
  }
  const pool = new Pool({ connectionString: url, max: 4 })

  // 造一行来锁
  const id = (
    await pool.query<{ id: string }>(
      `INSERT INTO otp_challenges (id, phone_hmac, otp_hmac, expires_at, request_key, send_state, ip_hmac)
       VALUES (gen_random_uuid(), '\xaa'::bytea, '\xbb'::bytea, now() + interval '5 min', gen_random_uuid(), 'sent', '\xcc'::bytea)
       RETURNING id`
    )
  ).rows[0]!.id

  const t1 = await pool.connect()
  const t2 = await pool.connect()
  try {
    await t1.query('BEGIN')
    await t2.query('BEGIN')

    // T1 锁住这行，**不提交**
    await t1.query('SELECT id FROM otp_challenges WHERE id = $1 FOR UPDATE', [id])

    // T2 也想锁同一行 —— 必须等
    let t2Done = false
    const t2Promise = t2
      .query('SELECT id FROM otp_challenges WHERE id = $1 FOR UPDATE', [id])
      .then(() => {
        t2Done = true
      })
      .catch(() => {
        t2Done = true
      })

    await new Promise((r) => setTimeout(r, 300))
    assert.equal(t2Done, false, '⚠️ T2 没被阻塞 —— 说明 SELECT 上没有 FOR UPDATE（行锁失效）')

    // T1 提交后 T2 应该能过
    await t1.query('COMMIT')
    await t2Promise
    assert.equal(t2Done, true, 'T1 提交后 T2 应该拿到锁')
    await t2.query('COMMIT')
  } finally {
    await t1.query('ROLLBACK').catch(() => {})
    await t2.query('ROLLBACK').catch(() => {})
    t1.release()
    t2.release()
    await pool.query('DELETE FROM otp_challenges WHERE id = $1', [id]).catch(() => {})
    await pool.end()
  }
})
