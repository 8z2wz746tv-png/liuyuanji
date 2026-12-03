/**
 * AC30 的核心：**提交顺序 == 序号顺序**。
 *
 * ⚠️ 这是"不能用 nextval 当同步水位"那条规则的**实证**。
 *
 *    用 sequence 的话：值在事务**提交前**就分配了。
 *    T1 拿到 seq=1、T2 拿到 seq=2，然后 T2 先提交 ——
 *    客户端在 T2 提交后拉到 seq=2，把游标推到 2；
 *    之后 T1 提交，它的 seq=1 **小于游标**，永远拉不到 → **静默丢数据**。
 *
 *    farm 行锁把这个顺序掰正：拿号的顺序 == 提交的顺序。
 *
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

const url = process.env.DATABASE_URL_TEST ?? ''
const SUPER = process.env.DATABASE_URL_SUPER ?? url

/** 造最小夹具：用户 + 农场。`farmId` 是后面抢号要锁的那一行 */
async function seed(pool: Pool) {
  const userId = randomUUID(); const farmId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  return { farmId, userId }
}

/**
 * 并发跑 N 个事务，每个：取号 → **故意等一会儿** → 提交。
 * 把"提交完成时刻"和"拿到的 seq"都记下来。
 * @param pool 连接池（max 要 ≥ n，否则排队就看不出并发时序）
 * @param farmId 要锁的农场 id，`next_change_seq` 靠它取号
 * @param n 并发事务数
 * @returns 每个事务的 `{ seq, committedAt }`，用来看「按 seq 排序后提交时刻是否单调」
 */
async function race(pool: Pool, farmId: string, n: number): Promise<{ seq: number; committedAt: number }[]> {
  const results: { seq: number; committedAt: number }[] = []
  await Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const c = await pool.connect()
      try {
        await c.query('BEGIN')
        const r = await c.query<{ s: string }>('SELECT next_change_seq($1) AS s', [farmId])
        const seq = Number(r.rows[0]!.s)
        // ⚠️ 故意错开：序号越大等得越久，制造"后拿号反而先提交"的时序压力
        await new Promise((res) => setTimeout(res, (n - i) * 15))
        await c.query('COMMIT')
        results.push({ seq, committedAt: Date.now() })
      } finally { c.release() }
    })
  )
  return results
}

// 守的是：并发 10 个事务下，seq 大的不可能比 seq 小的先提交，序号也连续不缺。
// 红了 = 游标会跳过后来提交的小序号，客户端静默丢数据
test('AC30 · farm 锁：取号顺序 == 提交顺序（并发 10 个）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 15 })
  const { farmId } = await seed(pool)

  const r = await race(pool, farmId, 10)
  assert.equal(r.length, 10)

  // ⚠️ 核心断言：按 seq 排序后的"提交时刻"必须**单调不减**
  const bySeq = [...r].sort((a, b) => a.seq - b.seq)
  for (let i = 1; i < bySeq.length; i++) {
    assert.ok(
      bySeq[i]!.committedAt >= bySeq[i - 1]!.committedAt,
      `seq ${bySeq[i]!.seq} 比 seq ${bySeq[i - 1]!.seq} 先提交 —— 游标会跳过它，客户端静默丢数据`
    )
  }
  // 序号本身也要完整
  assert.deepEqual(bySeq.map((x) => x.seq), Array.from({ length: 10 }, (_, i) => i + 1))
  await pool.end()
})

/**
 * ⚠️ **对照实验，不改全局函数**。
 *
 *    我第一版把全局的 `next_change_seq` **整个换掉**，跑完再恢复 ——
 *    结果**整套测试大面积失败**（49 条）。
 *
 *    原因：`node --test` **并行跑不同测试文件**。替换期间，
 *    别的文件的 `runMutation` 正好在调这个函数，它们拿到的号
 *    来自临时 sequence、`farms.change_seq` 不前进 —— 游标全乱。
 *
 *    **一个测试改了全局状态，就等于污染了同时跑的所有测试。**
 *
 */
// 对照实验：自建一个 sequence 版取号函数，证明它会乱序、行锁版不会。
// 红了（sequence 版没乱序）= 对照没复现出问题，这条测试的结论不能算数
test('AC30 对照：sequence 版本会乱序，行锁版本不会（证明锁真在起作用）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  // ⚠️ 建函数要走**超级用户** —— 应用角色 `shiliu_app` 没有 CREATE FUNCTION 权限
  //    （那是对的：一个业务进程不该能建函数）。实测第一次跑报
  //    `permission denied for schema public`。
  const pool = new Pool({ connectionString: url, max: 30 })
  const sup = new Pool({ connectionString: SUPER, max: 2 })
  const { farmId } = await seed(pool)

  // 另建一个 sequence 版的函数。**不动真的 next_change_seq**
  await sup.query('CREATE SEQUENCE IF NOT EXISTS ac30_naive_seq')
  // ⚠️ 建完还要**授权**给应用角色 —— 实测报 `permission denied for sequence`。
  //    这本身是个好信号：应用角色不能随便用别人建的 sequence。
  await sup.query('GRANT USAGE, SELECT ON SEQUENCE ac30_naive_seq TO shiliu_app')
  await sup.query(`
    CREATE OR REPLACE FUNCTION ac30_naive_seq_fn() RETURNS BIGINT AS $$
    BEGIN
      RETURN nextval('ac30_naive_seq');
    END;
    $$ LANGUAGE plpgsql`)

  // ⚠️ `args` 必须可选 —— 对照函数 `ac30_naive_seq_fn()` **不接受参数**，
  //    硬绑一个 farmId 给零参数语句会报 `08P01` 协议错误（实测踩到）
  // 同 race()，但取号语句和参数由调用方给 —— 好让行锁版和 sequence 版共用一段时序代码
  const raceWith = async (seqSql: string, n: number, args: unknown[] = []) => {
    const out: { seq: number; committedAt: number }[] = []
    await Promise.all(
      Array.from({ length: n }, async (_, i) => {
        const c = await pool.connect()
        try {
          await c.query('BEGIN')
          const r = await c.query<{ s: string }>(seqSql, args)
          const seq = Number(r.rows[0]!.s)
          await new Promise((res) => setTimeout(res, (n - i) * 15))
          await c.query('COMMIT')
          out.push({ seq, committedAt: Date.now() })
        } finally { c.release() }
      })
    )
    return out
  }

  const monotonic = (r: { seq: number; committedAt: number }[]): boolean => {
    const bySeq = [...r].sort((a, b) => a.seq - b.seq)
    for (let i = 1; i < bySeq.length; i++) {
      if (bySeq[i]!.committedAt < bySeq[i - 1]!.committedAt) return false
    }
    return true
  }

  try {
    // ① 行锁版本（真的那个）→ 应该单调
    const locked = await raceWith('SELECT next_change_seq($1) AS s', 8, [farmId])
    assert.equal(monotonic(locked), true, '行锁版本必须保证"取号顺序 == 提交顺序"')

    // ② sequence 版本 → 应该乱序
    const naive = await raceWith('SELECT ac30_naive_seq_fn() AS s', 8)
    assert.equal(
      monotonic(naive), false,
      '⚠️ sequence 版本**没有**乱序 —— 那说明这个对照没能复现问题，结论不能算数'
    )
    console.log('    ✓ 复现：sequence 版本出现"序号大的先提交"，行锁版本没有')
  } finally {
    await sup.query('DROP FUNCTION IF EXISTS ac30_naive_seq_fn()')
    await sup.query('DROP SEQUENCE IF EXISTS ac30_naive_seq')
    await pool.end()
    await sup.end()
  }
})
