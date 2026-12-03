/**
 * 片区/树的删除约束 —— 规格 02 §2.1 第 7/8/9 条。
 *
 * ⚠️ 第 7 条那句「**含回收站记录**」最容易漏：
 *    只看活跃记录的话，删掉一条农事（进回收站）再删片区会成功，
 *    然后恢复那条农事时它的 scope_id 指向一个已删的片区 —— **恢复出孤儿**。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { checkScopeDeletable, checkScopeRestorable } from '../../src/modules/farms/service.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

// 夹具场景：用户 + 园子（根 plot）+ 一个片区「东片区」，删除检查就以这个片区为对象
async function seed(pool: Pool) {
  const userId = randomUUID(); const farmId = randomUUID(); const blockId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,label) VALUES ($1,$1,'plot','园')`, [farmId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label) VALUES ($1,$2,'block',$3,'东片区')`, [blockId, farmId, farmId])
  return { farmId, userId, blockId }
}

// 守：根 plot 一律不可删并给出中文理由；红了 = 用户能把整个园子删掉，所有业务行变成孤儿
test('第 7 条 · 园子不能删', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 4 })
  const { farmId } = await seed(pool)
  const c = await pool.connect()
  try {
    const why = await checkScopeDeletable(c, farmId, farmId)
    assert.ok(why, '园子应该不可删')
    assert.ok(/园子不能删除/.test(why!), `提示要说清：${why}`)
  } finally { c.release() }
  await pool.end()
})

// 守：片区下面还有 1 棵活树时拒绝，并说清还有几个；红了 = 删片区把树一起变成孤儿
test('第 7 条 · 有活跃子节点时不能删', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 4 })
  const { farmId, blockId } = await seed(pool)
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label) VALUES ($1,$2,'tree',$3,'第 01 株')`, [randomUUID(), farmId, blockId])
  const c = await pool.connect()
  try {
    const why = await checkScopeDeletable(c, farmId, blockId)
    assert.ok(why && /还有 1 个没删的树/.test(why), `应该说清还有几棵：${why}`)
  } finally { c.release() }
  await pool.end()
})

// 守：只挂在**已软删**农事上的片区也不能删（提示要点明"含回收站"）；红了 = 恢复那条农事时指向已删片区
test('第 7 条 · **有回收站记录**也不能删（否则恢复出孤儿）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 4 })
  const { farmId, blockId } = await seed(pool)
  // 建一条**已经软删**的农事挂在片片上
  const opId = randomUUID()
  await pool.query(
    `INSERT INTO operations (id,farm_id,scope_id,kind,occurred_on,deleted_at) VALUES ($1,$2,$3,'irrigation','2026-03-01',now())`,
    [opId, farmId, blockId]
  )
  const c = await pool.connect()
  try {
    const why = await checkScopeDeletable(c, farmId, blockId)
    assert.ok(why, '有回收站记录时应该不可删')
    assert.ok(/含回收站/.test(why!), `提示要点明含回收站：${why}`)
  } finally { c.release() }
  await pool.end()
})

// 守：有采收历史时提示改用「归档」；红了 = 历史数据被连带删掉，或用户只看到一句看不懂的拒绝
test('第 7 条 · 有历史的地块提示用归档而不是删除', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 4 })
  const { farmId, blockId } = await seed(pool)
  await pool.query(`INSERT INTO harvests (id,farm_id,scope_id,occurred_on,weight_kg) VALUES ($1,$2,$3,'2026-03-01',10.000)`, [randomUUID(), farmId, blockId])
  const c = await pool.connect()
  try {
    const why = await checkScopeDeletable(c, farmId, blockId)
    assert.ok(why && /归档/.test(why), `有历史应该说"用归档"：${why}`)
  } finally { c.release() }
  await pool.end()
})

// 守：全园只剩一个片区时拒绝删除；红了 = 园子里没有片区这一层，树无处可挂
test('第 8 条 · 最后一个活 block 不能删', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 4 })
  const { farmId, blockId } = await seed(pool)
  const c = await pool.connect()
  try {
    const why = await checkScopeDeletable(c, farmId, blockId)
    assert.ok(why && /最后一个片区/.test(why), `应该说清是最后一个：${why}`)
  } finally { c.release() }
  await pool.end()
})

// 守：补一个空片区后，原来那个空片区返回 null（可删）；红了 = 检查过严，用户永远删不掉误建的片区
test('第 8 条 · 不是最后一个、且无子无历史 → 可以删', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 4 })
  const { farmId, blockId } = await seed(pool)
  // 再建一个空片区，这样东片区就不是最后一个了
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label) VALUES ($1,$2,'block',$3,'西片区')`, [randomUUID(), farmId, farmId])
  const c = await pool.connect()
  try {
    assert.equal(await checkScopeDeletable(c, farmId, blockId), null, '空片区应该可删')
  } finally { c.release() }
  await pool.end()
})

// 守：树和片区都软删后恢复树要给「先恢复上级」；红了 = 恢复出一条挂在已删分支上的孤儿
test('第 8 条 · 恢复前父级已删 → 拒绝恢复', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 4 })
  const { farmId, blockId } = await seed(pool)
  const treeId = randomUUID()
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label) VALUES ($1,$2,'tree',$3,'第 01 株')`, [treeId, farmId, blockId])
  // 把树软删，再把片区也软删（绕过检查，模拟"先删树、再删片区"之后的局面）
  await pool.query(`UPDATE scopes SET deleted_at=now(), version=version+1 WHERE id=$1`, [treeId])
  await pool.query(`UPDATE scopes SET deleted_at=now(), version=version+1 WHERE id=$1`, [blockId])

  const c = await pool.connect()
  try {
    const why = await checkScopeRestorable(c, farmId, treeId)
    assert.ok(why && /上级地块已被删除/.test(why), `应该提示先恢复上级：${why}`)
  } finally { c.release() }
  await pool.end()
})

// 守：父级归档时同样拒绝恢复并提示先解除归档；红了 = 活记录挂进归档分支，列表里两个层级都看不到它
test('第 8 条 · 父级已归档 → 也拒绝恢复', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 4 })
  const { farmId, blockId } = await seed(pool)
  const treeId = randomUUID()
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label) VALUES ($1,$2,'tree',$3,'第 01 株')`, [treeId, farmId, blockId])
  await pool.query(`UPDATE scopes SET deleted_at=now(), version=version+1 WHERE id=$1`, [treeId])
  await pool.query(`UPDATE scopes SET archived=true, version=version+1 WHERE id=$1`, [blockId])

  const c = await pool.connect()
  try {
    const why = await checkScopeRestorable(c, farmId, treeId)
    assert.ok(why && /已归档/.test(why), `应该提示先解除归档：${why}`)
  } finally { c.release() }
  await pool.end()
})
