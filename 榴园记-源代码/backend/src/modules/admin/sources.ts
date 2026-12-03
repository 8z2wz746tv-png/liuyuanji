/**
 * 来源库（手册 / 论文 / 网站 / 专家口述）。
 *
 * ⚠️ **不改已经用过的那条快照**：`content_items` 上的 source_ref/date/type 是快照，
 *    `source_id` 只是"这条是从库里挑的"。所以在这里改一条来源，
 *    **已经发出去的内容不会跟着变** —— 那是故意的（发布包里带的必须是当时那份）。
 *    要让某条内容改用新来源，得重新编辑那条内容（会退回草稿、重新审定）。
 *
 * ⚠️ **删一条被引用过的来源要拦住**：`source_id` 上是 `ON DELETE SET NULL`，
 *    直接删会把内容的链接悄悄清掉 —— 那条内容从此看不出"是从库里挑的"。
 *    所以这里有引用就拒，让人先改内容。
 */
import { randomUUID } from 'node:crypto'

import { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import type { Db } from '../../shared/tx.ts'

/** `sources` 一行，带 `used_by`（被几条内容引用，由子查询算出来） */
export interface SourceRow {
  id: string
  ref: string
  source_type: string
  /** ⚠️ DATE 列按字符串读（见 plugins/db.ts），格式 YYYY-MM-DD */
  ref_date: string
  org: string | null
  note: string | null
  created_at: Date
  updated_at: Date
  /** 有几条内容引用了它。⚠️ 由查询算出来，不另存一列（那列迟早会跟实际对不上） */
  used_by: number
}

/** 录来源的入参（路由 `SourceBody` 校验后传进来） */
export interface SourceInput {
  ref: string
  sourceType: string
  refDate: string
  org?: string | null
  note?: string | null
}

const COLS = `s.id, s.ref, s.source_type, s.ref_date, s.org, s.note, s.created_at, s.updated_at,
  (SELECT count(*)::int FROM content_items c WHERE c.source_id = s.id) AS used_by`

/**
 * 来源库的读写（表 `sources`）。内容表上的 `source_ref/date/type` 是**快照**，
 * 所以这里改一条来源不会影响已发布的内容 —— 这是有意的。
 *
 * @sideEffect 写 `sources`；删除前会查 `content_items` 的引用数
 */
export class SourceService {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  private q(db?: Db): Db {
    return db ?? this.pool
  }

  /**
   * @param id `sources.id`，来自路由 `/api/v1/admin/sources/:id`
   * @param db 可选事务（写操作要跟审计同事务，路由会传 tx）
   * @returns 该行或 null（路由翻成 404）
   */
  async get(id: string, db?: Db): Promise<SourceRow | null> {
    const r = await this.q(db).query<SourceRow>(`SELECT ${COLS} FROM sources s WHERE s.id = $1`, [id])
    return r.rows[0] ?? null
  }

  /** 列表。默认按引用数倒序 —— 常用的排前面 */
  async list(db?: Db, limit = 200): Promise<SourceRow[]> {
    const r = await this.q(db).query<SourceRow>(
      `SELECT ${COLS} FROM sources s ORDER BY used_by DESC, s.ref_date DESC LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500)]
    )
    return r.rows
  }

  /**
   * @param input 来源表单：`ref`（书名/文号）、`sourceType`（词表值）、`refDate`（YYYY-MM-DD）、
   *   `org`、`note` —— 都由路由的 `SourceBody` 校验过
   * @param adminId 当前管理员 id，写进 `sources.created_by`
   * @param db 事务
   * @returns 新行 id，路由回 201 `{id}`
   * @sideEffect 插 `sources`；同 ref+日期重复（PG 23505）翻成 409 DUPLICATE_LABEL
   */
  async create(input: SourceInput, adminId: string, db?: Db): Promise<string> {
    const id = randomUUID()
    try {
      await this.q(db).query(
        `INSERT INTO sources (id, ref, source_type, ref_date, org, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, input.ref.trim(), input.sourceType, input.refDate, input.org ?? null, input.note ?? null, adminId]
      )
    } catch (e) {
      throw mapDuplicate(e)
    }
    return id
  }

  /**
   * @param id 要改的来源 id
   * @param input 全量新值（字段同 `create`）
   * @param db 事务
   * @returns 无；影响 0 行 → 404，重复 → 409 DUPLICATE_LABEL
   * @sideEffect 更新 `sources`（不动引用它的内容快照）
   */
  async update(id: string, input: SourceInput, db?: Db): Promise<void> {
    try {
      const r = await this.q(db).query(
        `UPDATE sources SET ref=$2, source_type=$3, ref_date=$4, org=$5, note=$6, updated_at=now() WHERE id=$1`,
        [id, input.ref.trim(), input.sourceType, input.refDate, input.org ?? null, input.note ?? null]
      )
      if (r.rowCount === 0) {
        throw new ApiError('NOT_FOUND', { message: '找不到这条来源', hint: '刷新看看' })
      }
    } catch (e) {
      throw mapDuplicate(e)
    }
  }

  /** 删除。⚠️ 被内容引用过就拒（见文件头） */
  /**
   * 删除一条来源。
   *
   * @param id 要删的 `sources.id`
   * @param db 事务
   * @returns 无；被内容引用（`used_by>0`）→ 409 HAS_DEPENDENTS，先让人改内容
   * @sideEffect 物理删 `sources` 一行
   */
  async remove(id: string, db?: Db): Promise<void> {
    const row = await this.get(id, db)
    if (row === null) throw new ApiError('NOT_FOUND', { message: '找不到这条来源', hint: '刷新看看' })
    if (row.used_by > 0) {
      throw new ApiError('HAS_DEPENDENTS', {
        message: `这条来源被 ${row.used_by} 条内容引着，删不掉`,
        hint: '先把那些内容改成别的来源（或者把它们的来源链接取消）',
      })
    }
    await this.q(db).query(`DELETE FROM sources WHERE id = $1`, [id])
  }
}

/**
 * 唯一键冲突（同 ref + 日期已经有了）翻成人话。
 * ⚠️ 不翻的话前端拿到的是"服务端出错了"（500），而真实原因是"这条资料已经录过"。
 */
function mapDuplicate(e: unknown): unknown {
  const code = (e as { code?: string }).code
  if (code === '23505') {
    return new ApiError('DUPLICATE_LABEL', {
      message: '这条来源已经录过了',
      hint: '同一份资料（同名同日期）只留一条；要改就去改那一条',
    })
  }
  return e
}
