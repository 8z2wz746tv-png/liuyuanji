/**
 * 管理员账号。**跟农户账号零交集** —— 不同的表、不同的登录入口、不同的 token。
 * 见 `018_admin_users.sql` 文件头那三条理由。
 */
import { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import { PASSWORD_ALGO, PASSWORD_MAX, PASSWORD_MIN, hashPassword, verifyPassword } from '../auth/password.ts'

/**
 * 给"邮箱不存在"的登录请求做等时验证的固定假哈希。
 *
 * ⚠️ 必须有，理由跟农户那边一模一样：scrypt 要跑 56ms，
 *    直接返回的话"邮箱不存在"几毫秒就回了，**靠响应时间就能枚举出有哪些管理员**。
 *    它对应的明文是随机字节、没人知道，所以永远验不过。
 */
const DUMMY_HASH = [
  'scrypt', '32768', '8', '1',
  'YWRtaW5kdW1teXNhbHRmb3JlcXVhbHRpbWV2ZXJpZnk',
  'YWRtaW5kdW1teWhhc2h2YWx1ZW5vdHJlYWwwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA9',
].join('$')

/** ⚠️ 跟农户一样的锁定策略：连续 5 次失败锁 15 分钟 */
const MAX_FAILED = 5
const LOCK_MS = 15 * 60_000

/** `admin_users` 的公开字段（**不含** password_hash） */
export interface AdminRow {
  id: string
  email: string
  display_name: string
  role: string
  status: string
}

/** `AdminService` 的依赖：连接池 + 可注入时钟 */
export interface AdminServiceDeps {
  pool: Pool
  now?: () => number
}

/**
 * 管理员账号的登录与读取。表是 `admin_users`，跟 `users`（农户）零交集。
 *
 * @sideEffect 登录会写 `admin_users.failed_logins` / `locked_until`（锁定与清零）；
 *   其它方法只读
 */
export class AdminService {
  /**
   * ⚠️ 显式字段赋值，不用参数属性 —— `erasableSyntaxOnly` 不允许（见 admin/token.ts）。
   */
  private readonly pool: Pool
  private readonly now: () => number

  constructor(deps: AdminServiceDeps) {
    this.pool = deps.pool
    this.now = deps.now ?? (() => Date.now())
  }

  /**
   * 登录。**失败一律同一个错**。
   *
   * ⚠️ 不区分"邮箱不存在"和"密码不对"：分开写就泄漏了"这个邮箱是不是管理员" ——
   *    而"谁是后台管理员"本身就是不该公开的信息（比农户手机号更敏感）。
   *    这条跟农户那边 `BAD_CREDENTIALS` 的话术口径一致。
   */
  /**
   * @param email 后台登录表单的邮箱，来自 `POST /api/v1/admin/login` 的 body；内部转小写再查
   * @param password 明文密码，只用于跟 `admin_users.password_hash` 比（scrypt）
   * @returns `{id,email,displayName,role}`；路由拿 `id` 去签 token 并回给后台前端
   * @sideEffect 失败累计 `failed_logins`（满 5 次写 `locked_until` = 现在 + 15 分钟）；
   *   成功清零两者
   */
  async login(email: string, password: string): Promise<{ id: string; email: string; displayName: string; role: string }> {
    // ⚠️ 邮箱**必须归一化成小写**再查 —— 表上的唯一约束和 CHECK 都是小写口径，
    //    不归一的话 `Admin@` 查不到（用户以为密码错了，其实是大小写）。
    const normalized = email.trim().toLowerCase()

    const r = await this.pool.query<{
      id: string
      email: string
      display_name: string
      role: string
      status: string
      password_hash: string
      failed_logins: number
      locked_until: Date | null
    }>(
      `SELECT id, email, display_name, role, status, password_hash, failed_logins, locked_until
         FROM admin_users WHERE email = $1`,
      [normalized]
    )
    const row = r.rows[0]

    // ⚠️ 邮箱不存在时**也要算一次 scrypt**（用假哈希），否则响应时间就把管理员枚举出来了
    const stored = row?.password_hash ?? DUMMY_HASH

    // ⚠️ 锁定期内**照样走一次 scrypt**：不然"锁定"和"没这个邮箱"的响应时间不一样，
    //    又是一个可枚举的侧信道。
    const locked = row?.locked_until != null && row.locked_until.getTime() > this.now()
    const ok = await verifyPassword(password, stored)

    if (row === undefined || !ok || locked) {
      if (row !== undefined && !locked) {
        // ⚠️ **失败计数要落库**，不然"错 5 次锁 15 分钟"永远不生效。
        //    达到上限才设 `locked_until`，顺便把计数清零（下一轮重新数）。
        const next = row.failed_logins + 1
        if (next >= MAX_FAILED) {
          await this.pool.query(
            `UPDATE admin_users SET failed_logins = 0, locked_until = $2, updated_at = now() WHERE id = $1`,
            [row.id, new Date(this.now() + LOCK_MS)]
          )
        } else {
          await this.pool.query(`UPDATE admin_users SET failed_logins = $2, updated_at = now() WHERE id = $1`, [row.id, next])
        }
      }
      throw new ApiError('BAD_CREDENTIALS', {
        message: '邮箱或密码不对',
        hint: '检查一下。连续错 5 次会锁 15 分钟',
      })
    }

    if (row.status !== 'active') {
      throw new ApiError('ACCOUNT_LOCKED', { message: '这个账号被停用了', hint: '找另一个管理员给你开' })
    }

    // ⚠️ 登录成功**清零计数**，不然偶尔打错几次就永久接近锁定
    await this.pool.query(
      `UPDATE admin_users SET failed_logins = 0, locked_until = NULL, updated_at = now() WHERE id = $1`,
      [row.id]
    )

    return { id: row.id, email: row.email, displayName: row.display_name, role: row.role }
  }

  /** 按 id 取。⚠️ 每次都查库 —— token 里只有 id，"这个人还是不是管理员"要以库为准 */
  /**
   * @param id token 里的 `sub`（管理员 id），来自 `makeRequireAdmin` 解出的 claims
   * @returns 账号行或 null；null 或 `status !== 'active'` 都会让请求直接 401
   */
  async byId(id: string): Promise<AdminRow | null> {
    const r = await this.pool.query<AdminRow>(
      `SELECT id, email, display_name, role, status FROM admin_users WHERE id = $1`,
      [id]
    )
    return r.rows[0] ?? null
  }

  /**
   * 建管理员。**CLI 用**（不通过 HTTP 暴露 —— 见 routes.ts 里的说明）。
   */
  /**
   * @param email 登录名，内部转小写；必须含 `@`
   * @param password 明文，长度受 `PASSWORD_MIN`/`PASSWORD_MAX` 限制
   * @param displayName 显示名，空的话回退成邮箱
   * @returns 新管理员的 `admin_users.id`
   * @sideEffect 插 `admin_users`；邮箱重名（PG 23505）翻成 400 VALIDATION_FAILED
   */
  async create(email: string, password: string, displayName: string): Promise<string> {
    const normalized = email.trim().toLowerCase()
    if (!normalized.includes('@')) {
      throw new ApiError('VALIDATION_FAILED', { message: '邮箱格式不对', hint: '要形如 name@example.com' })
    }
    if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
      throw new ApiError('VALIDATION_FAILED', {
        message: `密码要 ${PASSWORD_MIN}~${PASSWORD_MAX} 位`,
        hint: '太短能爆破，太长没必要',
      })
    }
    const hash = await hashPassword(password)
    try {
      const r = await this.pool.query<{ id: string }>(
        /**
         * ⚠️ 建号时就写 `password_updated_at`：不写的话后台那列显示"没改过密码"，
         *    密码老化提醒会把 CLI 建的管理员全部误报成超期（迁移 031 没有 DEFAULT）。
         */
        `INSERT INTO admin_users (id, email, password_hash, password_algo, display_name, password_updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, now()) RETURNING id`,
        [normalized, hash, PASSWORD_ALGO, displayName.trim() || normalized]
      )
      return r.rows[0]!.id
    } catch (e) {
      // ⚠️ 邮箱重名是**用户自己就能改**的问题，不能冒成 500 —— 见 farms/service.ts 同一处的口径
      if (typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505') {
        throw new ApiError('VALIDATION_FAILED', { message: '这个邮箱已经有管理员了', hint: '换一个，或者直接用它登录' })
      }
      throw e
    }
  }
}
