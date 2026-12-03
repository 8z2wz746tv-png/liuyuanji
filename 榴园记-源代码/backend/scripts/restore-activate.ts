/**
 * `npm run restore:activate -- --farm <newFarmId> --confirm <farmId>`
 *
 * 把恢复出来的园子**启用**（归档 → 活），并**把原来的活园归档**。
 *
 * ⚠️ **为什么是单独一条命令，而不是恢复完自动切**：
 *    恢复的是旧备份。自动切的话，用户正在用的、**可能更新**的那个园子
 *    就被藏起来了 —— 而"藏起来"和"删掉"对用户来说是一回事。
 *
 *    所以拆成两步：先恢复（零风险，谁都不影响），
 *    人看过数据确认没问题，再显式启用。
 *
 * ⚠️ **要求 `--confirm` 把 farmId 再写一遍** —— 这是"人类确认"那个动作。
 *    启用会改用户看到的数据，不该是一条手滑就能跑的命令。
 */
// 什么时候跑：`restore:apply` 之后、数据确认没问题，显式启用那一个园子。
// 会写：`farms.archived` 两处 —— 先把该用户名下的活园置 true，再把新园置 false（同一事务）。
// 失败：ROLLBACK + 非 0。顺序反了会撞"一个用户只能有一个活园"的唯一索引。
import { Pool } from 'pg'

const args = process.argv.slice(2)
function arg(name: string): string | null {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && i + 1 < args.length ? args[i + 1]! : null
}
const farmId = arg('farm')
const confirm = arg('confirm')
if (!farmId || !confirm) {
  console.error('用法：npm run restore:activate -- --farm <newFarmId> --confirm <newFarmId>')
  process.exit(2)
}
if (farmId !== confirm) {
  console.error('✗ --confirm 要跟 --farm 一模一样 —— 这是"确认知道自己在做什么"那一步')
  process.exit(2)
}
const url = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL ?? ''
if (!url) { console.error('要 DATABASE_URL_MIGRATE'); process.exit(1) }

const pool = new Pool({ connectionString: url, max: 2 })
try {
  const target = await pool.query<{ owner_user_id: string; archived: boolean; import_source: string | null }>(
    `SELECT owner_user_id, archived, import_source FROM farms WHERE id = $1`, [farmId]
  )
  const t = target.rows[0]
  if (!t) { console.error(`✗ 找不到园子 ${farmId}`); process.exit(1) }
  if (!t.archived) { console.error('✗ 这个园子已经是活的，不用启用'); process.exit(0) }

  const owner = t.owner_user_id
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // ⚠️ 顺序：**先归档旧的，再启用新的**。
    //    反过来的话，中间那一刻有两个活园，撞唯一索引
    const old = await client.query<{ id: string }>(
      `UPDATE farms SET archived = true WHERE owner_user_id = $1 AND archived = false RETURNING id`, [owner]
    )
    await client.query(`UPDATE farms SET archived = false WHERE id = $1`, [farmId])
    await client.query('COMMIT')

    console.log('')
    console.log(`  已启用     ${farmId}`)
    if (old.rows.length > 0) {
      console.log(`  旧的归档了 ${old.rows.map((r) => r.id).join(', ')}`)
      console.log('  ⚠️ 归档**不是删除** —— 数据都在，用 --farm 可以换回来')
    } else {
      console.log('  之前没有活园，直接启用')
    }
    console.log('')
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
} catch (e) {
  console.error(`✗ ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
} finally {
  await pool.end()
}
