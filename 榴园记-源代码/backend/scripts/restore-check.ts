/**
 * `npm run restore:check -- --file <backup.json> --owner <userId>`
 *
 * ⚠️ **只读**：除了写一行 `restore_plans`，不碰任何业务数据。
 *    所以运维可以拿一份可疑文件先 check，**没有任何风险**。
 */
// 什么时候跑：拿到一份备份文件**先跑它**，再决定要不要恢复。
// 会写：只往 `restore_plans` 插一行（计划 + 确认码 + 有效期），业务表一个字节不改。
// 退出码：0 无实质差异 / 3 有实质差异（缺照片不算）/ 1 出错 —— 脚本可以据此分支。
import { Pool } from 'pg'

import { checkBackup, PLAN_TTL_SECONDS, type Diff } from '../src/restore/check.ts'

const args = process.argv.slice(2)
function arg(name: string): string | null {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && i + 1 < args.length ? args[i + 1]! : null
}

const file = arg('file')
const owner = arg('owner')
if (!file || !owner) {
  console.error('用法：npm run restore:check -- --file <backup.json> --owner <userId>')
  process.exit(2)
}
const url = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL ?? ''
if (!url) { console.error('要 DATABASE_URL_MIGRATE'); process.exit(1) }

const pool = new Pool({ connectionString: url, max: 2 })
try {
  // ⚠️ owner 要**先验证存在** —— 不然 apply 时才发现用户不存在，
  //    那时已经建了 farm 行（虽然会回滚，但白折腾一趟）
  const u = await pool.query('SELECT 1 FROM users WHERE id = $1', [owner])
  if (u.rows.length === 0) {
    console.error(`✗ 找不到用户 ${owner}。恢复出来的果园要有主，先确认这个 userId`)
    process.exit(1)
  }

  const r = await checkBackup({ pool }, file, owner)
  console.log('')
  console.log('  ── 恢复预检 ──────────────────────────────')
  console.log(`  文件        ${file}`)
  console.log(`  大小        ${r.fileBytes} 字节`)
  console.log(`  sha256      ${r.fileSha256}`)
  console.log(`  来源 farm   ${r.sourceFarmId}`)
  console.log(`  Schema 版本 ${r.schemaVersion}`)
  console.log('')
  console.log('  实体计数')
  for (const [k, v] of Object.entries(r.counts)) {
    console.log(`    ${k.padEnd(20)} ${v}`)
  }
  console.log('')
  if (r.diffs.length === 0) {
    console.log('  差异        无')
  } else {
    console.log(`  差异        ${r.diffs.length} 处`)
    for (const d of r.diffs) {
      console.log(`    [${d.kind}] ${d.message}`)
    }
  }
  console.log('')
  console.log(`  计划 ID     ${r.planId}`)
  console.log(`  确认码      ${r.planSha256}`)
  console.log(`  有效期至    ${r.expiresAt}（${PLAN_TTL_SECONDS / 60} 分钟）`)
  console.log('')
  console.log('  要恢复的话：')
  console.log(`    npm run restore:apply -- --plan ${r.planId} --confirm ${r.planSha256} --owner ${owner}`)
  console.log('')

  // ⚠️ **有实质差异时退出码非 0** —— 让脚本能分支。
  //    缺照片不算实质差异（文字账本照常恢复，规格允许）
  const hard = r.diffs.filter((d: Diff) => d.kind !== 'MISSING_MEDIA')
  process.exit(hard.length > 0 ? 3 : 0)
} catch (e) {
  console.error(`✗ ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
} finally {
  await pool.end()
}
