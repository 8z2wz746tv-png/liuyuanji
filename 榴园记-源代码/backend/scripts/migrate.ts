/**
 * 跑迁移的 CLI。**连的是迁移角色**（DATABASE_URL_MIGRATE），不是应用角色。
 * 规格 §5：应用角色对迁移表无写权限。
 */
// 什么时候跑：部署时（`api` 容器起服务之前）或手工建库之后；连的必须是**迁移角色** `DATABASE_URL_MIGRATE`。
// 会写：先建 pg-boss 的 `pgboss` schema，再往 `schema_migrations` 追加已应用的版本；不碰业务表。
// 失败：抛错并以非 0 退出 —— 迁移没过就别接着起服务（半迁移的库比停服更难收拾）。
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Pool } from 'pg'
import { PgBoss } from 'pg-boss'

import { loadDotenv } from '../src/shared/dotenv.ts'
import { loadMigrations, runMigrations } from '../src/shared/migrate.ts'

const here = dirname(fileURLToPath(import.meta.url))
const migrationsDir = join(here, '..', 'migrations')

// ⚠️ 用**共享**的加载器，不在这里手写一份 ——
//    手写的那份不处理引号和 `\n` 转义，PEM 密钥读进来是坏的。
//    实测：我把 .env 写好了，main.ts 读不到，因为加载逻辑只在这个文件里。
loadDotenv(here)

const url = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL
if (!url) {
  console.error('缺 DATABASE_URL_MIGRATE（或 DATABASE_URL）')
  process.exit(1)
}

console.log(`迁移目录 ${migrationsDir}，共 ${readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).length} 个文件`)

const pool = new Pool({ connectionString: url, max: 1 })
const client = await pool.connect()
try {
  /**
   * ⚠️ **先装 pg-boss 的 schema，再跑迁移**。顺序不能反。
   *
   *    迁移 011 会把 `pgboss` schema 的**使用权**授给应用角色 —— 它要求那个
   *    schema **已经存在**，不存在就直接 `RAISE EXCEPTION`。
   *    而 schema 是 pg-boss 自己 `start()` 时建的（那是 DDL，应用角色不该有这权限）。
   *
   *    ⚠️ 不补这一步的话，**全新数据库根本迁移不过去** ——
   *       011 的注释里写着"迁移脚本之后会带上这一步"，但一直没带。
   *       症状是部署时死在 011，而错误信息指向"先用迁移角色跑一次 queue.start()"，
   *       也就是要你手动跑一段别处没有的代码。
   *
   *    ⚠️ 幂等：pg-boss 的 `start()` 在 schema 已存在时是空操作，
   *       所以每次部署都跑一遍没关系。
   *    ⚠️ 用**迁移角色**的连接串（有 DDL 权限），不是应用角色。
   */
  console.log('装 pg-boss schema（幂等）…')
  const boss = new PgBoss({ connectionString: url, max: 1 })
  await boss.start()
  await boss.stop({ graceful: false })

  const r = await runMigrations(client, migrationsDir)
  console.log(`已应用: ${r.applied.length === 0 ? '(无)' : r.applied.join(', ')}`)
  console.log(`已存在: ${r.alreadyApplied.length === 0 ? '(无)' : r.alreadyApplied.join(', ')}`)
  const v = await client.query('SELECT version, name, applied_at FROM schema_migrations ORDER BY version')
  console.log('schema_migrations 现状:')
  for (const row of v.rows) console.log(`  ${row.version}  ${row.name}  ${row.applied_at.toISOString()}`)
} finally {
  client.release()
  await pool.end()
}
void loadMigrations
