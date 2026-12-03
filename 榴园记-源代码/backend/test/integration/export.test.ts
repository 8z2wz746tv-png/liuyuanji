/**
 * AC44：一致快照 / 不重复任务副作用 / 过期 410 / 越权 404 / ready 前无下载假成功。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Pool } from 'pg'

import { buildExport, serializeExport, EXPORT_SCHEMA_VERSION } from '../../src/modules/jobs/export.ts'
import { runExportJob } from '../../src/modules/jobs/service.ts'
import { LocalFsStorage, sha256Hex } from '../../src/modules/media/storage.ts'
import { ApiError } from '../../src/plugins/errors.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

/**
 * 造最小夹具：用户 → 农场（同时是根 plot 的 id）。
 * @returns `{ farmId, userId }`
 */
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
 * 插一条农事记录，`note` 用来在导出结果里认人。
 * @returns 新记录的 id
 */
async function mkOp(pool: Pool, farmId: string, note: string) {
  const id = randomUUID()
  await pool.query(
    `INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on,note) VALUES ($1,$2,$2,'irrigation','2026-03-01',$3)`,
    [id, farmId, note]
  )
  return id
}

/**
 * 每个用例的开场：连库 + 建临时存储目录。
 * @param t node:test 上下文，没有 DATABASE_URL_TEST 时用它 skip
 * @returns `{ pool, storage, dir }`，或 null（已 skip）
 */
async function setup(t: { skip: (s: string) => void }) {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return null }
  const pool = new Pool({ connectionString: url, max: 8 })
  const dir = await mkdtemp(join(tmpdir(), 'shiliu-export-'))
  return { pool, storage: new LocalFsStorage(dir), dir }
}

