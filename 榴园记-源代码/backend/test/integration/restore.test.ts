/**
 * 恢复：check 只读验证 → apply 恢复到**新 farm**。
 *
 * ⚠️ 端到端：**真的导出一份 → check → apply → 读回恢复出来的数据核对**。
 *    只测 check 不测 apply 的话，"导出的文件到底能不能用"这个问题没答案。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Pool } from 'pg'

import { buildExport, serializeExport } from '../../src/modules/jobs/export.ts'
import { LocalFsStorage } from '../../src/modules/media/storage.ts'
import { ApiError } from '../../src/plugins/errors.ts'
import { applyRestore } from '../../src/restore/apply.ts'
import { checkBackup } from '../../src/restore/check.ts'

  /**
   * ⚠️ **恢复用迁移角色（`shiliu_migrate`），不是应用角色** —— 这是设计要求：
   *    规格 04 §7「apply 需受控运维身份，不暴露公网接口」，所以 012 把
   *    `restore_plans` 写入和 `farms.UPDATE` 从应用角色收掉了。
   *    ⚠️ 用应用角色跑会全红（`permission denied`）——**那不是 bug，是权限在生效**。
   *    判据：这张表是"业务运行需要动的"还是"运维才动的"；`restore_plans` 属于后者。
   */
const url = process.env.DATABASE_URL_MIGRATE_FOR_TEST ?? process.env.DATABASE_URL_SUPER ?? ''

