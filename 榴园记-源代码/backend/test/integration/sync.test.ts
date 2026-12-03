/**
 * AC30 / AC31 / AC32：增量游标、不跳号、不可篡改、epoch 失效。
 */
import assert from 'node:assert/strict'
import crypto, { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { signCursor, verifyCursor } from '../../src/modules/sync/cursor.ts'
import { SyncService } from '../../src/modules/sync/service.ts'
import { ApiError } from '../../src/plugins/errors.ts'
import { runMutation } from '../../src/shared/mutation.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const KEY = 'test-sync-cursor-key-32-chars-long!!'

/**
 * 解游标 payload 的助手。
 * ⚠️ 原来我到处写 `payloadOf(x)` ——
 *    7 处，TS 全报 TS2352。写个助手既干净又能让断言失败时给出真原因。
 */
function payloadOf(raw: string): { farmId: string; syncEpoch: string; lastSeq: string; issuedAt: number } {
  const v = verifyCursor(raw, KEY)
  if (!v.ok) throw new Error(`游标验不过：${v.error}`)
  return v.payload
}

// 夹具场景：用户 + 园子（带 sync_epoch）+ 根 plot，游标里的 farmId/epoch 都取自这里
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

/** 造一条农事（走真写入口，产生 change_log） */
// 夹具：走真写入口造一条农事（顺带产生 change_log 行与 change_seq），返回实体 id
async function mkOp(pool: Pool, farmId: string, userId: string, day = '2026-03-01'): Promise<string> {
  const id = randomUUID()
  const c = await pool.connect()
  try {
    await runMutation(c, { farmId, userId, operationId: randomUUID() }, {
      entityType: 'operation', entityId: id, payload: { d: day }, version: 1, op: 'create', changedFields: ['kind'],
      apply: async (cl) => {
        await cl.query(`INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on) VALUES ($1,$2,$2,'irrigation',$3)`, [id, farmId, day])
        return {}
      },
    })
  } finally { c.release() }
  return id
}

// 守：签名游标验得过，改签名字符/换密钥/结构不对/lastSeq 非十进制整数一律 false；红了 = 客户端能自造游标跳到任意位置
test('游标：签名有效、改一个字符就废、换密钥就废', () => {
  const c = signCursor({ farmId: 'f1', syncEpoch: 'e1', lastSeq: '42', issuedAt: Date.now() }, KEY)
  const v = verifyCursor(c, KEY)
  assert.equal(v.ok, true)
  assert.equal(v.ok && v.payload.lastSeq, '42')

  // ⚠️ 改签名**中间**的字符。改最后一位可能是填充位，解码结果不变（见文件末尾注释）
  const sigAt = c.lastIndexOf('.') + 3
  assert.equal(verifyCursor(c.slice(0, sigAt) + (c[sigAt] === 'A' ? 'B' : 'A') + c.slice(sigAt + 1), KEY).ok, false)
  // 换密钥
  assert.equal(verifyCursor(c, 'another-key-32-chars-long!!!!!!!!').ok, false)
  // 结构不对
  assert.equal(verifyCursor('garbage', KEY).ok, false)
  assert.equal(verifyCursor('a.b.c', KEY).ok, false)
  // ⚠️ 自己造一个 lastSeq=1e5（非十进制整数串）
  const body = ['f1', 'e1', '1e5', String(Date.now())].map((x) => Buffer.from(x).toString('base64url')).join('.')
  const { createHmac } = crypto
  const sig = createHmac('sha256', KEY).update(body).digest('base64url')
  assert.equal(verifyCursor(`${body}.${sig}`, KEY).ok, false, 'lastSeq 必须是十进制整数串')
})

// 守：limit=2 时两页合起来恰好是 1,2,3（hasMore 先 true 后 false）；红了 = 增量同步漏条或重复
test('AC30 · 拉页不漏：3 条变更分成两页，合起来不重不漏', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new SyncService({ pool, cursorKey: KEY })
  for (let i = 0; i < 3; i++) await mkOp(pool, farmId, userId, `2026-03-0${i + 1}`)

  // 从 0 开始
  const start = svc.issue(farmId, (await pool.query<{ e: string }>('SELECT sync_epoch::text AS e FROM farms WHERE id=$1', [farmId])).rows[0]!.e, '0')
  const p1 = await svc.changes(farmId, verifyCursor(start, KEY).ok ? payloadOf(start) : (null as never), 2)
  assert.equal(p1.changes.length, 2)
  assert.equal(p1.hasMore, true, '还有第 3 条')
  const p2 = await svc.changes(farmId, verifyCursor(p1.nextCursor, KEY).ok ? payloadOf(p1.nextCursor) : (null as never), 2)
  assert.equal(p2.changes.length, 1)
  assert.equal(p2.hasMore, false)

  const all = [...p1.changes, ...p2.changes].map((c) => c.sequence)
  assert.deepEqual(all, ['1', '2', '3'], `合起来应该是 1,2,3，实际 ${all.join(',')}`)
  await pool.end()
})

