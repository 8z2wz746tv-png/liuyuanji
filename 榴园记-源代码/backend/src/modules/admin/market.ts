/**
 * 行情（站里录的收购价）。
 *
 * ⚠️ **只读那本"站里录的"账**。农户自己的成交价是另一回事 ——
 *    它在 `harvests` / `ledger_entries` 里，是**私有数据**，由 `FarmLedgerService`
 *    按登录的人算给他自己看。两边不混（docs/AGENTS.md §六：数据分档不许混）。
 *
 * ⚠️ 金额一律**十进制字符串**（`format.ts` 的 money 那套）。
 *    转成 number 相减的话 3.85 - 3.60 = 0.25000000000000044。
 */
import { randomUUID } from 'node:crypto'

import { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import type { Db } from '../../shared/tx.ts'

/** `market_prices` 一行，带同品种/等级/单位的上一条报价（`prev_price`/`prev_on`） */
export interface PriceRow {
  id: string
  variety: string
  grade: string | null
  price: string
  unit: string
  quoted_on: string
  source_ref: string
  source_date: string
  note: string | null
  created_at: Date
  /** 同品种+等级+单位的**上一条**报价（用来算涨跌）。没有就 null */
  prev_price: string | null
  prev_on: string | null
}

/** 录报价的入参（金额是两位小数**字符串**，路由 `PriceBody` 已校验） */
export interface PriceInput {
  variety: string
  grade?: string | null
  price: string
  unit: string
  quotedOn: string
  sourceRef: string
  sourceDate: string
  note?: string | null
}

const COLS = `p.id, p.variety, p.grade, p.price, p.unit, p.quoted_on, p.source_ref, p.source_date,
  p.note, p.created_at,
  lag(p.price) OVER w AS prev_price,
  lag(p.quoted_on) OVER w AS prev_on`

const WINDOW = `WINDOW w AS (PARTITION BY p.variety, p.grade, p.unit ORDER BY p.quoted_on)`

/**
 * 站里录的收购价（表 `market_prices`）。**跟农户自己的成交价是两本账**，
 * 那边在 `harvests`/`ledger_entries`，由别的服务按登录身份算。
 *
 * @sideEffect 写 `market_prices`
 */
export class MarketService {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  private q(db?: Db): Db {
    return db ?? this.pool
  }

  /** 列表（默认最近 100 条，按报价日倒序）。带 `prev_price` 供界面显示涨跌 */
  async list(db?: Db, limit = 100): Promise<PriceRow[]> {
    const r = await this.q(db).query<PriceRow>(
      `SELECT * FROM (
         SELECT ${COLS} FROM market_prices p ${WINDOW}
       ) t ORDER BY t.quoted_on DESC, t.variety LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500)]
    )
    return r.rows
  }

  /**
   * @param id `market_prices.id`，来自路由 `/api/v1/admin/prices/:id`
   * @param db 可选事务
   * @returns 该行（带 `prev_price`/`prev_on`）或 null
   */
  async get(id: string, db?: Db): Promise<PriceRow | null> {
    const r = await this.q(db).query<PriceRow>(
      `SELECT * FROM (SELECT ${COLS} FROM market_prices p ${WINDOW}) t WHERE t.id = $1`,
      [id]
    )
    return r.rows[0] ?? null
  }

  /**
   * @param input 报价表单：`variety`、`grade`、`price`（两位小数**字符串**）、`unit`、
   *   `quotedOn`（报价日）、`sourceRef`/`sourceDate`（必填的出处）、`note`；
   *   已由路由 `PriceBody` 校验格式
   * @param adminId 当前管理员 id，写进 `market_prices.created_by`
   * @param db 事务
   * @returns 新行 id（路由回 201）
   * @sideEffect 插 `market_prices`；价格格式 → 400 VALIDATION_FAILED、重复 → 409 DUPLICATE_LABEL
   */
  async create(input: PriceInput, adminId: string, db?: Db): Promise<string> {
    const id = randomUUID()
    try {
      await this.q(db).query(
        `INSERT INTO market_prices
           (id, variety, grade, price, unit, quoted_on, source_ref, source_date, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          id, input.variety.trim(), input.grade ?? null, input.price, input.unit.trim(),
          input.quotedOn, input.sourceRef.trim(), input.sourceDate, input.note ?? null, adminId,
        ]
      )
    } catch (e) {
      throw mapPriceError(e)
    }
    return id
  }

  /**
   * @param id 要改的 `market_prices.id`
   * @param input 全量新值（字段同 `create`）
   * @param db 事务
   * @returns 无；影响 0 行 → 404，约束违约 → 400 VALIDATION_FAILED，重复 → 409 DUPLICATE_LABEL
   * @sideEffect 更新 `market_prices`
   */
  async update(id: string, input: PriceInput, db?: Db): Promise<void> {
    try {
      const r = await this.q(db).query(
        `UPDATE market_prices
            SET variety=$2, grade=$3, price=$4, unit=$5, quoted_on=$6,
                source_ref=$7, source_date=$8, note=$9, updated_at=now()
          WHERE id=$1`,
        [
          id, input.variety.trim(), input.grade ?? null, input.price, input.unit.trim(),
          input.quotedOn, input.sourceRef.trim(), input.sourceDate, input.note ?? null,
        ]
      )
      if (r.rowCount === 0) throw new ApiError('NOT_FOUND', { message: '找不到这条报价', hint: '刷新看看' })
    } catch (e) {
      throw mapPriceError(e)
    }
  }

  /**
   * @param id 要删的 `market_prices.id`
   * @param db 事务
   * @returns 无；影响 0 行 → 404 NOT_FOUND
   * @sideEffect 物理删 `market_prices` 一行（审计里的 before 由路由先取好）
   */
  async remove(id: string, db?: Db): Promise<void> {
    const r = await this.q(db).query(`DELETE FROM market_prices WHERE id = $1`, [id])
    if (r.rowCount === 0) throw new ApiError('NOT_FOUND', { message: '找不到这条报价', hint: '刷新看看' })
  }
}

/**
 * 把数据库那两条约束翻成人话。
 * ⚠️ 不翻的话前端拿到"服务端出错了"：价格格式不对、或者同一天同一来源录了两遍 ——
 *    这两件事都是**填错了**，不是服务端故障。
 */
function mapPriceError(e: unknown): unknown {
  const code = (e as { code?: string }).code
  const constraint = (e as { constraint?: string }).constraint ?? ''
  if (code === '23514' && constraint.includes('price_ck')) {
    return new ApiError('VALIDATION_FAILED', {
      message: '价格格式不对',
      hint: '要形如 3.85（单位是元，两位小数）；不要写"约4元"这种',
    })
  }
  /**
   * ⚠️ 兜底：CHECK 改名后上面那条 `includes('price_ck')` 就静默退回 500。
   *    行情表只有价格、报价日两条 CHECK，23514 统一译成"值不在允许范围"。
   */
  if (code === '23514') {
    return new ApiError('VALIDATION_FAILED', {
      message: '有字段的值不在允许范围里',
      hint: '价格要形如 3.85（两位小数），日期要 YYYY-MM-DD',
    })
  }
  if (code === '23505') {
    return new ApiError('DUPLICATE_LABEL', {
      message: '同一天、同一来源、同一个品种等级已经录过了',
      hint: '要改就去改那一条 —— 录两遍的话界面上不知道信哪个',
    })
  }
  return e
}
