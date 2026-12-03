/**
 * 管理员账号管理（后台界面里的那一页）。
 *
 * ⚠️ **不提供"创建管理员"**（HTTP 也没有）：那是个引导问题 —— 能建号的人必须是
 *    "已经有一个管理员账号的人"，等于任何拿到 token 的人都能再开一个，权限没法回收。
 *    建号只能走 CLI（要有服务器访问权）。这里只做：看、停用/启用、改自己的密码。
 * ⚠️ **停用立刻生效**：`requireAdmin` 每个请求都回查数据库，UPDATE 一提交，
 *    对方手里的 token 当场作废（有测试钉住）。
 * ⚠️ **不许停用自己**、**不许停用最后一个 active 管理员**：否则没人能把它启回来。
 */
import { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import type { Db } from '../../shared/tx.ts'
import { PASSWORD_ALGO, PASSWORD_MAX, PASSWORD_MIN, hashPassword, verifyPassword } from '../auth/password.ts'

/** 后台「管理员」页的一行：账号信息 + 审计里数出的写操作次数（`actions`） */
export interface AdminAccountRow {
  id: string
  email: string
  display_name: string
  role: string
  status: 'active' | 'disabled'
  created_at: Date
  password_updated_at: Date | null
  /** 这个账号做过多少次写操作（审计日志里数出来） */
  actions: number
}

const COLS = `a.id, a.email, a.display_name, a.role, a.status, a.created_at, a.password_updated_at,
  (SELECT count(*)::int FROM admin_audit_log l WHERE l.actor_id = a.id) AS actions`

/**
 * 后台「管理员」页的服务。只读与状态操作都在 `admin_users` 上；
 * 停用/启用/改名的**业务限制**（不许停自己、不许停最后一个）也在这里，
 * 不靠路由层记规矩。
 *
 * @sideEffect 写 `admin_users`（status / display_name / password_hash）
 */
export class AdminAccountService {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  private q(db?: Db): Db {
    return db ?? this.pool
  }

  /**
   * @param db 可选，传了就复用调用方的事务（后台写操作要跟审计同事务）
   * @returns 全部管理员，按 status、created_at 排序；每行带 `actions`（审计里数出来的写操作次数）
   */
  async list(db?: Db): Promise<AdminAccountRow[]> {
    const r = await this.q(db).query<AdminAccountRow>(
      `SELECT ${COLS} FROM admin_users a ORDER BY a.status, a.created_at`
    )
    return r.rows
  }

  /**
   * @param id `admin_users.id`，来自路由路径参数
   * @param db 可选事务；不传就用池子
   * @returns 账号行或 null（路由把 null 翻成 404）
   */
  async get(id: string, db?: Db): Promise<AdminAccountRow | null> {
    const r = await this.q(db).query<AdminAccountRow>(`SELECT ${COLS} FROM admin_users a WHERE a.id = $1`, [id])
    return r.rows[0] ?? null
  }

  /** 停用 / 启用。见文件头那两条"不许" */
  /**
   * @param target 被操作的管理员行（路由先用 `get` 取出来，null 就 404）
   * @param status 目标状态；跟当前一样抛 400 INVALID_STATE
   * @param actorId 当前登录管理员 id，用来拦"停用自己"
   * @returns 无
   * @sideEffect 更新 `admin_users.status`；提交后对方手里的 token 立刻失效（requireAdmin 每请求回查）
   */
  async setStatus(
    target: AdminAccountRow,
    status: 'active' | 'disabled',
    actorId: string,
    db?: Db
  ): Promise<void> {
    if (target.status === status) {
      throw new ApiError('INVALID_STATE', {
        message: status === 'disabled' ? '这个账号已经是停用的' : '这个账号已经是启用的',
        hint: '刷新看看',
      })
    }
    if (status === 'disabled') {
      if (target.id === actorId) {
        throw new ApiError('BUSINESS_RULE_VIOLATION', {
          message: '不能停用自己',
          hint: '停用之后没人能把你启回来（只能去服务器上改库）。要用别的管理员账号来停',
        })
      }
      /**
       * ⚠️ 数**其余**的 active 管理员，不是"总数"：把自己也算进去的话，
       *    两个人互相停用最后会剩一个，而那个人再停自己就被这条挡住 —— 结果一样，
       *    但理由说不清楚。这里直接保证"停完至少还剩一个能用的"。
       */
      const r = await this.q(db).query<{ n: number }>(
        `SELECT count(*)::int AS n FROM admin_users WHERE status = 'active' AND id <> $1`,
        [target.id]
      )
      if ((r.rows[0]?.n ?? 0) === 0) {
        throw new ApiError('BUSINESS_RULE_VIOLATION', {
          message: '这是最后一个能用的管理员，不能停用',
          hint: '先用 CLI 建一个新管理员（node scripts/admin-add.ts），再停这个',
        })
      }
    }
    await this.q(db).query(`UPDATE admin_users SET status = $2 WHERE id = $1`, [target.id, status])
  }

  /** 改名字。⚠️ 邮箱不能改：它是登录名，改了之后当事人下一次就登不上了 */
  /**
   * @param target 被改名的管理员行
   * @param displayName 新显示名，trim 后不能为空、≤40 字
   * @returns 无
   * @sideEffect 只改 `admin_users.display_name`（邮箱是登录名，不给改）
   */
  async rename(target: AdminAccountRow, displayName: string, db?: Db): Promise<void> {
    const name = displayName.trim()
    if (name === '') {
      throw new ApiError('VALIDATION_FAILED', { message: '名字不能留空', hint: '写个能认出人的名字' })
    }
    if (name.length > 40) {
      throw new ApiError('VALIDATION_FAILED', { message: '名字太长了', hint: '40 个字符以内' })
    }
    await this.q(db).query(`UPDATE admin_users SET display_name = $2 WHERE id = $1`, [target.id, name])
  }

  /**
   * 改密码。⚠️ **只能改自己的**：管理员之间互相改密码等于谁都能接管别人的账号。
   *    忘了密码只能走 CLI（要有服务器访问权）—— 那是有意的。
   */
  /**
   * @param id 当前登录管理员 id（**只能改自己的**，路由从 token 里取，不收 body 里的 id）
   * @param current 当前密码，用来跟库里的 `password_hash` 比
   * @param next 新密码，长度受 `PASSWORD_MIN`/`PASSWORD_MAX` 限制，且不能跟旧的一样
   * @returns 无
   * @sideEffect 更新 `password_hash` / `password_algo` / `password_updated_at`
   */
  async changeOwnPassword(id: string, current: string, next: string, db?: Db): Promise<void> {
    if (next.length < PASSWORD_MIN || next.length > PASSWORD_MAX) {
      throw new ApiError('VALIDATION_FAILED', {
        message: `新密码要 ${PASSWORD_MIN}~${PASSWORD_MAX} 位`,
        hint: '太短能爆破，太长没必要',
      })
    }
    const q = this.q(db)
    const row = (
      await q.query<{ password_hash: string }>(`SELECT password_hash FROM admin_users WHERE id = $1`, [id])
    ).rows[0]
    if (row === undefined) throw new ApiError('NOT_FOUND', { message: '找不到这个账号', hint: '刷新看看' })
    if (!(await verifyPassword(current, row.password_hash))) {
      throw new ApiError('BAD_CREDENTIALS', { message: '当前密码不对', hint: '忘了密码只能找运维用命令行重置' })
    }
    if (await verifyPassword(next, row.password_hash)) {
      // ⚠️ 不是错，但没意义 —— 说清楚比默默接受好
      throw new ApiError('PASSWORD_UNCHANGED', { message: '新密码跟旧的一样', hint: '换一个没在这台机器上用过的' })
    }
    await q.query(
      `UPDATE admin_users SET password_hash = $2, password_algo = $3, password_updated_at = now() WHERE id = $1`,
      [id, await hashPassword(next), PASSWORD_ALGO]
    )
  }
}
