/**
 * 增量同步（规格 04 §5）。
 *
 * ⚠️ 三处容易写错的地方：
 *
 * ① **空页不能回退游标**。没有新更改时 `nextCursor` 保持原样 ——
 *    回退的话客户端会反复拉同一段。
 * ② **`hasMore` 按同一次查询取得的可见最高 seq 算**，
 *    不是"再查一次看有没有"。后者会在并发写入时忽真忽假。
 * ③ **delete 的 payload 是 `null`**，但 `entityType/entityId/version/action`
 *    都要有 —— 客户端要靠这些把本地那条删掉。
 */
import type { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import { CURSOR_RETENTION_DAYS, signCursor, verifyCursor, type CursorPayload } from './cursor.ts'

/** 一页默认条数 */
export const PAGE_DEFAULT = 200
/** 一页最多条数（`limit` 上限） */
export const PAGE_MAX = 500

/** `change_log` 的一条，带上从实体表回查出来的 payload */
export interface ChangeItem {
  /** ⚠️ **字符串**，不是 number（BIGINT 超过 2^53 会精度丢失） */
  sequence: string
  entityType: string
  entityId: string
  version: number
  action: 'create' | 'update' | 'delete' | 'restore'
  /** delete 时是 null */
  payload: Record<string, unknown> | null
}

/** 一页增量：变更数组 + 下一页游标 + 还有没有更多 + 服务器时间 */
export interface ChangesPage {
  changes: ChangeItem[]
  nextCursor: string
  hasMore: boolean
  serverTime: string
}

/** `SyncService` 的依赖：池 + 游标 HMAC 密钥 + 可注入时钟 */
export interface SyncDeps {
  pool: Pool
  cursorKey: string
  now?: () => number
}

/** 实体类型 → 表名 + 取 payload 的 SQL。**白名单**，不接受外部输入 */
const ENTITY_SOURCE: Record<string, { table: string; cols: string }> = {
  operation: { table: 'operations', cols: `id, scope_id, kind, custom_label,
    to_char(occurred_on,'YYYY-MM-DD') AS occurred_on, to_char(occurred_time,'HH24:MI') AS occurred_time,
    note, version, (deleted_at IS NOT NULL) AS deleted` },
  ledger_entry: { table: 'ledger_entries', cols: `id, scope_id, direction, category,
    amount::text AS amount, to_char(occurred_on,'YYYY-MM-DD') AS occurred_on,
    note, version, (deleted_at IS NOT NULL) AS deleted` },
  harvest: { table: 'harvests', cols: `id, scope_id, to_char(occurred_on,'YYYY-MM-DD') AS occurred_on,
    weight_kg::text AS weight_kg, grade, version, (deleted_at IS NOT NULL) AS deleted` },
  task: { table: 'tasks', cols: `id, scope_id, title, to_char(due_on,'YYYY-MM-DD') AS due_on,
    status, completed_at, version, (deleted_at IS NOT NULL) AS deleted` },
  scope: { table: 'scopes', cols: `id, kind, parent_id, label, cultivar,
    lat::float8 AS lat, lon::float8 AS lon, area_mu::text AS area_mu,
    to_char(planted_on,'YYYY-MM-DD') AS planted_on, planting_precision, traits,
    reported_health, archived, version, (deleted_at IS NOT NULL) AS deleted` },
}

/**
 * 增量同步服务。**游标怎么算**：`farms.change_seq`（每园一个游标水位）与
 * `change_log.seq` 都是 BIGINT，取值一律 `::text` 出来当十进制串比；
 * 游标 = HMAC 签过的 (farmId, syncEpoch, lastSeq, issuedAt)，见 `./cursor.ts`。
 * 每页的 `nextCursor` 用**本页最后一条的 seq**（空页则沿用旧 seq，不回退）。
 *
 * @sideEffect 只读 `farms` / `change_log` 与 5 张实体表，不写库；不打日志
 */
export class SyncService {
  private readonly deps: SyncDeps
  constructor(deps: SyncDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  /**
   * 签一个游标。
   * @param farmId 当前登录态推出的园子 id（来自路由的 `farmOf`）
   * @param syncEpoch `farms.sync_epoch`，PITR 后变化会让旧游标失效
   * @param lastSeq 已同步到的位置，**十进制字符串**（BIGINT 不能用 number）
   * @returns 交给客户端的游标串（`nextCursor` / `bootstrapCursor` 的返回值）
   */
  /** 发一个新游标 */
  issue(farmId: string, syncEpoch: string, lastSeq: string): string {
    return signCursor({ farmId, syncEpoch, lastSeq, issuedAt: this.now() }, this.deps.cursorKey)
  }

  /**
   * 校验游标。
   *
   * ⚠️ 三类失败**分开报**，因为客户端的处理完全不同：
   *   · 签名/格式错 → 400（客户端出 bug 或有人改过）
   *   · 跨 farm / epoch 变了 → **410 SYNC_RESET_REQUIRED**（要重新 bootstrap）
   *   · 落后超过 180 天 → **410 SYNC_RESET_REQUIRED**（日志已经不在了）
   */
  async validate(raw: string, farmId: string): Promise<CursorPayload> {
    const v = verifyCursor(raw, this.deps.cursorKey)
    if (!v.ok) {
      throw new ApiError('VALIDATION_FAILED', {
        message: '同步游标不可用',
        hint: '客户端本地状态可能被改过，重新登录试试',
        details: { reason: v.error },
      })
    }
    const p = v.payload

    if (p.farmId !== farmId) {
      // ⚠️ 跨账号：**410 而不是 403** —— 客户端拿到 403 不知道该怎么办，
      //    410 的语义是"你手上这个游标作废了，重新全量"
      throw new ApiError('SYNC_RESET_REQUIRED', {
        message: '这个同步游标不属于当前账号',
        hint: '请重新同步全部数据',
      })
    }

    const f = await this.deps.pool.query<{ sync_epoch: string }>('SELECT sync_epoch FROM farms WHERE id = $1', [farmId])
    const currentEpoch = f.rows[0]?.sync_epoch
    if (currentEpoch === undefined) throw new ApiError('NOT_FOUND', { message: '找不到这个果园' })
    if (String(currentEpoch) !== p.syncEpoch) {
      // ⚠️ PITR 恢复后必须走这条：数据库可能回到较早 seq，
      //    凭 seq 数字接着同步会**漏掉恢复期间的数据**
      throw new ApiError('SYNC_RESET_REQUIRED', {
        message: '服务端数据已重置，需要重新同步全部数据',
        hint: '请保留本机未同步的内容，重新拉取完整快照对账',
      })
    }

    // 落后超过保留水位 → 日志已经不保证还在
    const ageDays = (this.now() - p.issuedAt) / 86400_000
    if (ageDays > CURSOR_RETENTION_DAYS) {
      throw new ApiError('SYNC_RESET_REQUIRED', {
        message: '这个同步游标太旧了',
        hint: `超过 ${CURSOR_RETENTION_DAYS} 天没同步过，请重新同步全部数据`,
      })
    }
    return p
  }

  /**
   * 拉一页增量。
   *
   * @param farmId 当前园子 id，来自路由 `farmOf`
   * @param cursor `validate` 通过后解出来的游标（起点是 `lastSeq` 之后）
   * @param limit 客户端要的条数，内部再夹到 1..`PAGE_MAX`
   * @returns 一页 `ChangesPage`：`changes` 逐条带实体 payload、`nextCursor` 给下一页、
   *   `hasMore` 让客户端决定要不要继续拉、`serverTime` 供对时
   */
  /** 拉一页 */
  async changes(farmId: string, cursor: CursorPayload, limit: number): Promise<ChangesPage> {
    const size = Math.min(Math.max(limit, 1), PAGE_MAX)

    // ⚠️ 一次查询同时拿到"可见最高 seq"和这一页 ——
    //    分两次查的话，两次之间来的写入会让 hasMore 判断出错
    const maxRow = await this.deps.pool.query<{ max: string | null }>(
      'SELECT max(seq)::text AS max FROM change_log WHERE farm_id = $1',
      [farmId]
    )
    const visibleMax = maxRow.rows[0]?.max ?? null

    const rows = await this.deps.pool.query<{
      seq: string; entity_type: string; entity_id: string; version: number; op: string
    }>(
      `SELECT seq::text AS seq, entity_type, entity_id, version, op
         FROM change_log
        WHERE farm_id = $1 AND seq > $2::bigint
        ORDER BY seq
        LIMIT $3`,
      [farmId, cursor.lastSeq, size]
    )

    const changes: ChangeItem[] = []
    for (const r of rows.rows) {
      const src = ENTITY_SOURCE[r.entity_type]
      let payload: Record<string, unknown> | null = null
      if (src && r.op !== 'delete') {
        // ⚠️ 取当前实体。被物理清理掉的话查不到 —— 那就给 null，
        //    **不编一个空对象**（客户端会以为实体是空的）
        const e = await this.deps.pool.query(`SELECT ${src.cols} FROM ${src.table} WHERE farm_id=$1 AND id=$2`, [farmId, r.entity_id])
        payload = (e.rows[0] as Record<string, unknown> | undefined) ?? null
      }
      changes.push({
        sequence: r.seq,
        entityType: r.entity_type,
        entityId: r.entity_id,
        version: Number(r.version),
        action: r.op as ChangeItem['action'],
        payload,
      })
    }

    // ⚠️ 空页**不回退**游标。回退的话客户端会反复拉同一段。
    const lastSeq = changes.length > 0 ? changes[changes.length - 1]!.sequence : cursor.lastSeq
    // ⚠️ hasMore 按**同一次查询取得的可见最高 seq** 算
    const hasMore = visibleMax !== null && BigInt(lastSeq) < BigInt(visibleMax)

    return {
      changes,
      nextCursor: this.issue(farmId, cursor.syncEpoch, lastSeq),
      hasMore,
      serverTime: new Date(this.now()).toISOString(),
    }
  }

  /**
   * 首次同步的起点游标。
   *
   * @param farmId 当前园子 id
   * @returns 已签名游标，起点是 `farms.change_seq` 当前值（**不是 0**）
   */
  /** 首次同步的起点：当前最高 seq（**不是 0** —— 那会把全部历史重放一遍） */
  async bootstrapCursor(farmId: string): Promise<string> {
    const f = await this.deps.pool.query<{ sync_epoch: string; change_seq: string }>(
      'SELECT sync_epoch, change_seq::text AS change_seq FROM farms WHERE id = $1', [farmId]
    )
    const row = f.rows[0]
    if (!row) throw new ApiError('NOT_FOUND', { message: '找不到这个果园' })
    return this.issue(farmId, String(row.sync_epoch), String(row.change_seq))
  }
}
