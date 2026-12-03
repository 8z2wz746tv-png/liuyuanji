/**
 * 农户与园区台账（**只读**）。
 *
 * ⚠️ **只读是有意的**：后台不该能替农户改他园子里的东西 —— 账本是他的，
 *    "平台"能改的话，出事时说不清是农户记错了还是后台动过。
 * ⚠️ **手机号是加密存的，这里不解密**：台账只需要"有多少户在用"。
 *    所以只给 `phone_hmac` 的前 8 位当下标 —— 不可逆，但能区分是谁。
 * ⚠️ **"没探成"和"是 0"要分开**：没有采收记录给 0，而不是"没查到"。
 */
import { Pool } from 'pg'

import type { Db } from '../../shared/tx.ts'

/** 台账里的一行农户：手机号只以 HMAC 前 8 位出现，附作业数与累计采收 */
export interface FarmerRow {
  user_id: string
  /** ⚠️ HMAC 的前 8 位，**不是手机号**（手机号解不开也不该在这里解） */
  phone_tag: string
  nickname: string | null
  created_at: Date
  /** 这个农户提交过多少条作业 */
  operations: number
  /** 累计采收（公斤，三位小数） */
  harvest_kg: string
  /** 最新一条记录是哪天。⚠️ 从没记过就是 null，不是"今天" */
  /** ⚠️ DATE 列：字符串，格式 YYYY-MM-DD。从没记过就是 null */
  last_activity: string | null
}

/** 台账里的一行园区：地块/果树/作业/采收/媒体数 + 净额与成交均价 */
export interface FarmRow {
  farm_id: string
  owner_tag: string
  created_at: Date
  blocks: number
  trees: number
  operations: number
  harvests: number
  /** 收支持平之后的净额（元，两位小数）。⚠️ 是**算出来的**，不是"收入" */
  net_amount: string
  /**
   * 这户卖出去的平均价（元/公斤）。
   * ⚠️ `null` = **没有任何一笔收入挂过采收批次**，不是"价格是 0"。
   *    口径跟 App 那边一样：只有知道"这笔钱对应多少斤"才进计算。
   */
  avg_price_per_kg: string | null
  media: number
}

/** 台账顶部那排总览数字（农户数、近 7 天活跃、园子/地块/果树数、作业数、累计采收） */
export interface LedgerSummary {
  farmers: number
  active_last_7d: number
  farms: number
  blocks: number
  trees: number
  operations: number
  harvest_kg: string
}

/**
 * 手机号下标：HMAC 的前 8 位。
 * ⚠️ 前后加 `…` 是为了**一眼看出它不是手机号** —— 免得有人把它当号码念给农户听。
 */
/**
 * ⚠️ `phone_hmac` 是 **bytea**，`left(bytea, n)` 没有这个函数（实测报 42883）。
 *    先 `encode(...,'hex')` 转成文本再取前 8 位。
 */
const PHONE_TAG = `'…' || left(encode(u.phone_hmac, 'hex'), 8) || '…'`

/**
 * 后台「农户与园区」页的三个只读查询，全部直接打库、**不缓存也不算估**。
 * 手机号只以 `phone_hmac` 的十六进制前 8 位出现（`PHONE_TAG`），不可逆。
 *
 * @sideEffect 只读；不写任何表
 */
export class FarmLedgerService {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  private q(db?: Db): Db {
    return db ?? this.pool
  }

  /** 总览。⚠️ 每个数字都是一条**真的会跑的** SQL，没有估算 */
  /**
   * @param db 可选事务；后台页面一般直接走池子
   * @returns 总览数字（农户数、近 7 天有记录的人数、园子/地块/果树数、作业数、累计采收公斤），
   *   后台首页/台账页顶部卡片逐个字段读它
   */
  async summary(db?: Db): Promise<LedgerSummary> {
    const r = await this.q(db).query<{
      farmers: number
      active_last_7d: number
      farms: number
      blocks: number
      trees: number
      operations: number
      harvest_kg: string
    }>(
      `SELECT
         (SELECT count(*)::int FROM users WHERE status = 'active') AS farmers,
         -- ⚠️ "最近 7 天活跃"用**记录**判（作业/采收），不是用登录时间：
         --    登录时间那列现在不存；而"有没有在记东西"才是这个后台关心的
         (SELECT count(DISTINCT f2.owner_user_id)::int FROM (
            SELECT farm_id, occurred_on FROM operations WHERE deleted_at IS NULL
            UNION ALL
            SELECT farm_id, occurred_on FROM harvests WHERE deleted_at IS NULL
          ) x JOIN farms f2 ON f2.id = x.farm_id
          WHERE x.occurred_on >= current_date - 7) AS active_last_7d,
         (SELECT count(*)::int FROM farms WHERE archived = false) AS farms,
         (SELECT count(*)::int FROM scopes WHERE kind = 'block' AND deleted_at IS NULL) AS blocks,
         (SELECT count(*)::int FROM scopes WHERE kind = 'tree' AND deleted_at IS NULL) AS trees,
         (SELECT count(*)::int FROM operations WHERE deleted_at IS NULL) AS operations,
         -- ⚠️ 采收是**产量**，不是收入（见 domain/rules）—— 所以这里给的也是公斤，不是钱
         (SELECT COALESCE(sum(weight_kg), 0)::text FROM harvests WHERE deleted_at IS NULL) AS harvest_kg`
    )
    return r.rows[0]!
  }

