/**
 * 农事纵向闭环：AC09 / AC12 / AC14 / AC21。
 * ⚠️ 全部真库、真事务、真 SQL 回读。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { OperationsService } from '../../src/modules/operations/service.ts'
import { ApiError } from '../../src/plugins/errors.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

// 夹具场景：用户 + 园子 + 根 plot（plotId 就等于 farmId，农事直接挂在这一层）
async function seed(pool: Pool) {
  const userId = randomUUID()
  const farmId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,label) VALUES ($1,$1,'plot','园')`, [farmId])
  return { farmId, userId, plotId: farmId }
}

// 请求体模板：只写必填三项，用例用 over 覆盖要测的那一格
const base = (scopeId: string, over: Record<string, unknown> = {}) => ({
  scopeId, kind: 'irrigation', occurredOn: '2026-03-01', ...over,
})

// 守：create 之后用**另一条连接**能读回同样的字段、occurredOn 不被时区挪一天；红了 = 只写进了事务内存或日期错位
test('AC09 · 创建 → 独立 GET 读回，字段一致（真库持久化）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, plotId } = await seed(pool)
  const svc = new OperationsService({ pool })

  const opId = randomUUID()
  const created = await svc.create({ farmId, userId, operationId: opId }, base(plotId, { kind: 'fertilize', note: '尿素 3 桶' }))
  assert.equal(created.ok, true, JSON.stringify(created))

  // ⚠️ **换一个连接**读 —— 证明是落库了，不是同一个事务里的内存
  const svc2 = new OperationsService({ pool: new Pool({ connectionString: url, max: 2 }) })
  const read = await svc2.get(farmId, created.ok ? created.entityId : '')
  assert.ok(read, '独立连接应该读得到')
  assert.equal(read.kind, 'fertilize')
  assert.equal(read.note, '尿素 3 桶')
  assert.equal(read.occurredOn, '2026-03-01', '作业日必须原样读回（不能被时区挪一天）')
  assert.equal(read.version, 1)
  await pool.end()
})

// 守：两个 version=1 的并发写只成功一条，另一条拿 VERSION_CONFLICT + currentVersion=2，库里内容是赢家那条；红了 = 后写的静默覆盖先写的
test('AC12 · 两设备持 version=1 并发合并 → 只有一条成功为 version=2，另一条 conflict 带最新内容', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 8 })
  const { farmId, userId, plotId } = await seed(pool)
  const svc = new OperationsService({ pool })
  const c = await svc.create({ farmId, userId, operationId: randomUUID() }, base(plotId))
  assert.equal(c.ok, true)
  const id = c.ok ? c.entityId : ''

  // ⚠️ 冲突是**抛 ApiError**，所以这里要把抛转成结果再统计
  const attempt = async (note: string) => {
    try {
      return { ok: true as const, r: await svc.replace({ farmId, userId, operationId: randomUUID() }, id, 1, base(plotId, { note })) }
    } catch (e) {
      return { ok: false as const, e }
    }
  }
  const [a, b] = await Promise.all([attempt('设备A'), attempt('设备B')])
  const okCount = [a, b].filter((x) => x.ok).length
  assert.equal(okCount, 1, `应该恰好一条成功，实际 ${okCount}`)
  const failed = a.ok ? b : a
  assert.ok(!failed.ok)
  assert.ok(failed.e instanceof ApiError)
  assert.equal(failed.e.code, 'VERSION_CONFLICT')
  assert.equal((failed.e.details as { currentVersion: number }).currentVersion, 2, '冲突要带服务器最新版本')

  // SQL 回读：version 恰好 2，且内容等于**成功那条**
  const r = await pool.query<{ version: number; note: string }>(`SELECT version, note FROM operations WHERE id=$1`, [id])
  assert.equal(r.rows[0]?.version, 2, `version 应该是 2，实际 ${r.rows[0]?.version}`)
  const winner = a.ok ? '设备A' : '设备B'
  assert.equal(r.rows[0]?.note, winner, '库里的内容应该等于成功那条（没有静默覆盖）')
  await pool.end()
})

// 守：拿过期 version 再改抛 VERSION_CONFLICT 并带 currentVersion，原内容不变；红了 = 客户端无法提示"先在别处改过了"
test('AC12 · 版本冲突返回 currentVersion，且**不静默覆盖**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, plotId } = await seed(pool)
  const svc = new OperationsService({ pool })
  const c = await svc.create({ farmId, userId, operationId: randomUUID() }, base(plotId))
  const id = c.ok ? c.entityId : ''
  await svc.replace({ farmId, userId, operationId: randomUUID() }, id, 1, base(plotId, { note: '第一次改' }))

  // 拿已经过期的 version=1 再改
  try {
    await svc.replace({ farmId, userId, operationId: randomUUID() }, id, 1, base(plotId, { note: '过期的改动' }))
    assert.fail('应该抛 VERSION_CONFLICT')
  } catch (e) {
    assert.ok(e instanceof ApiError)
    assert.equal(e.code, 'VERSION_CONFLICT')
    assert.equal((e.details as { currentVersion: number }).currentVersion, 2, '要告诉客户端服务器现在是第几版')
  }
  const r = await pool.query<{ note: string }>(`SELECT note FROM operations WHERE id=$1`, [id])
  assert.equal(r.rows[0]?.note, '第一次改', '过期的改动不能覆盖')
  await pool.end()
})

// 守：8 种非法输入全部 VALIDATION_FAILED 且 fieldErrors 点到对应字段，一条都不落库；红了 = 脏数据进表或用户不知道哪一格错
test('AC14 · 严格拒绝：空自定义名 / 预设带自定义名 / 未来作业日 / 非法类型', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, plotId } = await seed(pool)
  // 注入固定的"今天"，让"未来作业日"这条可测且不随日期漂
  const svc = new OperationsService({ pool, today: () => '2026-03-10' })

  const cases: [string, Record<string, unknown>, string][] = [
    ['other 但没写名字', { kind: 'other' }, 'customLabel'],
    ['other 名字太长', { kind: 'other', customLabel: '一二三四五六七八九十十一十二十三' }, 'customLabel'],
    ['预设类型带了自定义名', { kind: 'irrigation', customLabel: '不该有' }, 'customLabel'],
    ['未来作业日', { kind: 'irrigation', occurredOn: '2026-03-11' }, 'occurredOn'],
    ['非法类型', { kind: '乱写' }, 'kind'],
    ['作业日格式错', { kind: 'irrigation', occurredOn: '2026/03/01' }, 'occurredOn'],
    ['时长超范围', { kind: 'irrigation', durationMinutes: 99999 }, 'durationMinutes'],
    ['时刻格式错', { kind: 'irrigation', occurredTime: '25:99' }, 'occurredTime'],
  ]
  for (const [name, over, expectPath] of cases) {
    try {
      await svc.create({ farmId, userId, operationId: randomUUID() }, base(plotId, over))
      assert.fail(`「${name}」应该被拒`)
    } catch (e) {
      assert.ok(e instanceof ApiError, `${name}: 应该是 ApiError`)
      assert.equal(e.code, 'VALIDATION_FAILED', `${name}: 应该是 VALIDATION_FAILED`)
      const fe = (e.details as { fieldErrors: { path: string }[] }).fieldErrors
      assert.ok(fe.some((f) => f.path === expectPath), `「${name}」应该点名 ${expectPath}，实际 ${JSON.stringify(fe)}`)
    }
  }

  // SQL 回读：一条都没落库
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE farm_id=$1`, [farmId])
  assert.equal(n.rows[0]?.n, 0, `被拒的都不该落库，实际落了 ${n.rows[0]?.n} 条`)
  await pool.end()
})

// 守：软删后列表/普通 get 看不到、带 includeDeleted 能看到，恢复后回到列表，version 2→3；红了 = 删了还在列表里或恢复不回来
test('AC21 · 删除 → 列表排除 → 恢复 → 约束重做；version 每次 +1', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, plotId } = await seed(pool)
  const svc = new OperationsService({ pool })
  const c = await svc.create({ farmId, userId, operationId: randomUUID() }, base(plotId))
  const id = c.ok ? c.entityId : ''

  const del = await svc.remove({ farmId, userId, operationId: randomUUID() }, id, 1)
  assert.equal(del.ok, true, JSON.stringify(del))
  assert.equal(del.ok && del.version, 2)
  // 立即从列表排除
  assert.equal((await svc.list(farmId)).length, 0, '删除后应该立刻从列表排除')
  assert.equal(await svc.get(farmId, id), null, '普通读默认不含已删')
  // 但回收站里还在
  assert.ok(await svc.get(farmId, id, true), '回收站查询应该还能看到')

  const res = await svc.restore({ farmId, userId, operationId: randomUUID() }, id, 2)
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.ok && res.version, 3)
  assert.equal((await svc.list(farmId)).length, 1, '恢复后应该回到列表')
  await pool.end()
})

// 守：A 拿 B 的 scopeId 建农事抛 NOT_FOUND（不是 403），且 A 的园子里一条都没多；红了 = 能往别人园子写数据或暴露 id 存在
test('AC06 前置 · 跨 farm 的 scopeId 硬拒绝，且用 404 不泄漏存在性', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const a = await seed(pool)
  const b = await seed(pool)
  const svc = new OperationsService({ pool })
  try {
    // A 拿 B 的 plotId 建记录
    await svc.create({ farmId: a.farmId, userId: a.userId, operationId: randomUUID() }, base(b.plotId))
    assert.fail('跨 farm 应该被拒')
  } catch (e) {
    assert.ok(e instanceof ApiError)
    assert.equal(e.code, 'NOT_FOUND', '跨账号用 404，不用 403 泄漏存在性')
  }
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE farm_id=$1`, [a.farmId])
  assert.equal(n.rows[0]?.n, 0, '不该产生任何跨 farm 记录')
  await pool.end()
})
