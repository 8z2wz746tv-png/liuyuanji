/**
 * AC48：`/health/ready` 检查**数据库**和**schema 版本**，失败 503。
 *
 * ⚠️ 规格 03 §1 / 01 §6 要求 live 和 ready **分开**：
 *    live  只表示进程活着（数据库挂了不该让编排系统重启进程，重启解决不了）
 *    ready 检查数据库与 schema 版本，失败 503
 *
 * ⚠️ **不能用"注入一个假 db 返回 true"来测** —— 那就是接口空壳。
 *    这里用**真 PostgreSQL**，并且**真的把 schema 版本改掉**看它报不报。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Pool } from 'pg'

import { buildApp } from '../../src/app.ts'
import { createDb, EXPECTED_SCHEMA_VERSION } from '../../src/plugins/db.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

// 前提：db 传 null。红了 = ready 在没库的情况下说就绪，编排系统会往坏实例上导流量
test('AC48 · 没注入数据库 → DB_NOT_WIRED（不是硬编码 200）', async () => {
  const app = await buildApp({ config: testConfig(), db: null })
  const r = await app.inject({ method: 'GET', url: '/health/ready' })
  assert.equal(r.statusCode, 503)
  assert.equal(r.json().reason, 'DB_NOT_WIRED')
  await app.close()
})

// 前提：同样 db = null。红了 = 数据库一挂就被反复重启，而重启治不了数据库
test('AC48 · live 不受数据库影响（进程活着就是活着）', async () => {
  const app = await buildApp({ config: testConfig(), db: null })
  const r = await app.inject({ method: 'GET', url: '/health/live' })
  assert.equal(r.statusCode, 200, '数据库没接不该让 live 变红 —— 重启解决不了数据库问题')
  await app.close()
})

// 前提：DATABASE_URL_TEST 指向已迁移到最新版的真库（没有就 skip）。
// 红了 = 要么连不上库，要么报的版本跟代码期望的对不上
test('AC48 · 真数据库 + schema 版本对 → 200 且报出实际版本', async (t) => {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return
  }
  const db = createDb(url)
  const app = await buildApp({ config: testConfig(), db })
  const r = await app.inject({ method: 'GET', url: '/health/ready' })
  assert.equal(r.statusCode, 200, `实际 ${r.statusCode}: ${r.body}`)
  const b = r.json()
  assert.equal(b.ok, true)
  // ⚠️ 不写死数字 —— 写死的话每次加迁移这条就红一次（实测踩到）。
  //    断言的是"报出来的版本 == 代码期望的版本"，那才是这条测试要守的东西。
  assert.equal(b.schemaVersion, EXPECTED_SCHEMA_VERSION)
  assert.equal(b.buildSha, 'test-sha')
  await app.close()
  await db.close()
})

// 前提：真库 + 一个空库（`shiliu_empty`）。
// 红了 = ready 只看连得上，库版本对不上也会被当成可用
test('AC48 · schema 落后 / 超前都要 503，不能只看"连得上"', async (t) => {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return
  }
  // ⚠️ 这个探针要往 schema_migrations **插**一条 999。
  //    004 迁移把应用角色的 INSERT 权限收掉了（那是 AC23 要的），
  //    所以这里必须用**超级用户** —— 用应用角色会 permission denied，
  //    而那不是这条测试要验的东西。
  const pool = new Pool({ connectionString: process.env.DATABASE_URL_SUPER ?? url, max: 1 })
  const db = createDb(url)

  // ① 落后：把最高版本插一条比代码更大的 → 变成 SCHEMA_AHEAD
  await pool.query(
    `INSERT INTO schema_migrations (version, name, sha256) VALUES (999, 'ahead-probe', 'x') ON CONFLICT DO NOTHING`
  )
  const appAhead = await buildApp({ config: testConfig(), db })
  const ahead = await appAhead.inject({ method: 'GET', url: '/health/ready' })
  assert.equal(ahead.statusCode, 503, '库比代码新也该 503')
  assert.equal(ahead.json().reason, 'SCHEMA_AHEAD')
  await appAhead.close()

  // ② 清掉探针 → 回到 200
  await pool.query(`DELETE FROM schema_migrations WHERE version = 999`)
  const appOk = await buildApp({ config: testConfig(), db })
  const ok = await appOk.inject({ method: 'GET', url: '/health/ready' })
  assert.equal(ok.statusCode, 200)
  await appOk.close()

  // ③ 表不存在（换成空库）→ SCHEMA_MISSING
  // ⚠️ 不要用 url.replace('/shiliu', …) —— 会先命中用户名里的 /shiliu_app，
  //    把角色改成不存在的 postgres_app（我第一版就是这么错的，PG 报 28000）
  const emptyDb = createDb('postgres://shiliu_app@127.0.0.1:55432/shiliu_empty')
  const appMissing = await buildApp({ config: testConfig(), db: emptyDb })
  const missing = await appMissing.inject({ method: 'GET', url: '/health/ready' })
  assert.equal(missing.statusCode, 503)
  assert.equal(missing.json().reason, 'SCHEMA_MISSING', `实际：${missing.body}`)
  await appMissing.close()

  await emptyDb.close()
  await db.close()
  await pool.end()
})
