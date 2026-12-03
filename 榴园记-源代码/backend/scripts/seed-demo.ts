/**
 * 第一次启动时灌入**演示数据**（农户账号 + 园子 + 记录 + 照片 + 后台内容 + 一个已发布包）。
 *
 * ⚠️ 只在**库是空的时候**灌一次：判断依据是"没有管理员也没有农户"。
 *    已经有数据就跳过 —— 否则升级部署时会往真库里掺演示数据。
 *
 * ⚠️ 为什么要这个：部署包原来只跑迁移 + 种 17 条建议，**没有农户账号**。
 *    现场打开 App 只能自己注册，园子空、一张照片都没有 —— 演示时是空壳，
 *    而且跟文档里写的"有一个演示农户"对不上。
 *
 * 种子文件由 `backend/scripts/gen-demo-seed.ts` 从开发库导出，随镜像放在 `/app/seed/`。
 * 里面只有**演示那一份**数据（开发库另有 700+ 个集成测试账号，那些不带走）。
 */
// 什么时候跑：新库第一次部署；判据是`admin_users` 与 `users` 都为空，否则整段跳过（升级部署不会掺演示数据）。
// 会写：把整份 `demo.sql` 灌进去，再补一条 `UPDATE users SET phone_hmac`；两句在同一个事务里。
// 失败：ROLLBACK + 打日志，**故意不拦启动** —— 起得来但数据不全，比整站起不来强。
import { createHmac } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { Pool } from 'pg'

import { normalizePhone } from '../src/modules/auth/service.ts'

/**
 * 种子在**两个位置之一**：
 * · 镜像里：`/app/backend/scripts` → `../../seed` = `/app/seed`（Dockerfile COPY 进去的）
 * · 仓库里：`backend/scripts` → `../../infra/seed`（打包脚本生成的）
 * ⚠️ 只写死一个的话，本地验证和容器里必有一边找不到（实测两边各挂过一次）。
 */
const SEED_CANDIDATES = [
  resolve(import.meta.dirname, '../../seed/demo.sql'),
  resolve(import.meta.dirname, '../../infra/seed/demo.sql'),
]
const SEED = SEED_CANDIDATES.find((p) => existsSync(p)) ?? SEED_CANDIDATES[0]!
const META = SEED.replace(/demo\.sql$/, 'demo-meta.json')
const url = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL

if (!url) {
  console.error('[seed-demo] 没有 DATABASE_URL，跳过')
  process.exit(0)
}

if (!existsSync(SEED)) {
  // ⚠️ 不是错误：有的构建（比如干净的 CI）没有演示数据种子，包照样能用，
  //    只是第一次打开时库是空的、要自己注册。
  console.log('[seed-demo] 这份镜像里没有 demo.sql（不影响启动，演示数据为空）')
  process.exit(0)
}

const pool = new Pool({ connectionString: url })
const client = await pool.connect()
try {
  const { rows } = await client.query<{ admins: number; users: number }>(
    `SELECT (SELECT count(*) FROM admin_users)::int AS admins, (SELECT count(*) FROM users)::int AS users`
  )
  const s = rows[0]
  if (s === undefined) throw new Error('查不到计数')
  if (s.admins > 0 || s.users > 0) {
    console.log(`[seed-demo] 库里已有数据（管理员 ${s.admins} / 农户 ${s.users}），跳过`)
    process.exit(0)
  }

  const sql = readFileSync(SEED, 'utf8')
  console.log('[seed-demo] 空库，灌演示数据…')
  /**
   * ⚠️ **整份 SQL 一次发**：pg 的简单查询协议支持多语句。
   *    逐条拆的话得自己处理分号出现在字符串里的情况（JSON 里全是引号），不值得。
   */
  await client.query('BEGIN')
  await client.query(sql)

  /**
   * ⚠️ **`phone_hmac` 必须按本机的 `PHONE_INDEX_KEY` 重算**。
   *    它是带 pepper 的 HMAC，种子是从开发库搬来的 —— 直接用的话，
   *    这台机器登录时会拿自己的 pepper 去查，查不到 → 农户报"手机号或密码不对"。
   *    （密码哈希是 scrypt、自带 salt，可移植，不用动。）
   *    `phone_ciphertext` 目前是 `PLAINTEXT_PENDING_KMS:<号码>`，也不依赖密钥。
   */
  const phoneKey = process.env.PHONE_INDEX_KEY ?? ''
  if (existsSync(META) && phoneKey !== '') {
    const meta = JSON.parse(readFileSync(META, 'utf8')) as { userId?: string; phone?: string }
    if (typeof meta.userId === 'string' && typeof meta.phone === 'string') {
      /**
       * ⚠️ **HMAC 的输入是归一化后的号码（`+86…`），不是用户敲的那 11 位**。
       *    登录时也是先归一化再算（`AuthService.login`），
       *    这里用裸号码算的话库里存的永远是另一个摘要 → 农户"手机号或密码不对"（实测踩过）。
       */
      const normalized = normalizePhone(meta.phone) ?? meta.phone
      const hmac = createHmac('sha256', phoneKey).update(normalized, 'utf8').digest()
      // ⚠️ **必须传 Buffer，不能传十六进制字符串**：`users.phone_hmac` 是 `bytea`，
      //    传字符串会被当成"这串字符本身的字节"存进去（变成 ASCII 十六进制），
      //    登录时拿 32 字节的 HMAC 去比永远对不上 → 农户报"手机号或密码不对"（实测踩过）。
      await client.query('UPDATE users SET phone_hmac = $1 WHERE id = $2', [hmac, meta.userId])
      console.log(`[seed-demo] 演示农户的 phone_hmac 已按本机密钥重算（${meta.phone}）`)
    }
  } else {
    console.warn('[seed-demo] ⚠️ 缺 demo-meta.json 或 PHONE_INDEX_KEY，演示户可能登录不上')
  }

  await client.query('COMMIT')

  const after = await client.query<{ admins: number; users: number; obs: number }>(
    `SELECT (SELECT count(*) FROM admin_users)::int AS admins,
            (SELECT count(*) FROM users)::int AS users,
            (SELECT count(*) FROM observations)::int AS obs`
  )
  const a = after.rows[0]
  console.log(`[seed-demo] 完成：管理员 ${a?.admins} / 农户 ${a?.users} / 识别记录 ${a?.obs}`)
} catch (e) {
  await client.query('ROLLBACK').catch(() => {})
  // ⚠️ 不因为种子失败就拦住启动：服务能起但数据不全，比整站起不来强。
  //    但必须**大声说出来**（现场排查看日志）。
  console.error('[seed-demo] ❌ 灌种子失败（服务会照常启动，但数据可能不全）：', e instanceof Error ? e.message : e)
} finally {
  client.release()
  await pool.end()
}