  /** 农户列表。按记录数倒序：真在用的排前面 */
  /**
   * @param db 可选事务
   * @param limit 行数，夹到 1..500（后台表格默认 100；手机号只给 HMAC 前 8 位）
   * @returns 每个农户一行：`phone_tag`（HMAC 前 8 位）、作业数、累计采收公斤、
   *   最近一次记录日期（从没记过是 null）；按作业数倒序
   */
  async farmers(db?: Db, limit = 100): Promise<FarmerRow[]> {
    const r = await this.q(db).query<FarmerRow>(
      `SELECT u.id AS user_id, ${PHONE_TAG} AS phone_tag, u.nickname, u.created_at,
              (SELECT count(*)::int FROM operations o JOIN farms f ON f.id = o.farm_id
                WHERE f.owner_user_id = u.id AND o.deleted_at IS NULL) AS operations,
              (SELECT COALESCE(sum(h.weight_kg), 0)::text FROM harvests h JOIN farms f ON f.id = h.farm_id
                WHERE f.owner_user_id = u.id AND h.deleted_at IS NULL) AS harvest_kg,
              (SELECT max(d) FROM (
                 SELECT max(o.occurred_on) AS d FROM operations o JOIN farms f ON f.id = o.farm_id
                  WHERE f.owner_user_id = u.id AND o.deleted_at IS NULL
                 UNION ALL
                 SELECT max(h.occurred_on) FROM harvests h JOIN farms f ON f.id = h.farm_id
                  WHERE f.owner_user_id = u.id AND h.deleted_at IS NULL
               ) t) AS last_activity
         FROM users u
        WHERE u.status = 'active'
        ORDER BY operations DESC, u.created_at
        LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500)]
    )
    return r.rows
  }

  /** 园区列表。⚠️ 净额 = 收入 - 支出，**算出来的**；不是"收入"那一栏 */
  /**
   * @param db 可选事务
   * @param limit 行数，夹到 1..500
   * @returns 每个未归档园子一行：地块/果树/作业/采收/媒体数、`net_amount`（收入−支出，算出来的）、
   *   `avg_price_per_kg`（只有挂了采收批次的收入才进这个均价，否则 null）
   */
  async farms(db?: Db, limit = 100): Promise<FarmRow[]> {
    const r = await this.q(db).query<FarmRow>(
      `SELECT f.id AS farm_id, ${PHONE_TAG} AS owner_tag, f.created_at,
              (SELECT count(*)::int FROM scopes s WHERE s.farm_id = f.id AND s.kind = 'block' AND s.deleted_at IS NULL) AS blocks,
              (SELECT count(*)::int FROM scopes s WHERE s.farm_id = f.id AND s.kind = 'tree' AND s.deleted_at IS NULL) AS trees,
              (SELECT count(*)::int FROM operations o WHERE o.farm_id = f.id AND o.deleted_at IS NULL) AS operations,
              (SELECT count(*)::int FROM harvests h WHERE h.farm_id = f.id AND h.deleted_at IS NULL) AS harvests,
              -- 收入记正、支出记负（ledger_entries.direction），净额就是它们按方向求和
              (SELECT COALESCE(sum(CASE WHEN l.direction = 'income' THEN l.amount ELSE -l.amount END), 0)::text
                 FROM ledger_entries l WHERE l.farm_id = f.id AND l.deleted_at IS NULL) AS net_amount,
              (SELECT count(*)::int FROM media m WHERE m.farm_id = f.id) AS media,
              (SELECT CASE WHEN COALESCE(SUM(h.weight_kg), 0) > 0
                           THEN (SUM(l.amount) / SUM(h.weight_kg))::numeric(12,2)::text
                           ELSE NULL END
                 FROM ledger_entries l
                 JOIN harvests h ON h.id = l.related_harvest_id AND h.deleted_at IS NULL
                WHERE l.farm_id = f.id AND l.deleted_at IS NULL AND l.direction = 'income') AS avg_price_per_kg
         FROM farms f JOIN users u ON u.id = f.owner_user_id
        WHERE f.archived = false
        ORDER BY f.created_at
        LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500)]
    )
    return r.rows
  }
}