// 守：没有新变更时 nextCursor 的 lastSeq 仍是 1（不退回去）；红了 = 客户端反复拉到同一批或卡在早先的位置
test('AC30 · 空页**不回退**游标', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new SyncService({ pool, cursorKey: KEY })
  await mkOp(pool, farmId, userId)
  const epoch = (await pool.query<{ e: string }>('SELECT sync_epoch::text AS e FROM farms WHERE id=$1', [farmId])).rows[0]!.e
  const start = svc.issue(farmId, epoch, '0')
  const p1 = await svc.changes(farmId, payloadOf(start), 10)
  assert.equal(p1.changes.length, 1)

  // 再拉一次（没有新更改）
  const p2 = await svc.changes(farmId, payloadOf(p1.nextCursor), 10)
  assert.equal(p2.changes.length, 0)
  assert.equal(payloadOf(p2.nextCursor).lastSeq, '1', '空页不能把游标退回去')
  await pool.end()
})

// 守：A 的游标用到 B 园上抛 SYNC_RESET_REQUIRED（410）；红了 = 能拿别人园子的游标读数据，或客户端不知道要重新全量
test('AC32 · 跨 farm 的游标 → SYNC_RESET_REQUIRED（410）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const A = await seed(pool)
  const B = await seed(pool)
  const svc = new SyncService({ pool, cursorKey: KEY })
  const aCursor = await svc.bootstrapCursor(A.farmId)
  await assert.rejects(
    () => svc.validate(aCursor, B.farmId),
    (e: unknown) => {
      assert.ok(e instanceof ApiError)
      assert.equal(e.code, 'SYNC_RESET_REQUIRED')
      return true
    },
    'A 的游标用在 B 上必须被拒'
  )
  await pool.end()
})

// 守：换 sync_epoch（模拟 PITR 切库）后旧游标抛 SYNC_RESET_REQUIRED；红了 = 恢复期间的数据被静默跳过
test('AC32 · epoch 变了（PITR 恢复）→ 旧游标失效', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId } = await seed(pool)
  const svc = new SyncService({ pool, cursorKey: KEY })
  const old = await svc.bootstrapCursor(farmId)

  // 模拟 PITR 切换：换 epoch
  await pool.query('UPDATE farms SET sync_epoch = gen_random_uuid() WHERE id = $1', [farmId])
  await assert.rejects(
    () => svc.validate(old, farmId),
    (e: unknown) => e instanceof ApiError && e.code === 'SYNC_RESET_REQUIRED',
    'epoch 变了旧游标必须失效 —— 否则会漏掉恢复期间的数据'
  )
  await pool.end()
})

// 守：签名对不上 → 400 VALIDATION_FAILED，签发超过 180 天 → 410 要求重新全量；红了 = 过期游标还能继续增量，或缺数据不报警
test('AC32 · 篡改的游标 → 400；超 180 天 → 410', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId } = await seed(pool)
  const epoch = (await pool.query<{ e: string }>('SELECT sync_epoch::text AS e FROM farms WHERE id=$1', [farmId])).rows[0]!.e
  const svc = new SyncService({ pool, cursorKey: KEY })

  // 篡改
  const good = svc.issue(farmId, epoch, '5')
  // ⚠️ **改签名段的中间字符，不是最后一个**。
  //    base64url 最后一个字符的末位是**填充位** —— 改它可能解码出**同样的字节**，
  //    签名照样验过，测试就随机失败。这个 bug 只在全量跑时偶发，
  //    单跑那个文件时是绿的。
  const sigStart = good.lastIndexOf('.') + 1
  const tampered = good.slice(0, sigStart + 5) + (good[sigStart + 5] === 'A' ? 'B' : 'A') + good.slice(sigStart + 6)
  assert.notEqual(tampered, good)
  await assert.rejects(
    () => svc.validate(tampered, farmId),
    (e: unknown) => e instanceof ApiError && e.code === 'VALIDATION_FAILED',
    '签名不对必须是 400'
  )
  // 超龄：签一个 200 天前的
  const old = signCursor({ farmId, syncEpoch: epoch, lastSeq: '5', issuedAt: Date.now() - 200 * 86400_000 }, KEY)
  await assert.rejects(
    () => svc.validate(old, farmId),
    (e: unknown) => e instanceof ApiError && e.code === 'SYNC_RESET_REQUIRED',
    '超过 180 天必须要求重新全量'
  )
  await pool.end()
})

