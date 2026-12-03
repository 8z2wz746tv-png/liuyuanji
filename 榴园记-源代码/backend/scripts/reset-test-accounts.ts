/**
 * 清空所有账号数据 + 建一个测试管理员账号。
 *
 * ⚠️ **这是破坏性操作，必须显式传 `--confirm`**。
 *    不加的话只打印"会删什么"然后退出 —— 清库不该是一条手滑的命令。
 *
 * ⚠️ **为什么不做成迁移的一部分**：迁移脚本对任何环境都要安全，
 *    生产库里不该因为跑了一次迁移就把几千个用户删掉。
 *    所以清理单独一个脚本，**要人明确跑**。
 *
 * 用法：
 *   node --experimental-strip-types scripts/reset-test-accounts.ts
 *   node --experimental-strip-types scripts/reset-test-accounts.ts --confirm
 *   node --experimental-strip-types scripts/reset-test-accounts.ts --confirm --phone 13900000000 --password shiliu2026
 */
// 什么时候跑：只在开发/测试库上手工跑；默认是**预演**（只报数），加 `--confirm` 才真清。
// 会删：`TABLES` 里 22 张表整表 `TRUNCATE ... CASCADE`（含 `users`/`farms`/媒体/会话）—— 注意 `admin_users` **不在其中**，管理员会留下；
//   清完再新建 1 行 `users` + 1 行 `user_settings`。
// 失败：整个清理在一个事务里，ROLLBACK + 非 0，不会留下清了一半的库。
import { Pool } from 'pg'

import { loadConfig } from '../src/config.ts'
import { phoneHmac } from '../src/modules/auth/otp.ts'
import { normalizePhone } from '../src/modules/auth/service.ts'
import { checkPasswordStrength, hashPassword } from '../src/modules/auth/password.ts'
import { loadDotenv } from '../src/shared/dotenv.ts'

loadDotenv('.')

const args = process.argv.slice(2)
const has = (f: string): boolean => args.includes(f)
const val = (f: string, d: string): string => {
  const i = args.indexOf(f)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1]! : d
}

const CONFIRM = has('--confirm')
const PHONE = val('--phone', '13900000000')
const PASSWORD = val('--password', 'shiliu2026')

/**
 * 要清的表。
 *
 * ⚠️ **`schema_migrations` 不在里面** —— 清了它，下次跑迁移会
 *    从头执行一遍，撞在已存在的表上。
 * ⚠️ **顺序无所谓**（用 `TRUNCATE ... CASCADE` 一把清），
 *    但**列全**很重要：漏一张表的话，它里面的行会指向
 *    已经不存在的用户 —— 下次查询直接外键报错。
 */
const TABLES = [
  'record_media', 'mutation_receipts', 'change_log', 'entity_tombstones',
  'media_strip_audit', 'media', 'operation_materials', 'harvests',
  'ledger_entries', 'tasks', 'observations', 'operations', 'scopes',
  'restore_plans', 'jobs', 'farms',
  'refresh_tokens', 'auth_sessions', 'refresh_replays',
  'otp_challenges', 'user_settings', 'users',
]

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL
  if (!url) {
    console.error('缺 DATABASE_URL_MIGRATE（或 DATABASE_URL）')
    process.exit(1)
  }
  const pool = new Pool({ connectionString: url, max: 4 })

  try {
    // 先报数 —— 让人看清要删多少
    const before: Record<string, number> = {}
    for (const t of TABLES) {
      const r = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${t}`)
      before[t] = Number(r.rows[0]!.n)
    }
    const total = Object.values(before).reduce((a, b) => a + b, 0)

    console.log('  将要清空的表：')
    for (const [t, n] of Object.entries(before)) {
      if (n > 0) console.log(`    ${t.padEnd(22)} ${n}`)
    }
    console.log(`  合计 ${total} 行`)

    if (!CONFIRM) {
      console.log('')
      console.log('  ⚠️ 这只是预演。确实要清就加 --confirm：')
      console.log('     node --experimental-strip-types scripts/reset-test-accounts.ts --confirm')
      return
    }

    const check = checkPasswordStrength(PASSWORD)
    if (!check.ok) {
      console.error(`  新建的管理员密码不合格：${check.message}`)
      process.exit(1)
    }

    // ⚠️ 先算哈希（56ms），在事务外
    const passwordHash = await hashPassword(PASSWORD)

    /**
     * ⚠️ **手机号要先规范化，再用服务层那个 `phoneHmac`** —— 这里踩了两次：
     *
     *    ① 我第一版写的是 SQL 里的 `digest($2,'sha256')` —— **错的**。
     *       服务层用的是 `createHmac('sha256', phoneIndexKey)`，**带密钥**。
     *
     *    ② 改成 `phoneHmac(PHONE, key)` 之后**还是登不上**：
     *       登录时服务层先 `normalizePhone()` 补成 **E.164**（`+86` 前缀），
     *       再对这个规范化结果算 HMAC。而我对**原始 11 位**算 ——
     *       两次的输入不是一个串，HMAC 自然对不上。
     *
     *       现象是"手机号或密码不对"，看起来像密码写错了，
     *       实际是**索引列对不上、`SELECT` 一行都查不到**。
     *
     *    ⚠️ 教训：**只要有一处"再实现一遍"，就会有第二处不一致**。
     *       所以这两个函数都从服务层 import，不在这里重写。
     */
    const normalized = normalizePhone(PHONE)
    if (normalized === null) {
      console.error(`  手机号格式不对：${PHONE}（要 11 位大陆号码，1[3-9] 开头）`)
      process.exit(1)
    }
    const pHmac = Buffer.from(phoneHmac(normalized, loadConfig().phoneIndexKey), 'hex')

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      // ⚠️ 一把清。`CASCADE` 是为了让"我漏列了某张依赖表"也能清干净，
      //    而不是留下悬空外键
      await client.query(`TRUNCATE ${TABLES.join(', ')} CASCADE`)

      const u = await client.query<{ id: string }>(
        `INSERT INTO users
           (id, phone_ciphertext, phone_hmac, terms_version, privacy_version, consented_at,
            password_hash, password_algo, password_updated_at)
         VALUES (
           gen_random_uuid(), $1, $2, 'v1', 'v1', now(), $3, 'scrypt-v1', now()
         ) RETURNING id`,
        // ⚠️ 两个都用**同一个** `normalized` —— 跟服务层一致
        [`PLAINTEXT_PENDING_KMS:${normalized}`, pHmac, passwordHash]
      )
      const userId = u.rows[0]!.id
      await client.query('INSERT INTO user_settings (user_id) VALUES ($1)', [userId])
      await client.query('COMMIT')

      const after = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM users')
      console.log('')
      console.log(`  已清空。现在用户数：${after.rows[0]!.n}`)
      console.log('')
      console.log('  测试管理员账号：')
      console.log(`    手机号  ${PHONE}`)
      console.log(`    密码    ${PASSWORD}`)
      console.log('')
      console.log('  ⚠️ 这个账号登进去还没有园子 —— 登录时会自动开一个。')
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  } finally {
    await pool.end()
  }
}

await main()