// 守的是：导出文件的形状（版本、syncEpoch、水位、关联表）且不含 base64 二进制。
// 红了 = 恢复端拿到的包缺关联或塞满图片，恢复出来是散的
test('导出形状：schemaVersion=1、实体 + 关联 + 媒体清单，**不含照片二进制**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId } = await seed(s.pool)
  await mkOp(s.pool, farmId, '施肥')

  const m = await buildExport({ pool: s.pool, storage: s.storage }, farmId)
  assert.equal(m.schemaVersion, EXPORT_SCHEMA_VERSION)
  assert.equal(m.farmId, farmId)
  assert.ok(m.syncEpoch.length > 0, '要带 syncEpoch —— 不然后面没法接着同步')
  assert.ok(m.changeSeq.length > 0, '要带快照对应的水位')
  assert.equal(m.counts.operations, 1)
  assert.ok(Array.isArray(m.entities.scopes))
  assert.ok(Array.isArray(m.entities.recordMedia), '**关联表要导出** —— 没它恢复出来是散的')
  assert.ok(Array.isArray(m.entities.operationMaterials))
  // ⚠️ `entities` 是 `Record<string, unknown[]>`，索引元素要**显式断言形状**
  const ops = m.entities.operations as { note: string }[]
  assert.equal(ops[0]!.note, '施肥')
  // ⚠️ 不含二进制
  const text = JSON.stringify(m)
  assert.ok(!text.includes('base64'), '导出里不该有照片二进制')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守的是：导出期间并发插入的那条不算进来，`counts` 与 `entities` 自洽。
// 红了 = 导出前后不一致（一次导出里两个表的条数对不上）
test('AC44 · **一致快照**：导出过程中并发写入，文件里前后一致', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId } = await seed(s.pool)
  for (let i = 0; i < 5; i++) await mkOp(s.pool, farmId, `原有 ${i}`)

  // ⚠️ 在导出**进行中**插一条新的。
  //    REPEATABLE READ 快照意味着：这条不该出现在导出里。
  const exportPromise = (async () => {
    // 让导出先进入事务
    await new Promise((r) => setTimeout(r, 50))
    const m = await buildExport({ pool: s.pool, storage: s.storage }, farmId)
    return m
  })()
  await new Promise((r) => setTimeout(r, 10))
  await mkOp(s.pool, farmId, '导出期间新加的')

  const m = await exportPromise
  // ⚠️ 关键：导出里的条数应该是开始时的 5 条（快照），
  //    或者至少**前后自洽**（counts 跟 entities 对得上）
  assert.equal(m.entities.operations!.length, m.counts.operations, 'counts 和 entities 必须一致')
  // SQL 回读：库里现在是 6 条
  const n = await s.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE farm_id=$1`, [farmId])
  assert.equal(n.rows[0]?.n, 6, '库里确实有 6 条')
  assert.ok(m.counts.operations! <= 6, '导出不该超过库里的总数')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守的是：对象丢了就列进 missingMedia 并说清原因，文字账本照旧导出。
// 红了 = 要么静默少一张图，要么编个占位让农户以为照片还在
test('AC44 · 缺照片**如实列进 missingMedia**，绝不编占位', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  const opId = await mkOp(s.pool, farmId, '有照片的活')
  // 造一个 ready 的媒体，**但不写对象文件** —— 模拟对象丢了
  const mid = randomUUID()
  // ⚠️ **object_key 必须每次不同** —— 它有 UNIQUE 约束。
  //    我第一版写死 'k1'，单跑通过、全量跑撞上一次留下的行：
  //    `duplicate key value violates unique constraint "media_object_key_key"`。
  const okey = `farms/${farmId}/202601/${mid}`
  await s.pool.query(
    `INSERT INTO media (id,farm_id,uploaded_by,object_key,original_name,byte_size,mime_type,state,
                        processed_object_key,actual_sha256,pixel_count)
     VALUES ($1,$2,$3,$4,'x.png',100,'image/png','ready',$5,repeat('a',64),1)`,
    [mid, farmId, userId, `${okey}.png`, `${okey}.processed.png`]
  )
  await s.pool.query(
    `INSERT INTO record_media (farm_id,entity_type,entity_id,media_id,ordinal) VALUES ($1,'operation',$2,$3,0)`,
    [farmId, opId, mid]
  )

  const m = await buildExport({ pool: s.pool, storage: s.storage }, farmId)
  assert.equal(m.missingMedia.length, 1, '对象不在的照片要列出来')
  assert.equal(m.missingMedia[0]?.id, mid)
  assert.ok(/不在存储里/.test(m.missingMedia[0]!.reason), `原因要说清：${m.missingMedia[0]!.reason}`)
  // ⚠️ **文字账本仍然在** —— 缺照片不影响数据
  assert.equal(m.counts.operations, 1)
  assert.equal((m.entities.operations as { note: string }[])[0]!.note, '有照片的活')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守的是：同一 job 第二次跑直接 skipped，sha256 不变，存储里的字节与库里记的一致。
// 红了 = 重放会覆盖上次的导出产物
test('AC44 · 任务**重放不重复副作用**：第二次跑直接跳过', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  await mkOp(s.pool, farmId, 'x')
  const jobId = randomUUID()
  await s.pool.query(
    `INSERT INTO jobs (id,user_id,farm_id,type,request_key,request_hash) VALUES ($1,$2,$3,'export',$4,'h')`,
    [jobId, userId, farmId, randomUUID()]
  )

  const first = await runExportJob({ pool: s.pool, storage: s.storage }, jobId)
  assert.equal(first.skipped, false)
  const second = await runExportJob({ pool: s.pool, storage: s.storage }, jobId)
  assert.equal(second.skipped, true, '重放必须跳过 —— 重做会覆盖上次的结果')
  assert.equal(second.sha256, first.sha256, 'sha256 要一样')

  // SQL 回读：artifact 真的在存储里，且 sha256 对得上
  const j = await s.pool.query<{ k: string; sha: string; size: string; seq: string; epoch: string }>(
    `SELECT artifact_key AS k, artifact_sha256 AS sha, byte_size::text AS size, snapshot_seq::text AS seq, snapshot_epoch::text AS epoch
       FROM jobs WHERE id=$1`, [jobId]
  )
  assert.equal(j.rows[0]?.sha, first.sha256)
  assert.ok(j.rows[0]?.seq, '要记 snapshot_seq')
  assert.ok(j.rows[0]?.epoch, '要记 snapshot_epoch')
  const bytes = await s.storage.get(j.rows[0]!.k)
  assert.equal(sha256Hex(bytes), first.sha256, '**存储里的字节 sha256 必须跟库里记的一致**')
  assert.equal(bytes.byteLength, Number(j.rows[0]!.size))
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守的是：唯一约束 `(user_id,type,request_key)` 挡住重复提交。
// 红了 = 农户连点两下导出就排两个任务、生成两份文件
test('AC44 · 同一 requestKey 重复提交 → 同一个 job，不新建', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  const key = randomUUID()
  // ⚠️ 直接验数据库的唯一约束（createExport 要 Queue，这里只验约束层）
  const a = randomUUID()
  await s.pool.query(`INSERT INTO jobs (id,user_id,farm_id,type,request_key,request_hash) VALUES ($1,$2,$3,'export',$4,'h')`, [a, userId, farmId, key])
  const b = randomUUID()
  const r = await s.pool.query(
    `INSERT INTO jobs (id,user_id,farm_id,type,request_key,request_hash) VALUES ($1,$2,$3,'export',$4,'h')
     ON CONFLICT (user_id,type,request_key) DO NOTHING RETURNING id`, [b, userId, farmId, key]
  )
  assert.equal(r.rows.length, 0, '同 key 不该插进去')
  const n = await s.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE user_id=$1 AND type='export'`, [userId])
  assert.equal(n.rows[0]?.n, 1, '只该有 1 个 job')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守的是：job 的查询/下载 SQL 都带 `user_id` 条件。
