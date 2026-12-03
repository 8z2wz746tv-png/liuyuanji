/**
 * AC38：**已引用图不被 GC 误删** + 并发安全。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Pool } from 'pg'

import { runMediaGc, UPLOAD_TTL_SECONDS } from '../../src/queue/handlers/media-gc.ts'
import { LocalFsStorage } from '../../src/modules/media/storage.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

/** 造最小夹具：用户 → 农场（同时是根 plot 的 id）。`farmId` 用于拼对象 key */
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

/**
 * 造一条**已过期**的媒体行，并在存储里真的写对象。
 * @param state 三种会被区别对待的状态：未传完 / 被拒 / 已完成
 * @returns `{ id, key, processed }`；`processed` 只有 ready 才有
 */
async function staleMedia(
  pool: Pool, storage: LocalFsStorage, farmId: string, userId: string,
  state: 'awaiting_upload' | 'rejected' | 'ready'
) {
  const id = randomUUID()
  const key = `farms/${farmId}/202601/${id}.png`
  await storage.put(key, Buffer.from('x'), 'image/png')
  const processed = state === 'ready' ? `farms/${farmId}/202601/${id}.processed.png` : null
  if (processed) await storage.put(processed, Buffer.from('x'), 'image/png')
  // ⚠️ `rejected` **必须带 failure_code**（数据库的 media_rejected_ck 要求）。
  //    第一版夹具没给，报 `violates check constraint "media_rejected_ck"` ——
  //    是**夹具不完整**，不是 GC 有问题。
  await pool.query(
    `INSERT INTO media (id, farm_id, uploaded_by, object_key, original_name, byte_size, mime_type, state,
                        failure_code, processed_object_key, actual_sha256, pixel_count, created_at, expires_at)
     VALUES ($1,$2,$3,$4,'x.png',1,'image/png',$5,
             CASE WHEN $5='rejected' THEN 'NOT_AN_IMAGE' ELSE NULL END,$6,
             CASE WHEN $5='ready' THEN repeat('a',64) ELSE NULL END,
             CASE WHEN $5='ready' THEN 1 ELSE NULL END,
             now() - interval '2 days', now() - interval '1 day')`,
    [id, farmId, userId, key, state, processed]
  )
  return { id, key, processed }
}

// 守的是：过期的未完成上传，行和对象一起清掉。
// 红了 = 存储里堆着永远不会有人认领的死文件
test('AC38 · 过期的未完成上传被回收，**对象也删掉**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const dir = await mkdtemp(join(tmpdir(), 'shiliu-gc-'))
  const storage = new LocalFsStorage(dir)
  const { farmId, userId } = await seed(pool)
  const m = await staleMedia(pool, storage, farmId, userId, 'awaiting_upload')
  assert.equal(await storage.exists(m.key), true, '前置：对象要在')

  // ⚠️ **断言"这一行怎么样"，不断言全局计数**。
  //    GC 是全局的（生产上就该是），开发库里有历史遗留的过期行 ——
  //    `deletedRows` 会是 3 而不是 1。**那是环境差异，不是功能错**。
  //    全局计数这种断言在别人机器上必然红。
  const r = await runMediaGc({ pool, storage })
  assert.ok(r.deletedRows >= 1, `至少该删掉这一行，实际 ${r.deletedRows}`)
  // SQL 回读：**这一行**没了
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM media WHERE id=$1`, [m.id])
  assert.equal(n.rows[0]?.n, 0, '这一行要删掉')
  assert.equal(await storage.exists(m.key), false, '它的对象也要删掉')
  await pool.end(); await rm(dir, { recursive: true, force: true })
})

// 守的是：已被 record_media 引用的媒体哪怕过期也不删。
// 红了 = 农户记录里的照片被 GC 删掉，再也找不回来
test('AC38 · **被业务记录引用的不删**（这条是最要紧的）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const dir = await mkdtemp(join(tmpdir(), 'shiliu-gc-'))
  const storage = new LocalFsStorage(dir)
  const { farmId, userId } = await seed(pool)
  // ⚠️ 造一个"过期但**已被引用**"的媒体 ——
  //    正常流程下 ready 才能被引用，但这里直接造出来验 GC 的判断
  const m = await staleMedia(pool, storage, farmId, userId, 'rejected')
  await pool.query(
    `INSERT INTO record_media (farm_id, entity_type, entity_id, media_id, ordinal) VALUES ($1,'operation',$2,$3,0)`,
    [farmId, randomUUID(), m.id]
  )

  // ⚠️ **断言"这一行怎么样"，不断言全局计数**。
  //    GC 是全局的（生产上就该是），开发库里有历史遗留的过期行 ——
  //    `deletedRows` 会是 3 而不是 1。**那是环境差异，不是功能错**。
  //    全局计数这种断言在别人机器上必然红。
  const r = await runMediaGc({ pool, storage })
  assert.ok(r.skippedReferenced >= 1, `要如实报"因为被引用而跳过"，实际 ${r.skippedReferenced}`)
  // SQL 回读：行和对象都还在
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM media WHERE id=$1`, [m.id])
  assert.equal(n.rows[0]?.n, 1, '行必须还在')
  assert.equal(await storage.exists(m.key), true, '**图片必须还在** —— 误删就再也找不回来了')
  await pool.end(); await rm(dir, { recursive: true, force: true })
})