// 夹具场景：一个"老园"全套数据（园/片区/树 + 农事/收支/采收/任务各一条），用来验导出→恢复是否逐条搬过去
async function seed(pool: Pool) {
  const userId = randomUUID(); const farmId = randomUUID(); const blockId = randomUUID(); const treeId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,label) VALUES ($1,$1,'plot','老园')`, [farmId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label,cultivar) VALUES ($1,$2,'block',$3,'东片区','净皮甜')`, [blockId, farmId, farmId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label,planted_on,planting_precision) VALUES ($1,$2,'tree',$3,'第 01 株','2020-03-01','month')`, [treeId, farmId, blockId])
  await pool.query(
    `INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on,note) VALUES ($1,$2,$3,'fertilize','2026-03-01','施了尿素')`,
    [randomUUID(), farmId, blockId]
  )
  await pool.query(
    `INSERT INTO ledger_entries (id,farm_id,scope_id,direction,category,amount,occurred_on) VALUES ($1,$2,$3,'expense','material',88.50,'2026-03-01')`,
    [randomUUID(), farmId, blockId]
  )
  await pool.query(
    `INSERT INTO harvests (id,farm_id,scope_id,occurred_on,weight_kg) VALUES ($1,$2,$3,'2026-03-02',10.125)`,
    [randomUUID(), farmId, treeId]
  )
  await pool.query(
    `INSERT INTO tasks (id,farm_id,scope_id,title,due_on,status) VALUES ($1,$2,$3,'打药','2026-03-20','open')`,
    [randomUUID(), farmId, blockId]
  )
  return { farmId, userId, blockId, treeId }
}

/** 导出一份真文件到磁盘，返回路径和内容 */
// 夹具：真的导出一份备份写到磁盘（apply 时会再读这个文件），返回路径/字节/manifest
async function exportToFile(pool: Pool, storage: LocalFsStorage, farmId: string, dir: string) {
  const m = await buildExport({ pool, storage }, farmId)
  const { bytes } = serializeExport(m)
  const path = join(dir, `backup-${farmId}.json`)
  await writeFile(path, bytes)
  return { path, bytes, manifest: m }
}

// 夹具：迁移角色连接池（见上面权限说明）+ 临时目录里的本地存储；没有库就整组跳过
async function setup(t: { skip: (s: string) => void }) {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return null }
  const pool = new Pool({ connectionString: url, max: 8 })
  const dir = await mkdtemp(join(tmpdir(), 'shiliu-restore-'))
  return { pool, storage: new LocalFsStorage(dir), dir }
}

// 守：check 计数对、apply 建新 farm、五张表按 3/1/1/1/1 读回、原 farm 不动、ID 重映射、层级与种植精度保住、来源留痕；红了 = 备份文件其实不能用
test('端到端：导出 → check → apply → **恢复出来的数据能读回**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const src = await seed(s.pool)
  const { path } = await exportToFile(s.pool, s.storage, src.farmId, s.dir)

  // ① check
  const c = await checkBackup({ pool: s.pool }, path, src.userId)
  assert.equal(c.sourceFarmId, src.farmId)
  assert.equal(c.schemaVersion, 1)
  assert.equal(c.counts.scopes, 3, '园 + 片区 + 树')
  assert.equal(c.counts.operations, 1)
  assert.equal(c.counts.ledgerEntries, 1)
  assert.equal(c.counts.harvests, 1)
  assert.equal(c.counts.tasks, 1)
  const hard = c.diffs.filter((d) => d.kind !== 'MISSING_MEDIA')
  assert.deepEqual(hard, [], `不该有结构性问题：${JSON.stringify(hard)}`)

  // ② apply
  const r = await applyRestore(
    // ⚠️ 写清楚：`readBackup` 是"重新读那份文件"。
    //    我第一版写成 `(await import(...)).then(...)` —— 动态导入返回的是模块对象，
    //    没有 `.then`，报 `(intermediate value).then is not a function`。
    { pool: s.pool, ownerUserId: src.userId, readBackup: async () => readFile(path) },
    c.planId, c.planSha256, 'test-operator'
  )
  assert.notEqual(r.newFarmId, src.farmId, '**必须是新 farm**，不能覆盖原来的')
  assert.equal(r.restored.scopes, 3)
  assert.equal(r.restored.operations, 1)

  // ③ SQL 回读：新 farm 里的数据
  const cnt = await s.pool.query<{ s: number; o: number; l: number; h: number; tk: number }>(
    `SELECT (SELECT count(*) FROM scopes WHERE farm_id=$1)::int AS s,
            (SELECT count(*) FROM operations WHERE farm_id=$1)::int AS o,
            (SELECT count(*) FROM ledger_entries WHERE farm_id=$1)::int AS l,
            (SELECT count(*) FROM harvests WHERE farm_id=$1)::int AS h,
            (SELECT count(*) FROM tasks WHERE farm_id=$1)::int AS tk`,
    [r.newFarmId]
  )
  assert.deepEqual(cnt.rows[0], { s: 3, o: 1, l: 1, h: 1, tk: 1 }, `读回：${JSON.stringify(cnt.rows[0])}`)

  // ④ **原 farm 一点没动**（"只能恢复到新 farm"的意义）
  const orig = await s.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE farm_id=$1`, [src.farmId])
  assert.equal(orig.rows[0]?.n, 1, '原 farm 的记录必须原样还在')

  // ⑤ **ID 全部重映射**了 —— 恢复出来的 id 跟原来不同
  const newOp = await s.pool.query<{ id: string }>(`SELECT id FROM operations WHERE farm_id=$1`, [r.newFarmId])
  const oldOp = await s.pool.query<{ id: string }>(`SELECT id FROM operations WHERE farm_id=$1`, [src.farmId])
  assert.notEqual(newOp.rows[0]?.id, oldOp.rows[0]?.id, '**ID 必须重映射** —— 照搬的话恢复两次就撞主键')

  // ⑥ 层级关系保住了（树的 parent 是新片区的 id）
  const tree = await s.pool.query<{ parent_id: string; label: string; planting_precision: string }>(
    `SELECT parent_id, label, planting_precision FROM scopes WHERE farm_id=$1 AND kind='tree'`, [r.newFarmId]
  )
  const blk = await s.pool.query<{ id: string }>(`SELECT id FROM scopes WHERE farm_id=$1 AND kind='block'`, [r.newFarmId])
  assert.equal(tree.rows[0]?.parent_id, blk.rows[0]?.id, '树的上级要是**新**片区的 id')
  assert.equal(tree.rows[0]?.planting_precision, 'month', '种植精度要保住 —— 丢了就变成"确切到日"了')

  // ⑦ import 来源记下来了
  const farm = await s.pool.query<{ src: string; plan: string }>(
    `SELECT import_source AS src, imported_from_plan::text AS plan FROM farms WHERE id=$1`, [r.newFarmId]
  )
  assert.ok(/^restore:/.test(farm.rows[0]!.src), `来源要标出来：${farm.rows[0]!.src}`)
  assert.ok(/by:test-operator/.test(farm.rows[0]!.src), '要记谁执行的')
  assert.equal(farm.rows[0]?.plan, c.planId)

  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：同 plan 跑两次第二次 alreadyApplied 且 newFarmId 相同，imported_from_plan 只一行；红了 = 运维重跑一次就多出一个重复园子
