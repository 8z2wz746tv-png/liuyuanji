/**
 * bootstrap 全量快照（规格 04 §6）。
 *
 * ⚠️ 重点验四样导出没有的东西：
 *   ① 服务端签发的 changesCursor（对应 highWaterMark）
 *   ② 墓碑（没有它，客户端删不掉本地那条）
 *   ③ 100MiB 上限**明确失败，不截断**
 *   ④ 不含敏感字段
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Pool } from 'pg'

import { TokenService } from '../../src/modules/auth/token.ts'
import { buildSnapshot, MAX_SNAPSHOT_BYTES, serializeSnapshot, SNAPSHOT_SCHEMA_VERSION } from '../../src/modules/jobs/bootstrap.ts'
import { LocalFsStorage } from '../../src/modules/media/storage.ts'
import { ApiError } from '../../src/plugins/errors.ts'
import { verifyCursor } from '../../src/modules/sync/cursor.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const KEY = testConfig().cursorHmacKey

/**
 * 造最小夹具：用户 → 农场（同时是根 plot 的 id）。
 * @returns `{ farmId, userId }`；`userId` 用来验快照里不带内部 id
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
 * 每个用例的开场：连库 + 建临时存储目录 + 真 TokenService。
 * @param t node:test 的上下文，没有 DATABASE_URL_TEST 时用它 skip（不静默通过）
 * @returns 建好的 `{ pool, storage, tokens, dir }`，或 null（已 skip）
 */
async function setup(t: { skip: (s: string) => void }) {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return null }
  const pool = new Pool({ connectionString: url, max: 8 })
  const dir = await mkdtemp(join(tmpdir(), 'shiliu-boot-'))
  return { pool, storage: new LocalFsStorage(dir), tokens: new TokenService(testConfig()), dir }
}

// 守的是：形状、highWaterMark 等于快照时刻的 seq、游标能验过且绑定 farm/epoch/seq。
// 红了 = 客户端切完库拉不了增量（游标验不过或指向别的 farm）
test('快照：形状对，且**带服务端签发的游标**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId } = await seed(s.pool)
  await s.pool.query(
    `INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on) VALUES ($1,$2,$2,'irrigation','2026-03-01')`,
    [randomUUID(), farmId]
  )

  const snap = await buildSnapshot({ pool: s.pool, storage: s.storage, tokens: s.tokens }, farmId)
  assert.equal(snap.schemaVersion, SNAPSHOT_SCHEMA_VERSION)
  assert.equal(snap.counts.operations, 1)
  assert.equal(snap.highWaterMark, snap.changeSeq, 'highWaterMark 就是快照时刻的 seq')

  // ⚠️ 游标必须能验 —— 验不过的话客户端切完库就拉不了增量
  const v = verifyCursor(snap.changesCursor, KEY)
  assert.equal(v.ok, true, '签发的游标要能验过')
  if (v.ok) {
    assert.equal(v.payload.farmId, farmId, '游标要绑定这个 farm')
    assert.equal(v.payload.syncEpoch, snap.syncEpoch, '游标要绑定快照的 epoch')
    assert.equal(v.payload.lastSeq, snap.highWaterMark, '游标的 seq 要等于 highWaterMark')
  }
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守的是：墓碑要导出，已清理的实体不能出现在 entities 里。
// 红了 = 客户端删不掉本地那条，会一直显示一个已经没了的东西
test('快照：**含墓碑**（客户端靠它删掉本地那条）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId } = await seed(s.pool)
  const goneId = randomUUID()
  await s.pool.query(
    `INSERT INTO entity_tombstones (farm_id, entity_type, entity_id, last_version) VALUES ($1,'operation',$2,5)`,
    [farmId, goneId]
  )

  const snap = await buildSnapshot({ pool: s.pool, storage: s.storage, tokens: s.tokens }, farmId)
  assert.equal(snap.tombstones.length, 1, '墓碑要导出来')
  assert.equal(snap.tombstones[0]?.entityId, goneId)
  assert.equal(snap.tombstones[0]?.lastVersion, 5)
  // ⚠️ **已清理的实体不在 entities 里** —— 客户端只能靠墓碑知道它没了
  assert.equal(snap.entities.operations!.length, 0)
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守的是：规格明列的那几类敏感字段一个都不出现在快照文本里。
// 红了 = 凭证/手机号密文/私钥被导出给了客户端
test('快照：**不含敏感字段**（规格 04 §6 明列）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  const snap = await buildSnapshot({ pool: s.pool, storage: s.storage, tokens: s.tokens }, farmId)
  const text = JSON.stringify(snap)

  // ⚠️ 逐项检查规格明列的：凭证、手机号密文、服务器私钥、token
  for (const forbidden of ['phone_ciphertext', 'phoneCiphertext', 'PRIVATE KEY', 'refresh_token', 'password', 'accessToken']) {
    assert.ok(!text.includes(forbidden), `快照里不该出现「${forbidden}」`)
  }
  // 用户的 userId 也不该带（快照是给客户端自己的，不需要服务端内部 id）
  assert.ok(!text.includes(userId), '快照里不该带 userId')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守的是：超限抛 SNAPSHOT_TOO_LARGE 并带 limit，不静默截断。
// 红了 = 客户端拿到半份数据还看不出来，同步会悄悄丢东西
test('快照：超 100MiB **明确失败**，不截断', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId } = await seed(s.pool)
  const snap = await buildSnapshot({ pool: s.pool, storage: s.storage, tokens: s.tokens }, farmId)

  // 正常的不该误报
  assert.ok(serializeSnapshot(snap).bytes.byteLength < MAX_SNAPSHOT_BYTES)

  // ⚠️ 造一个**真超限**的（不往数据库塞 100MiB，直接改 manifest 对象）
  const overLimit = { ...snap, entities: { blow: [Buffer.alloc(MAX_SNAPSHOT_BYTES + 1024).toString('base64')] } }
  assert.throws(
    () => serializeSnapshot(overLimit),
    (e: unknown) => {
      assert.ok(e instanceof ApiError)
      assert.equal((e.details as { code: string }).code, 'SNAPSHOT_TOO_LARGE')
      assert.equal((e.details as { limit: number }).limit, MAX_SNAPSHOT_BYTES)
      return true
    },
    '超限必须抛 SNAPSHOT_TOO_LARGE —— 截断成功会让客户端拿到半份数据还看不出来'
  )
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守的是：签名摘要确实是对这份字节算的。红了 = 客户端校验永远失败，或校验形同虚设
test('快照的 SHA256 跟内容对得上', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId } = await seed(s.pool)
  const snap = await buildSnapshot({ pool: s.pool, storage: s.storage, tokens: s.tokens }, farmId)
  const { bytes, sha256 } = serializeSnapshot(snap)
  const { createHash } = await import('node:crypto')
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256)
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})
