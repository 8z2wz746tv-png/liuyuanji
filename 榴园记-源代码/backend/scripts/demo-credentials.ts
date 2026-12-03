/**
 * 演示账号收尾：给演示农户设**已知密码**（并按本机 pepper 重算 `phone_hmac`），
 * 再补一个后台管理员。
 *
 * ⚠️ 为什么农户这一步不能省：`seed-demo.ts` 灌的 `password_hash` 是**导出那台机器的**，
 *    明文没人知道 —— 种子农户因此登不进去。而密码哈希又不能写进 `demo.sql`：
 *    scrypt 每次加盐都不同，写死一份等于把某台机器上的哈希搬来搬去。
 *
 * ⚠️ 为什么不重写密码/归一化/建号逻辑：`hashPassword`、`normalizePhone`、`AdminService.create`
 *    全部 import 项目自己的实现。抄一份的话，scrypt 参数或校验规则一改，这里就静默对不上。
 *
 * ⚠️ 管理员必须在 seed **之后**建：`seed-demo` 见到 `admin_users` 非空就整段跳过。
 *    重跑时邮箱会撞 23505 —— 那是预期，不当失败。
 *
 * 用法（在 backend 下；密码可省，默认 Shiliu2026）：
 *   node --experimental-strip-types scripts/demo-credentials.ts [密码]
 *
 * 会写：`users` 一行的 `phone_hmac`+`password_hash`；`admin_users` 可能新增一行。
 * 退出码：0 成功（含"已存在"）；1 库连不上/农户行不存在；2 缺演示元数据。
 */
import { createHmac } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'

import { AdminService } from '../src/modules/admin/service.ts'
import { hashPassword } from '../src/modules/auth/password.ts'
import { normalizePhone } from '../src/modules/auth/service.ts'
import { loadDotenv } from '../src/shared/dotenv.ts'

const here = dirname(fileURLToPath(import.meta.url))
loadDotenv(here)

/** 演示数据元信息，由 seed-demo 导出时一并写出 */
interface DemoMeta {
  userId: string
  phone: string
}

const metaPath = join(here, '..', '..', 'infra', 'seed', 'demo-meta.json')
if (!existsSync(metaPath)) {
  // ⚠️ 这不是故障：infra/seed 是 gitignore 的（含真实手机号与照片），
  //    git clone 来的树里没有它。说清楚比抛栈好。
  console.error(`[demo] 没有 ${metaPath}`)
  console.error('[demo] 演示数据不在版本库里：要整目录拷贝项目，或先跑 seed-demo 导出')
  process.exit(2)
}

const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as DemoMeta
const password = process.argv[2] ?? 'Shiliu2026'
const phoneKey = process.env.PHONE_INDEX_KEY
if (!phoneKey) {
  console.error('[demo] 缺 PHONE_INDEX_KEY（backend/.env 里有）；不重算 phone_hmac 就登录不上')
  process.exit(1)
}
const url = process.env.DATABASE_URL ?? process.env.DATABASE_URL_MIGRATE
if (!url) {
  console.error('[demo] 缺 DATABASE_URL')
  process.exit(1)
}

const normalized = normalizePhone(meta.phone) ?? meta.phone
// ⚠️ 必须传 Buffer：`users.phone_hmac` 是 bytea，传十六进制字符串会变成 ASCII 字节，永远对不上
const hmac = createHmac('sha256', phoneKey).update(normalized, 'utf8').digest()
const hash = await hashPassword(password)

const pool = new Pool({ connectionString: url, max: 1 })
try {
  const r = await pool.query('UPDATE users SET phone_hmac = $1, password_hash = $2 WHERE id = $3', [
    hmac,
    hash,
    meta.userId,
  ])
  if (r.rowCount === 0) {
    console.error(`[demo] users 里没有 id=${meta.userId} —— 种子没灌进这个库，先跑 seed-demo`)
    process.exitCode = 1
  } else {
    console.log(`[demo] 演示农户 ${meta.phone} 的 phone_hmac 已重算，密码已设为 ${password}`)
  }

  const adminEmail = 'admin@shiliu.local'
  try {
    const id = await new AdminService({ pool }).create(adminEmail, password, '演示管理员')
    console.log(`[demo] 后台管理员建好了：${adminEmail}（id ${id}）`)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // ⚠️ 重跑时必然走到这里，不是错误
    if (msg.includes('已经有管理员')) console.log(`[demo] 后台管理员已存在，沿用：${adminEmail}`)
    else throw e
  }
} finally {
  await pool.end()
}
