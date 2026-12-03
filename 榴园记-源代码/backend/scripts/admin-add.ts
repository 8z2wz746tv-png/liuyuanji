/**
 * 建一个后台管理员。
 *
 * ⚠️ **只能是 CLI，不能有 HTTP 接口**。
 *    那是个**引导问题**：第一个管理员从哪来？只能靠"有服务器访问权的人" ——
 *    而 HTTP 提供的"创建管理员"接口，**任何拿到有效管理员 token 的人都能再开一个**，
 *    等于权限无法回收（只能靠手工删库）。
 *
 * 用法：
 *   node scripts/admin-add.ts <邮箱> <密码> [名字]
 *
 * ⚠️ 密码走**命令行参数**，不进 shell 历史的话用引号包起来。
 *    ⚠️ 更好的做法是从 stdin 读（那样不进 `ps` 的输出），但那是后续优化 ——
 *       现在这台机器是运维本机，风险可接受。**不写进任何日志**。
 */
// 什么时候跑：首次部署建第一个管理员、或事后补建；只能在能连库的机器上手工跑（**故意没有 HTTP 接口**）。
// 会写：`admin_users` 一行（`password_hash` 存 scrypt 结果，明文不落库、不进日志）。
// 失败：打印原因并非 0 退出；单条 INSERT，不会留下半个账号。
import { Pool } from 'pg'

import { AdminService } from '../src/modules/admin/service.ts'
import { loadDotenv } from '../src/shared/dotenv.ts'

import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
loadDotenv(here)

const [email, password, displayName] = process.argv.slice(2)
if (!email || !password) {
  console.error('用法：node scripts/admin-add.ts <邮箱> <密码> [名字]')
  console.error('  例：node scripts/admin-add.ts boss@xx.local "Str0ng-Passw0rd" "王站长"')
  process.exit(2)
}

// ⚠️ 用**应用角色**建（`DATABASE_URL`）：管理员表就是应用要读写的表，
//    用迁移角色建的话，跑起来才发现应用角色没权限。
//    而 `018_admin_users.sql` 里已经显式授过权。
const url = process.env.DATABASE_URL ?? process.env.DATABASE_URL_MIGRATE ?? ''
if (!url) {
  console.error('要 DATABASE_URL（或 DATABASE_URL_MIGRATE）')
  process.exit(1)
}

const pool = new Pool({ connectionString: url, max: 1 })
try {
  const svc = new AdminService({ pool })
  const id = await svc.create(email, password, displayName ?? email)
  // ⚠️ **不打印密码**。只告诉建好了、id 是多少。
  console.log(`  ✓ 管理员建好了：${email.trim().toLowerCase()}（id ${id}）`)
  console.log('    现在可以用它登录后台了。')
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e)
  console.error(`  ❌ ${msg}`)
  process.exit(1)
} finally {
  await pool.end()
}
