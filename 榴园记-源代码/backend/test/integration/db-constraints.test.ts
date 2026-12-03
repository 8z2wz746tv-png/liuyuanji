/**
 * 数据库约束的**逐条**验证。
 *
 * ⚠️ 规格 §七：每个守门都要"注入一次违规、确认变红"。
 *
 * ⚠️ **为什么不用 psql 跑整个 .sql 文件**（我第一版就是那么写的，实测有问题）：
 *    `pg` 把多语句当一个 simple query 发，**第一条报错后面就不执行了** ——
 *    结果是"8 条约束只验到 1 条"，而测试还是绿的。这是**假通过**。
 *    改成每个 case 单独一次查询，8 条各自见红。
 *
 * ⚠️ 跑之前要有真 PostgreSQL 17（规格 01 §1 明令不许用 SQLite 替代）。
 *    没有 DATABASE_URL_TEST 时**明确 skip**，不静默通过。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { Pool } from 'pg'

const here = dirname(fileURLToPath(import.meta.url))
const url = process.env.DATABASE_URL_TEST ?? ''

/** 违规 case → 期望报出的约束名 */
const EXPECT: Record<string, string> = {
  '① 只有 lat 没有 lon': 'scopes_latlon_both_or_none',
  '② month 精度但不是当月 1 日': 'scopes_month_first_day',
  '③ fruit 缺 observation_id': 'scopes_fruit_fields',
  '④ plot 设 archived': 'scopes_archived_kind',
  '⑤ 合法的 block（**应通过**）': '', // 空 = 期望通过
  '⑥ 同 block 内 tree 重名': 'scopes_tree_label_uq',
  '⑦ 每 farm 第二个活 root plot': 'scopes_one_root_per_farm',
  '⑧ 跨 farm 的 parent': 'scopes_parent_fk',
  '⑨ version = 0': 'scopes_version_ck',
}


/**
 * 把 `sql/001-scope-constraints.sql` 按 `--@case <标题>` 切成一条条用例。
 * @param sql 那份 SQL 的全文（含 setup 段和 8 条违规段）
 * @returns `{ title, body }[]`；切不出东西时下一条测试的 case 数断言会直接红
 */
function parseCases(sql: string): { title: string; body: string }[] {
  return sql
    .split(/^--@case /m)
    .slice(1)
    .map((chunk) => {
      const nl = chunk.indexOf('\n')
      return { title: chunk.slice(0, nl).trim(), body: chunk.slice(nl + 1).trim() }
    })
}

// 用例正文直接读 SQL 文件：违规怎么写只在那一个地方，测试这边不重复抄
const cases = parseCases(readFileSync(join(here, 'sql', '001-scope-constraints.sql'), 'utf8'))

// 守的是：SQL 里的 case 与 EXPECT 表一一对应。红了 = 有人动了 SQL 用例没同步期望，
// 而下面那条会以为全都验过了 —— 这条就是防那种假通过
test('每个 case 都存在（防止改坏了 SQL 而测试静默少跑）', () => {
  assert.equal(cases.length, Object.keys(EXPECT).length + 1, `case 数对不上：${cases.map((c) => c.title).join(' | ')}`)
})

// 守的是：八条库约束逐条注入违规都真被拒，合法那条不误拒。
// 前提：DATABASE_URL_TEST 指向真 PostgreSQL 17（没有就 skip，不静默算过）。
// 红了 = 约束没生效、「合法」被误拒、或报的是另一条约束名
test('数据库约束逐条真的会拒', async (t) => {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST。要跑请给一个真 PostgreSQL 17 的连接串')
    return
  }
  const pool = new Pool({ connectionString: url, max: 1 })
  const client = await pool.connect()
  const results: { title: string; err: string | null }[] = []
  try {
    // ⚠️ setup 里的建用户/建园/建根 plot 会**真的落库**，
    //    所以外面包一个事务，最后统一回滚，不留数据。
    await client.query('BEGIN')
    for (const c of cases) {
      if (c.title === 'setup') {
        await client.query(c.body)
        continue
      }
      // 每个 case 前打 savepoint：违规会中断当前事务，靠它还原来接着跑
      await client.query('SAVEPOINT c')
      try {
        await client.query(c.body)
        results.push({ title: c.title, err: null })
      } catch (e) {
        results.push({ title: c.title, err: e instanceof Error ? e.message : String(e) })
      }
      await client.query('ROLLBACK TO SAVEPOINT c')
    }
  } finally {
    await client.query('ROLLBACK')
    client.release()
    await pool.end()
  }

  for (const [title, want] of Object.entries(EXPECT)) {
    const r = results.find((x) => x.title === title)
    assert.ok(r, `case 没跑到：${title}`)
    if (want === '') {
      assert.equal(r.err, null, `「${title}」应该通过，实际被拒：${r.err}`)
    } else {
      assert.ok(r.err !== null, `「${title}」应该被拒，实际通过了 —— 约束没生效`)
      assert.ok(r.err!.includes(want), `「${title}」报的是别的约束：${r.err}`)
    }
  }
})