// 守：同一游标拉两次，changes 完全一致；红了 = 客户端崩溃后重拉会拿到不同内容，本地库被写乱
test('AC31 · 同一页拉两次结果一致（依赖 version 幂等）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new SyncService({ pool, cursorKey: KEY })
  await mkOp(pool, farmId, userId)
  const epoch = (await pool.query<{ e: string }>('SELECT sync_epoch::text AS e FROM farms WHERE id=$1', [farmId])).rows[0]!.e
  const cur = svc.issue(farmId, epoch, '0')
  const a = await svc.changes(farmId, payloadOf(cur), 10)
  const b = await svc.changes(farmId, payloadOf(cur), 10)
  assert.deepEqual(a.changes, b.changes, '同一页拉两次必须完全一致 —— 客户端中途崩溃重拉靠这个')
  await pool.end()
})

// 守：软删在增量里是 action=delete + payload=null，但 entityId/version 都在；红了 = 客户端删不掉本地那条，或删错记录
test('AC31 · delete 的 payload 是 null，但标识字段都在', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new SyncService({ pool, cursorKey: KEY })
  const id = await mkOp(pool, farmId, userId)
  // 软删
  const c = await pool.connect()
  try {
    await runMutation(c, { farmId, userId, operationId: randomUUID() }, {
      entityType: 'operation', entityId: id, payload: { op: 'delete' }, version: 2, op: 'delete', changedFields: ['deletedAt'],
      apply: async (cl) => {
        await cl.query(`UPDATE operations SET deleted_at=now(), version=version+1 WHERE id=$1`, [id])
        return {}
      },
    })
  } finally { c.release() }

  const epoch = (await pool.query<{ e: string }>('SELECT sync_epoch::text AS e FROM farms WHERE id=$1', [farmId])).rows[0]!.e
  const page = await svc.changes(farmId, payloadOf(svc.issue(farmId, epoch, '0')), 10)
  const del = page.changes.find((x) => x.action === 'delete')
  assert.ok(del, '应该有一条 delete')
  assert.equal(del!.payload, null, 'delete 的 payload 必须是 null')
  assert.equal(del!.entityId, id, '标识字段要留着 —— 客户端靠它把本地那条删掉')
  assert.equal(del!.version, 2)
  await pool.end()
})

// 守：这条用例本身守的是"篡改测试该改哪一位"；红了说明 base64url 填充位前提变了，改动游标的用例要重挑位置
test('⚠️ base64url 末位是填充位：改它可能不改字节（我在这里写出过 flaky 测试）', () => {
  // 2026-10-14 实测：我原来用 `cursor.slice(0,-1) + 换一个字符` 来"篡改"游标，
  // 结果**偶尔全量跑时随机失败，单跑那个文件时是绿的**。
  //
  // 机制：43 个 base64url 字符 = 258 位，而 sha256 是 256 位 ——
  // **末尾 2 位被忽略**。所以末字符只差这 2 位时，解码出的 32 字节**完全相同**，
  // 签名照样验过。
  //
  // ⚠️ 这**不是安全漏洞**（改的是自己的游标，拿不到额外权限），
  //    但它让"篡改测试"变得不可靠 —— 一个有时绿有时红的守门等于没有。
  const AL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const digest = Buffer.alloc(32, 0x41)
  const b64 = digest.toString('base64url')
  assert.equal(b64.length, 43, '32 字节的 base64url 是 43 字符（无填充）')
  assert.equal(b64.length * 6, 258, '43×6 = 258 位，比 256 多 2 位')

  const lastIdx = AL.indexOf(b64.slice(-1))
  const sibling = AL[(lastIdx & 0b111100) | ((lastIdx + 1) & 0b11)]
  assert.notEqual(sibling, b64.slice(-1), '要找一个不同的字符')
  const swapped = b64.slice(0, -1) + sibling
  assert.equal(
    Buffer.from(swapped, 'base64url').equals(digest), true,
    '⚠️ 确认：改末字符可以解码出**完全相同的字节** —— 所以篡改测试不能改最后一位'
  )
  // ✅ 正确做法：改中间的字符（每一位都是有效位）
  const mid = 5
  const midSwapped = b64.slice(0, mid) + (b64[mid] === 'A' ? 'B' : 'A') + b64.slice(mid + 1)
  assert.equal(Buffer.from(midSwapped, 'base64url').equals(digest), false, '改中间的字符一定会改字节')
})
