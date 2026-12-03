/**
 * 迁移里的词表 vs 代码里的词表：**必须逐项一致**。
 *
 * ⚠️ 为什么要有这条：期别/来源类型在 SQL 的 CHECK 里是手抄的文本，
 *    而唯一出处是 `@shiliu/contracts`。抄错一个 id 的症状是**静默的**：
 *    代码给 `bud_break`（旧名字），SQL 白名单里没有 → 写库直接 500，
 *    或者反过来 SQL 里多了个代码不认的值 → 界面选不到、库里有。
 *
 * ⚠️ 历史上出过 `bud_break` 事故，靠人记是记不住的 —— 这条测试就是那道闸。
 * ⚠️ 它**读迁移文件文本**而不是连库查约束：连库只能验"当前这个库"，
 *    而迁移文件才是下一个人会改的东西。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
/**
 * ⚠️ **直接读 contracts 的源码**，不走 `@shiliu/contracts` 的 package exports：
 *    exports 指向 `dist/`（编译产物），改了 src 不重新 build 的话，
 *    守门验的是**旧的 dist**，注入验证永远绿（实测踩过）。
 */
import { STAGES } from '../../../packages/contracts/src/stages.ts'
import { SOURCE_TYPES } from '../../../packages/contracts/src/advice.ts'

// test/unit/ → backend/ 只有两层
const STAGE_IDS = STAGES.map((s) => s.id)

const MIGRATIONS = join(import.meta.dirname, '../../migrations')
const allSql = readdirSync(MIGRATIONS)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((f) => ({ file: f, text: readFileSync(join(MIGRATIONS, f), 'utf8') }))

/** 把 SQL 数组字面量里的字符串取出来：ARRAY['a'::text, 'b'::text] / IN ('a','b') */
function quotedIds(text: string): string[] {
  return [...text.matchAll(/'([a-z_]+)'(?:::text)?/g)].map((m) => m[1]!)
}

// 断言挂了 = SQL 白名单与 contracts 的期别对不上：要么写库 500，要么界面选不到
test('期别词表：迁移 CHECK 里的 id 与 STAGE_IDS 逐项一致', () => {
  const hits: { file: string; ids: string[] }[] = []
  for (const { file, text } of allSql) {
    // 只看 content_items_stages_ck 那条（白名单抄在这里）
    const at = text.indexOf('content_items_stages_ck')
    if (at < 0) continue
    const fragment = text.slice(at, at + 2000)
    const ids = quotedIds(fragment).filter((x): x is (typeof STAGE_IDS)[number] => (STAGE_IDS as readonly string[]).includes(x))
    if (ids.length > 0) hits.push({ file, ids })
  }
  assert.ok(hits.length > 0, '没找到期别白名单定义 —— 迁移改名了？这条守门要跟着改')

  for (const { file, ids } of hits) {
    const unique: string[] = [...new Set(ids)].sort()
    const expected: string[] = [...STAGE_IDS].sort()
    assert.deepEqual(
      unique,
      expected,
      `${file} 的期别白名单与 STAGE_IDS 不一致：多 ${unique.filter((x) => !expected.includes(x))}、少 ${expected.filter((x) => !unique.includes(x))}`
    )
  }
})

// 断言挂了 = 来源类型多抄/漏抄一个，这档资料的"来源"会被静默丢掉
test('来源类型词表：迁移 CHECK 里的 id 与 SOURCE_TYPES 逐项一致', () => {
  const hits: { file: string; ids: string[] }[] = []
  for (const { file, text } of allSql) {
    const at = text.indexOf('content_items_source_type_ck')
    if (at < 0) continue
    const fragment = text.slice(at, at + 1200)
    const ids = quotedIds(fragment).filter((x): x is (typeof SOURCE_TYPES)[number] => (SOURCE_TYPES as readonly string[]).includes(x))
    if (ids.length > 0) hits.push({ file, ids })
  }
  assert.ok(hits.length > 0, '没找到来源类型白名单定义 —— 迁移改名了？')

  for (const { file, ids } of hits) {
    const unique: string[] = [...new Set(ids)].sort()
    const expected: string[] = [...SOURCE_TYPES].sort()
    assert.deepEqual(
      unique,
      expected,
      `${file} 的来源类型白名单与 SOURCE_TYPES 不一致：多 ${unique.filter((x) => !expected.includes(x))}、少 ${expected.filter((x) => !unique.includes(x))}`
    )
  }
})