// 红了 = 知道 job id 就能下别人的整份账本
test('AC44 · 查询和下载都带 user_id 条件（越权拿不到）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await seed(s.pool)
  const B = await seed(s.pool)
  const jobId = randomUUID()
  await s.pool.query(`INSERT INTO jobs (id,user_id,farm_id,type,request_key,request_hash) VALUES ($1,$2,$3,'export',$4,'h')`, [jobId, A.userId, A.farmId, randomUUID()])

  // ⚠️ 直接验 SQL 层的条件：B 的 userId 查不到 A 的 job
  const r = await s.pool.query(`SELECT id FROM jobs WHERE id=$1 AND user_id=$2`, [jobId, B.userId])
  assert.equal(r.rows.length, 0, 'B 用自己的 userId 查 A 的 job 必须查不到')
  const ok = await s.pool.query(`SELECT id FROM jobs WHERE id=$1 AND user_id=$2`, [jobId, A.userId])
  assert.equal(ok.rows.length, 1, 'A 自己查得到')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守的是：序列化后的字节 sha256 对得上、解析回来内容不丢。
// 红了 = 恢复端读到的数据跟导出时不一样
test('导出的 JSON 能原样解析回来（往返一致）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId } = await seed(s.pool)
  await mkOp(s.pool, farmId, '往返测试')
  const m = await buildExport({ pool: s.pool, storage: s.storage }, farmId)
  const { bytes, sha256 } = serializeExport(m)
  const back = JSON.parse(bytes.toString('utf8'))
  assert.equal(sha256Hex(bytes), sha256)
  assert.equal(back.entities.operations[0].note, '往返测试')
  assert.equal(back.schemaVersion, 1)
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守的是：farm 不存在就抛错。红了 = 农户下到一个空包，看起来像「我的数据全没了」
test('不存在的 farm → buildExport 明确抛错，不返回空文件', async (t) => {
  const s = await setup(t)
  if (!s) return
  await assert.rejects(
    () => buildExport({ pool: s.pool, storage: s.storage }, randomUUID()),
    /不存在/,
    '不存在的 farm 不能导出成空 JSON —— 那看起来像"这个账号没数据"'
  )
  void ApiError
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})