test('AC · **同 plan 重复执行返回同一 newFarmId**，不重复恢复', async (t) => {
  const s = await setup(t)
  if (!s) return
  const src = await seed(s.pool)
  const { path } = await exportToFile(s.pool, s.storage, src.farmId, s.dir)
  const c = await checkBackup({ pool: s.pool }, path, src.userId)
  const deps = { pool: s.pool, ownerUserId: src.userId, readBackup: () => readFile(path) }

  const first = await applyRestore(deps, c.planId, c.planSha256, 'op')
  const second = await applyRestore(deps, c.planId, c.planSha256, 'op')
  assert.equal(second.alreadyApplied, true, '第二次要标 alreadyApplied')
  assert.equal(second.newFarmId, first.newFarmId, '**必须是同一个 newFarmId**')

  // SQL 回读：只建了 1 个新 farm
  const n = await s.pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM farms WHERE imported_from_plan = $1`, [c.planId]
  )
  assert.equal(n.rows[0]?.n, 1, '不该建出第二个 farm')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：确认码跟计划对不上就抛且一个 farm 都不建；红了 = 拿错确认码也能覆盖式恢复，人类确认那步形同虚设
test('AC · 确认码不对 → 拒绝（人类确认那一步不能跳过）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const src = await seed(s.pool)
  const { path } = await exportToFile(s.pool, s.storage, src.farmId, s.dir)
  const c = await checkBackup({ pool: s.pool }, path, src.userId)

  await assert.rejects(
    () => applyRestore({ pool: s.pool, ownerUserId: src.userId, readBackup: () => readFile(path) }, c.planId, 'b'.repeat(64), 'op'),
    (e: unknown) => e instanceof ApiError && /确认码跟计划对不上/.test(e.message)
  )
  // SQL 回读：一个 farm 都没建
  const n = await s.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM farms WHERE imported_from_plan=$1`, [c.planId])
  assert.equal(n.rows[0]?.n, 0, '被拒的不该建 farm')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：apply 时读到的字节与 check 时不是同一份就抛「不是同一份」；红了 = 检查的和恢复的不是一个文件，结论全部失效
test('AC · 文件跟 check 时不是同一份 → 拒绝', async (t) => {
  const s = await setup(t)
  if (!s) return
  const src = await seed(s.pool)
  const { path } = await exportToFile(s.pool, s.storage, src.farmId, s.dir)
  const c = await checkBackup({ pool: s.pool }, path, src.userId)

  // ⚠️ 模拟"check 的是 A 文件，apply 的是 B 文件"
  await assert.rejects(
    () => applyRestore(
      { pool: s.pool, ownerUserId: src.userId, readBackup: async () => Buffer.from('{"schemaVersion":1}')
    },
    c.planId, c.planSha256, 'op'),
    (e: unknown) => e instanceof ApiError && /不是同一份/.test(e.message)
  )
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：check 前后该 farm 与其农事计数不变，restore_plans 只多 1 行；红了 = 一次"只读"检查改了业务数据
test('AC · check **只读**：不动任何业务数据', async (t) => {
  const s = await setup(t)
  if (!s) return
  const src = await seed(s.pool)
  const { path } = await exportToFile(s.pool, s.storage, src.farmId, s.dir)

  // ⚠️ **只数这个 farm 自己的东西，不数全表**。
  //    我第一版查的是全表 `count(*) FROM farms` —— 全量跑时
  //    **别的测试文件在并发插入**，前后两次数字必然不同，
  //    于是"check 是只读的"这条断言随机失败。
  //    这跟 GC 那条是同一个病：**断言全局计数 = 断言环境**。
  const before = await s.pool.query<{ f: number; o: number; p: number }>(
    `SELECT (SELECT count(*) FROM farms WHERE id=$1)::int AS f,
            (SELECT count(*) FROM operations WHERE farm_id=$1)::int AS o,
            (SELECT count(*) FROM restore_plans)::int AS p`,
    [src.farmId]
  )
  await checkBackup({ pool: s.pool }, path, src.userId)
  const after = await s.pool.query<{ f: number; o: number; p: number }>(
    `SELECT (SELECT count(*) FROM farms WHERE id=$1)::int AS f,
            (SELECT count(*) FROM operations WHERE farm_id=$1)::int AS o,
            (SELECT count(*) FROM restore_plans)::int AS p`,
    [src.farmId]
  )
  assert.equal(after.rows[0]?.f, before.rows[0]?.f, 'check 不该改动这个 farm')
  assert.equal(after.rows[0]?.o, before.rows[0]?.o, 'check 不该改动这个 farm 的农事')
  // ⚠️ check **会**写一行 restore_plans（那是它的输出），所以 `p` 允许 +1 —— 但要如实说明
  assert.equal((after.rows[0]?.p ?? 0) - (before.rows[0]?.p ?? 0), 1, 'check 只该新增 1 行计划（它自己的输出）')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：对象文件缺失时 check 报 MISSING_MEDIA、apply 回 missingMedia 但文字账本照常恢复、且不建任何 media 行；红了 = 建占位照片假装恢复了
test('AC · **缺照片如实列进 missingMedia**，不编占位', async (t) => {
  const s = await setup(t)
  if (!s) return
  const src = await seed(s.pool)
  // 造一个被引用的媒体，但对象文件不存在
  const opId = (await s.pool.query<{ id: string }>(`SELECT id FROM operations WHERE farm_id=$1`, [src.farmId])).rows[0]!.id
  const mid = randomUUID()
  await s.pool.query(
    `INSERT INTO media (id,farm_id,uploaded_by,object_key,original_name,byte_size,mime_type,state,
                        processed_object_key,actual_sha256,pixel_count)
     VALUES ($1,$2,$3,$4,'x.png',100,'image/png','ready',$5,repeat('a',64),1)`,
    [mid, src.farmId, src.userId, `farms/${src.farmId}/${mid}.png`, `farms/${src.farmId}/${mid}.processed.png`]
  )
  await s.pool.query(
    `INSERT INTO record_media (farm_id,entity_type,entity_id,media_id,ordinal) VALUES ($1,'operation',$2,$3,0)`,
    [src.farmId, opId, mid]
  )

  const { path } = await exportToFile(s.pool, s.storage, src.farmId, s.dir)
  const c = await checkBackup({ pool: s.pool }, path, src.userId)
  assert.ok(c.diffs.some((d) => d.kind === 'MISSING_MEDIA'), `要报 MISSING_MEDIA：${JSON.stringify(c.diffs)}`)

  // ⚠️ 缺照片**不阻断** apply（规格：文字账本照常恢复）
  const r = await applyRestore({ pool: s.pool, ownerUserId: src.userId, readBackup: () => readFile(path) }, c.planId, c.planSha256, 'op')
  assert.ok(r.missingMedia.length > 0, '要如实报出来')
  assert.equal(r.restored.operations, 1, '**文字账本照常恢复**')

  // ⚠️ SQL 回读：**没有建任何 media 行**
  const n = await s.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM media WHERE farm_id=$1`, [r.newFarmId])
  assert.equal(n.rows[0]?.n, 0, '**一张占位照片都没建** —— 建了就是"假装恢复了"')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：把农事的 scope_id 改成不存在的 id 后 check 报 DANGLING_REFERENCE、apply 拒绝；红了 = 有结构性问题的备份被直接灌进来，库里留孤儿行
test('AC · 结构性问题（悬空外键）→ check 报出来，apply **拒绝**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const src = await seed(s.pool)
  const m = await buildExport({ pool: s.pool, storage: s.storage }, src.farmId)
  // ⚠️ 手工把一条农事的 scope_id 改成不存在的
  ;(m.entities.operations as Record<string, unknown>[])[0]!['scope_id'] = randomUUID()
  const { bytes } = serializeExport(m)
  const path = join(s.dir, 'broken.json')
  await writeFile(path, bytes)

  const c = await checkBackup({ pool: s.pool }, path, src.userId)
  assert.ok(c.diffs.some((d) => d.kind === 'DANGLING_REFERENCE'), `要报悬空引用：${JSON.stringify(c.diffs)}`)

  await assert.rejects(
    () => applyRestore({ pool: s.pool, ownerUserId: src.userId, readBackup: () => readFile(path) }, c.planId, c.planSha256, 'op'),
    (e: unknown) => e instanceof ApiError && /结构问题/.test(e.message),
    '有实质差异不能直接恢复 —— 让人显式处理'
  )
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：schemaVersion=99 时 check 报 SCHEMA_VERSION_UNKNOWN 而不是直接失败；红了 = 老/新备份只得到一句"检查失败"，没人知道是版本问题
test('AC · 认不出的 schemaVersion → check 报差异（不硬拒）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const src = await seed(s.pool)
  const m = await buildExport({ pool: s.pool, storage: s.storage }, src.farmId)
  const path = join(s.dir, 'v99.json')
  await writeFile(path, JSON.stringify({ ...m, schemaVersion: 99 }))
  const c = await checkBackup({ pool: s.pool }, path, src.userId)
  assert.ok(c.diffs.some((d) => d.kind === 'SCHEMA_VERSION_UNKNOWN'), '要报出版本不认 —— 比"check 失败"有用')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：用注入的"两小时前"生成计划后 apply 抛「已经过期」；红了 = 三天前的检查结果还能拿来恢复，计划里的结论早已不可信
test('AC · 计划**过期** → apply 拒绝', async (t) => {
  const s = await setup(t)
  if (!s) return
  const src = await seed(s.pool)
  const { path } = await exportToFile(s.pool, s.storage, src.farmId, s.dir)
  // ⚠️ 用**已过去的时刻**跑 check —— 计划生成时就过期
  const c = await checkBackup({ pool: s.pool, now: () => Date.now() - 2 * 3600 * 1000 }, path, src.userId)
  await assert.rejects(
    () => applyRestore({ pool: s.pool, ownerUserId: src.userId, readBackup: () => readFile(path) }, c.planId, c.planSha256, 'op'),
    (e: unknown) => e instanceof ApiError && /已经过期/.test(e.message)
  )
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：第二次乱码确认码也走幂等短路（alreadyApplied）但 confirmVerified=false；红了 = 让人以为确认码验过了，或者重跑一条成功命令直接报错
test('已应用的计划：幂等短路时**确认码不被校验**，但要如实报告（confirmVerified）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const src = await seed(s.pool)
  const { path } = await exportToFile(s.pool, s.storage, src.farmId, s.dir)
  const c = await checkBackup({ pool: s.pool }, path, src.userId)
  const deps = { pool: s.pool, ownerUserId: src.userId, readBackup: () => readFile(path) }

  const first = await applyRestore(deps, c.planId, c.planSha256, 'op')
  assert.equal(first.confirmVerified, true, '第一次要校验确认码')

  // ⚠️ 用一个**乱码确认码**再跑 —— 走幂等短路，不会拒绝
  //
  //    这是**故意的**：已应用的 plan 改不了任何东西，确认码没有保护对象，
  //    而运维重跑一条成功过的命令时，该看到"已经做过了"而不是报错。
  //
  //    ⚠️ 但**不能让他以为确认码验过了** —— `confirmVerified: false` 就是那个信号，
  //       CLI 会打一行字说明。
  const again = await applyRestore(deps, c.planId, 'f'.repeat(64), 'op')
  assert.equal(again.alreadyApplied, true)
  assert.equal(again.confirmVerified, false, '**必须如实说"这次没校验确认码"**')
  assert.equal(again.newFarmId, first.newFarmId)
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})