// 守的是：ready 的媒体不看 expires_at，一律不回收。红了 = 已完成的照片会被当垃圾清掉
test('AC38 · ready 的**绝不回收**（哪怕 expires_at 已过）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const dir = await mkdtemp(join(tmpdir(), 'shiliu-gc-'))
  const storage = new LocalFsStorage(dir)
  const { farmId, userId } = await seed(pool)
  const m = await staleMedia(pool, storage, farmId, userId, 'ready')

  // ⚠️ **断言"这一行怎么样"，不断言全局计数**。
  //    GC 是全局的（生产上就该是），开发库里有历史遗留的过期行 ——
  //    `deletedRows` 会是 3 而不是 1。**那是环境差异，不是功能错**。
  //    全局计数这种断言在别人机器上必然红。
  const r = await runMediaGc({ pool, storage })
  // **这一行**必须还在（不管别的行怎么样）
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM media WHERE id=$1`, [m.id])
  assert.equal(n.rows[0]?.n, 1, 'ready 的**绝不能删**')
  assert.equal(await storage.exists(m.key), true, '图也必须在')
  void r
  await pool.end(); await rm(dir, { recursive: true, force: true })
})

// 守的是：还没到 expires_at 的一律不动。红了 = 正在上传中的会话被半路清掉
test('AC38 · 没到期的**不回收**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const dir = await mkdtemp(join(tmpdir(), 'shiliu-gc-'))
  const storage = new LocalFsStorage(dir)
  const { farmId, userId } = await seed(pool)
  const id = randomUUID()
  await pool.query(
    `INSERT INTO media (id, farm_id, uploaded_by, object_key, original_name, byte_size, mime_type, state, expires_at)
     VALUES ($1,$2,$3,$4,'x.png',1,'image/png','awaiting_upload', now() + interval '1 hour')`,
    // ⚠️ 参数个数要跟占位符对上。我改了 VALUES 忘了改这里，
    //    报的是 `bind message supplies 3 parameters, but prepared statement requires 4`
    [id, farmId, userId, `farms/${farmId}/202601/${id}.png`]
  )
  // ⚠️ **断言"这一行怎么样"，不断言全局计数**。
  //    GC 是全局的（生产上就该是），开发库里有历史遗留的过期行 ——
  //    `deletedRows` 会是 3 而不是 1。**那是环境差异，不是功能错**。
  //    全局计数这种断言在别人机器上必然红。
  const r = await runMediaGc({ pool, storage })
  void r
  // **这一行**没到期，必须还在
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM media WHERE id=$1`, [id])
  assert.equal(n.rows[0]?.n, 1, `没到期的（TTL ${UPLOAD_TTL_SECONDS}s）不该被删`)
  await pool.end(); await rm(dir, { recursive: true, force: true })
})

// 守的是：GC 已经选出候选后、上传恰好转成 ready —— 复查要发现并跳过。
// 红了 = 一张刚上传成功的照片被并发 GC 删掉
test('AC38 · **并发**：GC 和"正在转 ready"同时发生 → 那个文件不被删', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 10 })
  const dir = await mkdtemp(join(tmpdir(), 'shiliu-gc-'))
  const storage = new LocalFsStorage(dir)
  const { farmId, userId } = await seed(pool)
  const m = await staleMedia(pool, storage, farmId, userId, 'awaiting_upload')

  // ⚠️ 模拟"GC 选出候选之后，complete 把它转成 ready"
  //    做法：开一个事务锁住行、改成 ready、**不提交**，
  //    然后让 GC 去跑 —— GC 会阻塞在 FOR UPDATE 上，
  //    等提交后复查发现是 ready，跳过。
  const c = await pool.connect()
  await c.query('BEGIN')
  await c.query(
    `UPDATE media SET state='ready', processed_object_key=$2, actual_sha256=repeat('a',64), pixel_count=1, expires_at=NULL
      WHERE id=$1`,
    [m.id, m.key.replace(/\.png$/, '.processed.png')]
  )
  await storage.put(m.key.replace(/\.png$/, '.processed.png'), Buffer.from('x'), 'image/png')

  const gcPromise = runMediaGc({ pool, storage })
  // 让 GC 先跑到"锁行"那一步
  await new Promise((r) => setTimeout(r, 300))
  await c.query('COMMIT')
  c.release()

  const r = await gcPromise
  // ⚠️ 这里能断言 deletedRows 吗？**不能** —— 别的测试留下的过期行会被一起删。
  //    但这正是"全局 GC"的正确行为。所以只断言**这一行**。
  assert.ok(r.skippedBecameReady >= 1, `要报出跳过原因，实际 skippedBecameReady=${r.skippedBecameReady}`)
  // SQL 回读
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM media WHERE id=$1`, [m.id])
  assert.equal(n.rows[0]?.n, 1, '行必须还在')
  assert.equal(await storage.exists(m.key), true, '**图和行都要在**')
  await pool.end(); await rm(dir, { recursive: true, force: true })
})
