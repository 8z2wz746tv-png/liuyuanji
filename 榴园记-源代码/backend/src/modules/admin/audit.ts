/**
 * 后台操作日志（`admin_audit_log`）。
 *
 * ⚠️ **记的是"数据被改成了什么"**，不是"谁点了哪个按钮"：每次写业务数据都要带上
 *    改动前后。只记动作名的话，半年后看到"李技术员改了一条内容"等于没记。
 * ⚠️ **调用方负责放进同一个事务**（`shared/tx.ts`）：业务写成功但日志没写 = 审计
 *    形同虚设。所以这里所有方法都要求传 `Db`（事务里的 client），
 *    **不接受连接池** —— 传池子就是两个独立事务，那正是要避免的。
 * ⚠️ **失败的操作不在这里记**（除了 `recordRejected`）：审计回答的是"数据被改成了
 *    什么"，没改成功就没有"改成了什么"。但"有人试图发违规内容被守门拦下"是安全
 *    事件，那个走 `recordRejected`。
 */
import type { Db } from '../../shared/tx.ts'

/**
 * 操作人。⚠️ 用**当时**的邮箱快照，不靠 join 现取 —— 账号改名/停用后还要看得出是谁。
 * ⚠️ `id` 可以为 null：**登录失败**时可能是"这个邮箱根本不存在"，
 *    那时没有对应的账号行（`actor_id` 外键也就只能是 NULL）。
 */
export interface Actor {
  id: string | null
  email: string
}

/** 一条要记进 `admin_audit_log` 的内容：动作名、表名、实体 id、改动前后、人话说明 */
export interface AuditEntry {
  /** `实体.动作`，例如 `content.review`、`price.create` */
  action: string
  /** 影响的表名 / 资源类型 */
  entity: string
  entityId?: string | null
  /** 改动前。新建时为 undefined */
  before?: unknown
  /** 改动后。删除时为 undefined */
  after?: unknown
  /** 人话说明：为什么、指向了谁、失败原因 */
  note?: string
}

/** `admin_audit_log` 的查询结果行，后台日志表格按这些字段渲染 */
export interface AuditRow {
  id: number
  actor_email: string
  action: string
  entity: string
  entity_id: string | null
  before: unknown
  after: unknown
  note: string | null
  at: Date
}

/**
 * 只留下**这次真的会变的字段**。
 *
 * ⚠️ 不要整个行塞进去：`updated_at` 每次都变，塞进去的话每条日志的长度没意义地翻倍，
 *    而且看不出"到底改了什么"。这里逐字段比较，只留不同的。
 * ⚠️ `Date` 要转成 ISO 字符串再比：`new Date(x) === new Date(x)` 恒为 false，
 *    不转的话每一行都会被判成"全都变了"。
 */
export function diffFields<T extends Record<string, unknown>>(
  before: T,
  after: T
): { before: Partial<T>; after: Partial<T> } | null {
  const b: Partial<T> = {}
  const a: Partial<T> = {}
  const norm = (v: unknown): unknown => (v instanceof Date ? v.toISOString() : v)
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof T & string>) {
    const bv = norm(before[k])
    const av = norm(after[k])
    // ⚠️ 数组/对象要按值比：`['a'] !== ['a']`，不深比的话期别一改就误报"全变了"
    const same = JSON.stringify(bv ?? null) === JSON.stringify(av ?? null)
    if (!same) {
      if (before[k] !== undefined) b[k] = before[k]
      if (after[k] !== undefined) a[k] = after[k]
    }
  }
  if (Object.keys(a).length === 0 && Object.keys(b).length === 0) return null
  return { before: b, after: a }
}

/**
 * 审计写入与查询。app.ts 里**只建一个实例**给所有后台路由用，
 * 免得出现"有的接口记了、有的没记"。
 *
 * @sideEffect 写/读 `admin_audit_log`
 */
export class AuditService {
  /** 记一条。**必须在调用方的事务里**（见文件头） */
  /**
   * @param db 调用方事务里的 client（`Db`）；**不收连接池**，否则业务写与日志写会分属两个事务
   * @param actor 操作人快照，来自 `req.admin`（`{id,email}`）；登录失败时 id 传 null
   * @param e 一条审计内容：`action`（如 `content.review`）、`entity`（表名）、
   *   `entityId`、`before`/`after`（对象会 JSON 序列化）、`note`
   * @returns 无
   * @sideEffect 往 `admin_audit_log` 插一行
   */
  async record(db: Db, actor: Actor, e: AuditEntry): Promise<void> {
    await db.query(
      `INSERT INTO admin_audit_log (actor_id, actor_email, action, entity, entity_id, before, after, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        actor.id,
        actor.email,
        e.action,
        e.entity,
        e.entityId ?? null,
        e.before === undefined ? null : JSON.stringify(e.before),
        e.after === undefined ? null : JSON.stringify(e.after),
        e.note ?? null,
      ]
    )
  }

  /** 记一条**被拒**的操作。只给"守门拦下了"这类安全事件用，不记普通校验错误 */
  /**
   * @param e 同 `record`，另带 `reasons` 数组（守门给出的多条拒绝理由，拼进 `note`）
   * @returns 无
   * @sideEffect 往 `admin_audit_log` 插一行，`action` 由调用方给成被拒的动作名
   */
  async recordRejected(db: Db, actor: Actor, e: AuditEntry & { reasons: string[] }): Promise<void> {
    await this.record(db, actor, { ...e, note: e.reasons.join('；') })
  }

  /**
   * 后台列表。
   *
   * ⚠️ `entityId` 用**等值**过滤而不是模糊：查"这条内容被谁改过"是主要用法，
   *    模糊匹配会把 id 里碰巧相同的别的记录也捞进来。
   */
  /**
   * @param q.entity 按资源类型过滤（如 `content_item`），来自后台「操作日志」页的筛选框
   * @param q.entityId 按实体 id **等值**过滤（查"这条被谁改过"）
   * @param q.actorEmail 按操作人邮箱过滤
   * @param q.limit 条数，默认 100，夹到 1..500
   * @returns 按时间倒序的审计行，后台日志表格直接渲染（`before`/`after` 已是 JSON 值）
   */
  async list(
    db: Db,
    q: { entity?: string; entityId?: string; actorEmail?: string; limit?: number } = {}
  ): Promise<AuditRow[]> {
    const where: string[] = []
    const args: unknown[] = []
    if (q.entity) {
      args.push(q.entity)
      where.push(`entity = $${args.length}`)
    }
    if (q.entityId) {
      args.push(q.entityId)
      where.push(`entity_id = $${args.length}`)
    }
    if (q.actorEmail) {
      args.push(q.actorEmail)
      where.push(`actor_email = $${args.length}`)
    }
    args.push(Math.min(Math.max(q.limit ?? 100, 1), 500))
    const r = await db.query<AuditRow>(
      `SELECT id, actor_email, action, entity, entity_id, before, after, note, at
         FROM admin_audit_log
        ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY at DESC, id DESC
        LIMIT $${args.length}`,
      args
    )
    return r.rows
  }
}
