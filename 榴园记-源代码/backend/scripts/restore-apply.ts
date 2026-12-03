/**
 * `npm run restore:apply -- --plan <planId> --confirm <planSha256> --owner <userId>`
 *
 * ⚠️ 规格 04 §7：
 *   > apply 只能恢复到**新 farm**，重新分配所有 ID 与外键
 *   > **同 plan 重复执行返回同一 newFarmId**
 *   > apply 需**受控运维身份和人类确认，不暴露公网接口**
 *
 * ⚠️ **这不是 API**。它跑在能连库的机器上，要求人显式给确认码。
 *    把它做成 HTTP 接口的话，"人类确认"那一步就没了。
 */
// 什么时候跑：`restore:check` 出了计划、人看过差异之后，手工跑一次；**不是 HTTP 接口**（保"人类确认"这一步）。
// 会写：新建一个 `farms` 行 + `scopes`/`observations`/`operations`/`ledger_entries`/`harvests`/`tasks` 等（全部新 ID）；
//   计划行本身在 `restore_plans`。同 plan 再跑一次返回同一个 newFarmId，不重复插。
// 失败：ROLLBACK + 非 0，不留半个果园。
import { readFile } from 'node:fs/promises'

import { Pool } from 'pg'

import { applyRestore } from '../src/restore/apply.ts'

const args = process.argv.slice(2)
function arg(name: string): string | null {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && i + 1 < args.length ? args[i + 1]! : null
}

const planId = arg('plan')
const confirm = arg('confirm')
const owner = arg('owner')
const file = arg('file')
if (!planId || !confirm || !owner || !file) {
  console.error('用法：npm run restore:apply -- --plan <planId> --confirm <planSha256> --owner <userId> --file <backup.json>')
  console.error('')
  console.error('⚠️ --file 是必需的：计划里不存文件内容（那会让表涨到几十 MB），')
  console.error('   apply 要重新读一次并核对 sha256 —— 保证 check 和 apply 是同一份文件。')
  process.exit(2)
}

const url = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL ?? ''
if (!url) { console.error('要 DATABASE_URL_MIGRATE'); process.exit(1) }
const operator = process.env.USER ?? process.env.OPERATOR ?? 'unknown'

const pool = new Pool({ connectionString: url, max: 2 })
try {
  const r = await applyRestore(
    { pool, ownerUserId: owner, readBackup: () => readFile(file) },
    planId, confirm, operator
  )
  console.log('')
  if (r.alreadyApplied) {
    // ⚠️ 说清"这次什么都没做"，不然运维以为又恢复了一份
    console.log('  这个计划**已经执行过**，没有重复恢复。')
    // ⚠️ 而且要说清**确认码这次没被校验** —— 见 restore/apply.ts 里 confirmVerified 的注释
    if (!r.confirmVerified) {
      console.log('')
      console.log('  ⚠️ 注意：因为计划已经执行过，**这次的 --confirm 没有被校验**。')
      console.log('     这次不会改动任何数据，所以不影响结果；但别把"命令没报错"当成"确认码是对的"。')
    }
  } else {
    console.log('  ── 恢复完成 ──────────────────────────────')
    for (const [k, v] of Object.entries(r.restored)) {
      console.log(`    ${k.padEnd(20)} ${v}`)
    }
    if (r.missingMedia.length > 0) {
      console.log('')
      console.log(`  ⚠️ ${r.missingMedia.length} 张照片**没有恢复**（备份不含二进制）`)
      console.log('     文字账本都在，照片需要重新上传。')
      console.log('     **没有编占位照片** —— 那会让人以为照片回来了。')
    }
  }
  console.log('')
  console.log(`  新果园 ID   ${r.newFarmId}`)
  if (r.archived) {
    // ⚠️ **必须说清"用户现在看不到它"** ——
    //    不然运维以为恢复完就完事了，而用户打开 App 什么都没变
    console.log('')
    console.log('  ⚠️ 这个园子**暂时是归档状态，用户看不到**。')
    console.log('     为什么这样：恢复的是**旧备份**，而用户可能正在用一个更新的园子 ——')
    console.log('     自动切换等于把他的新数据藏起来。')
    console.log('')
    console.log('     数据确认没问题之后，显式启用：')
    console.log(`       npm run restore:activate -- --farm ${r.newFarmId} --confirm ${r.newFarmId}`)
    console.log('     （启用会把原来的活园归档 —— **归档不是删除**，随时能换回来）')
  }
  console.log('')
} catch (e) {
  console.error(`✗ ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
} finally {
  await pool.end()
}
