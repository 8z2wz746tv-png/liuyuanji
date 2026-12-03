/**
 * 生成**演示数据种子**：让部署包第一次启动时，库里的内容跟开发机一致。
 *
 * ⚠️ 为什么需要它：部署包只跑迁移 + 种 17 条建议，**没有农户账号**。
 *    现场打开 App 只能自己注册、园子是空的、一张照片都没有 ——
 *    演示时评委看到的是空壳，而且"文档里说有一个农户账号"对不上。
 *
 * ⚠️ **只导出演示那一份数据**，不是整库 dump：
 *    开发库里有 700+ 个集成测试建的账号（每个测试建一个用户），
 *    整库带走的话农户台账会显示"776 户在用" —— 一眼假。
 *
 * ⚠️ 幂等：每行都 `ON CONFLICT DO NOTHING`，重复执行不会炸。
 *    但**只在库是空的时候才会被调用**（见 `backend/scripts/seed-demo.ts`）。
 *
 * 用法：
 *   node infra/gen-demo-seed.mjs            # 用默认 DEVELOPMENT 库
 *   DATABASE_URL=... node infra/gen-demo-seed.mjs
 */
// 什么时候跑：**打包前**在开发机上跑一次，产物写进 `infra/seed/` 由打包脚本带走；不在服务器上跑。
// 会写：只写本地 `infra/seed/demo.sql`、`demo-meta.json`、`infra/seed/media/**` —— 对数据库**只读**，一条 UPDATE/DELETE 都不发。
// 失败：找不到演示园子或它的 owner 就非 0 退出；照片缺了只计数跳过，不中断。
import { createWriteStream, existsSync, mkdirSync, cpSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'

// ⚠️ 放在 `backend/scripts/` 里是因为 `pg` 只装在 backend 的 node_modules：
//    放 `infra/` 下会 ERR_MODULE_NOT_FOUND（Node 按**脚本所在目录**解析依赖，
//    不是 cwd）。产物仍然写到 `infra/seed/`，由打包脚本拷进包里。
const OUT_DIR = resolve(import.meta.dirname, '../../infra/seed')
const MEDIA_OUT = resolve(OUT_DIR, 'media')
const SQL_OUT = resolve(OUT_DIR, 'demo.sql')

/** 演示农户的手机号 —— 打包时用它去库里找"到底导谁" */
const DEMO_PHONE = '13941591440'
/** 本地媒体存储根（跟 backend/.env 的 MEDIA_LOCAL_ROOT 一致） */
const MEDIA_ROOT = process.env.MEDIA_LOCAL_ROOT_LOCAL ?? '/Users/husky/.shiliu-media'

const url = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL ?? 'postgres://shiliu@127.0.0.1:55432/shiliu'
const pool = new Pool({ connectionString: url })

/** 去掉自增列（`admin_audit_log.id` 那种），否则 json_populate_record 会带上旧 id 撞 PK */
const SERIAL_COLS: Record<string, string[]> = { admin_audit_log: ['id'] }

async function rows(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const r = await pool.query(sql, params)
  return r.rows
}

/** 一行 → `INSERT ... SELECT * FROM json_populate_record(...)` */
function insertSql(table: string, row: Record<string, unknown>): string {
  const drop = new Set(SERIAL_COLS[table] ?? [])
  const clean = Object.fromEntries(Object.entries(row).filter(([k]) => !drop.has(k)))
  const json = JSON.stringify(clean).replace(/'/g, "''")
  return `INSERT INTO ${table} SELECT * FROM json_populate_record(NULL::${table}, '${json}'::json) ON CONFLICT DO NOTHING;`
}

const out = []
const note = (s: string): void => { out.push(`-- ${s}`) }

// ── 找演示园子（再反查它的农户）──
/**
 * ⚠️ 为什么按**园子 id**找而不是按手机号：`users.phone_hmac` 是带 pepper 的 HMAC，
 *    而库上没装 pgcrypto（`hmac()` 不存在）。按园子反查更稳，且演示园子就是那个。
 */
const DEMO_FARM_ID = process.env.DEMO_FARM_ID ?? '3049bc28-a71e-476e-9608-d030b4268c5f'

const farm = (await rows(`SELECT * FROM farms WHERE id = $1`, [DEMO_FARM_ID])).at(0) as
  | { id: string; owner_user_id: string }
  | undefined
if (!farm) {
  console.error(`❌ 找不到演示园子 ${DEMO_FARM_ID}（用 DEMO_FARM_ID=... 指定）`)
  process.exit(1)
}
const owner = (await rows(`SELECT * FROM users WHERE id = $1`, [farm.owner_user_id])).at(0) as
  | { id: string }
  | undefined
if (!owner) {
  console.error('❌ 园子的 owner 不在 users 表里')
  process.exit(1)
}

console.log(`导出演示农户 ${owner.id.slice(0, 8)}… 的园子 ${DEMO_FARM_ID.slice(0, 8)}…`)

// ── 依赖顺序：被引用的先来 ──
note('管理员账号（两个：王站长 / 管理员）')
for (const r of await rows('SELECT * FROM admin_users ORDER BY created_at')) out.push(insertSql('admin_users', r))

note(`农户账号（演示户 id=${owner.id}）`)
out.push(insertSql('users', owner))
for (const r of await rows('SELECT * FROM user_settings WHERE user_id = $1', [owner.id])) out.push(insertSql('user_settings', r))

note('园子')
out.push(insertSql('farms', farm))

note('园区层级（plot / block / tree / fruit）')
const scopes = await rows(
  // ⚠️ **按层级排**，不能按 kind 字母序：block 依赖 plot、tree 依赖 block、fruit 依赖 tree，
  //    字母序会把 block 排在 plot 前面 → `scopes_parent_fk` 违反（实测踩过）。
  `SELECT * FROM scopes WHERE farm_id = $1 AND deleted_at IS NULL
   ORDER BY CASE kind WHEN 'plot' THEN 1 WHEN 'block' THEN 2 WHEN 'tree' THEN 3 ELSE 4 END, created_at`,
  [DEMO_FARM_ID]
)
for (const r of scopes) out.push(insertSql('scopes', r))

note('农事记录、采收、收支')
for (const r of await rows('SELECT * FROM operations WHERE farm_id = $1 AND deleted_at IS NULL', [DEMO_FARM_ID])) out.push(insertSql('operations', r))
for (const r of await rows('SELECT * FROM harvests WHERE farm_id = $1 AND deleted_at IS NULL', [DEMO_FARM_ID])) out.push(insertSql('harvests', r))
for (const r of await rows('SELECT * FROM ledger_entries WHERE farm_id = $1 AND deleted_at IS NULL', [DEMO_FARM_ID])) out.push(insertSql('ledger_entries', r))

note('照片（先于 observations：observations.media_id 依赖它）')
const media = await rows(`SELECT * FROM media WHERE farm_id = $1 AND state = 'ready'`, [DEMO_FARM_ID])
for (const r of media) out.push(insertSql('media', r))

note('拍照识别记录 + 逐果明细')
const obs = await rows('SELECT * FROM observations WHERE farm_id = $1 AND deleted_at IS NULL', [DEMO_FARM_ID])
for (const r of obs) out.push(insertSql('observations', r))
const obsIds = obs.map((o) => o.id)
if (obsIds.length > 0) {
  for (const r of await rows('SELECT * FROM observation_fruits WHERE observation_id = ANY($1::uuid[])', [obsIds])) {
    out.push(insertSql('observation_fruits', r))
  }
}

note('记录与照片的挂接关系（依赖上面的 operation/observation/media 都在）')
for (const r of await rows('SELECT * FROM record_media WHERE farm_id = $1', [DEMO_FARM_ID])) out.push(insertSql('record_media', r))

note('后台内容：建议 / 资讯 / 政策 / 来源 / 区域观测 / 行情')
for (const r of await rows('SELECT * FROM sources ORDER BY created_at')) out.push(insertSql('sources', r))
for (const r of await rows('SELECT * FROM content_items ORDER BY created_at')) out.push(insertSql('content_items', r))
for (const r of await rows('SELECT * FROM region_observations ORDER BY created_at')) out.push(insertSql('region_observations', r))
for (const r of await rows('SELECT * FROM market_prices ORDER BY quoted_on')) out.push(insertSql('market_prices', r))

note('已发布的签名包（这样部署完手机上直接有内容，不用先点一次发布）')
for (const r of await rows(`SELECT * FROM content_releases WHERE version = (SELECT max(version) FROM content_releases) ORDER BY version`)) {
  out.push(insertSql('content_releases', r))
}

// ── 元信息：种子脚本要靠它重算 phone_hmac（那玩意跟部署密钥走，不能直接搬） ──
const meta: { userId: string; farmId: string; phone: string; adminEmails: string[] } = {
  userId: owner.id,
  farmId: DEMO_FARM_ID,
  phone: DEMO_PHONE,
  adminEmails: [],
}
for (const r of await rows('SELECT email FROM admin_users ORDER BY created_at')) meta.adminEmails.push(String(r.email))
createWriteStream(resolve(OUT_DIR, 'demo-meta.json'), 'utf8').end(JSON.stringify(meta, null, 2) + '\n')

// ── 写文件 ──
mkdirSync(OUT_DIR, { recursive: true })
const sql = `-- 自动生成，别手改：node infra/gen-demo-seed.mjs\n-- 演示数据种子（农户 + 园子 + 记录 + 照片 + 后台内容 + 一个已发布包）\n\n${out.join('\n')}\n`
createWriteStream(SQL_OUT, 'utf8').end(sql)
console.log(`✔ ${SQL_OUT}（${(Buffer.byteLength(sql) / 1024).toFixed(0)} KB，${out.length} 行）`)

// ── 照片文件 ──
let copied = 0
let bytes = 0
let skipped = 0
mkdirSync(MEDIA_OUT, { recursive: true })
for (const m of media) {
  for (const key of [m.object_key, m.processed_object_key]) {
    if (typeof key !== 'string' || key === '') continue
    const src = resolve(MEDIA_ROOT, key)
    const dst = resolve(MEDIA_OUT, key)
    if (!existsSync(src)) {
      skipped += 1
      continue
    }
    mkdirSync(resolve(dst, '..'), { recursive: true })
    cpSync(src, dst)
    copied += 1
    bytes += statSync(src).size
  }
}
console.log(`✔ ${MEDIA_OUT}（${copied} 个文件 / ${(bytes / 1024 / 1024).toFixed(1)} MB${skipped > 0 ? `，缺 ${skipped} 个` : ''}）`)

await pool.end()
