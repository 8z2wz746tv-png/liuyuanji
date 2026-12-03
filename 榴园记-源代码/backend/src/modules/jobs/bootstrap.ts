/**
 * 全量快照（规格 04 §6）。首次同步、或设备落后太多时用。
 *
 * ⚠️ 复用 `buildExport` 不另写一遍读取逻辑 —— 各写一套的话，
 *    "导出要不要含关联表"这类改动会只改一边。
 * ⚠️ 比导出多四样：① 服务端签发的 changesCursor（客户端切完本地库要从它拉增量，
 *    没有就只能从 0 重放全部历史）；② 可恢复的墓碑（没有它，客户端本地一条
 *    已被物理清理的记录永远删不掉）；③ 解压后 100MiB 上限，超了报
 *    `SNAPSHOT_TOO_LARGE` 转人工，**不能截断成功**（截断的话客户端拿到半份数据
 *    且看不出来）；④ 不含敏感字段（凭证、手机号密文、私钥、未授权训练数据）。
 */
import type { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import type { TokenService } from '../auth/token.ts'
import type { Storage } from '../media/storage.ts'
import { buildExport, serializeExport, type ExportDeps, type ExportManifest } from './export.ts'

/** 快照 schema 版本。**加字段要升它** */
export const SNAPSHOT_SCHEMA_VERSION = 1
/** 解压后大小上限 100MiB（规格 04 §6） */
export const MAX_SNAPSHOT_BYTES = 100 * 1024 * 1024

/** 全量快照 = 导出内容 + 增量起点的 `changesCursor` + 墓碑 + 水位 */
export interface SnapshotManifest extends ExportManifest {
  /** ⚠️ 切完本地库之后从这个游标拉增量 */
  changesCursor: string
  /** ⚠️ 已物理清理的实体。没有它，客户端删不掉本地那条 */
  tombstones: { entityType: string; entityId: string; lastVersion: number; purgedAt: string }[]
  /** 快照里的媒体**清单**（不含二进制），跟导出同形 */
  highWaterMark: string
}

/** `buildSnapshot` 的依赖：池 + 存储 + 签发游标的 `TokenService` */
export interface BootstrapDeps {
  pool: Pool
  storage: Storage
  tokens: TokenService
  now?: () => number
}

/**
 * 生成快照。
 *
 * ⚠️ 读取走 `buildExport` 的 **REPEATABLE READ READ ONLY** 事务，
 *    所以 `changeSeq` 和实体内容是**同一个时刻**的 ——
 *    这正是"快照生成期间的写入不会漏"的依据：
 *    那些写入的 seq 大于 highWaterMark，客户端切完之后拉增量就能拿到。
 */
export async function buildSnapshot(deps: BootstrapDeps, farmId: string): Promise<SnapshotManifest> {
  const now = deps.now ? deps.now() : Date.now()

  // 复用导出的读取逻辑（同一套一致快照 + 同一份表清单）
  const exportDeps: ExportDeps = {
    pool: deps.pool,
    storage: deps.storage,
    ...(deps.now ? { now: deps.now } : {}),
  }
  const base = await buildExport(exportDeps, farmId)

  // ⚠️ 墓碑：单独查。它**不在**实体表里（那些行已经物理清理了）
  const t = await deps.pool.query<{ entity_type: string; entity_id: string; last_version: number; purged_at: string }>(
    `SELECT entity_type, entity_id, last_version,
            to_char(purged_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS purged_at
       FROM entity_tombstones WHERE farm_id = $1 ORDER BY purged_at`,
    [farmId]
  )

  // ⚠️ **游标由服务端签发**（HMAC 签名），对应 highWaterMark。
  //    客户端没法自己造一个指到别处的游标。
  //    ⚠️ 签名逻辑不在这里再写一遍 —— 归 `modules/sync/cursor.ts`，
  //       那 60 行的格式细节（字段顺序、base64url 填充位）是踩过坑的。
  const changesCursor = deps.tokens.signChangesCursor(farmId, base.syncEpoch, base.changeSeq, now)

  return {
    ...base,
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    changesCursor,
    highWaterMark: base.changeSeq,
    tombstones: t.rows.map((r) => ({
      entityType: r.entity_type, entityId: r.entity_id,
      lastVersion: r.last_version, purgedAt: r.purged_at,
    })),
  }
}

/**
 * 序列化并**检查大小上限**。
 *
 * ⚠️ 超限**明确失败**，不截断（规格 04 §6：「超过返回 SNAPSHOT_TOO_LARGE
 *    并人工升级方案，**不能截断成功**」）。
 *    截断的话客户端拿到半份数据，而且**没有任何迹象**说明它不全 ——
 *    这比明确失败危险得多。
 */
export function serializeSnapshot(m: SnapshotManifest): { bytes: Buffer; sha256: string } {
  const r = serializeExport(m)
  if (r.bytes.byteLength > MAX_SNAPSHOT_BYTES) {
    throw new ApiError('VALIDATION_FAILED', {
      message: '这个果园的数据太多了，一次快照装不下',
      hint: `上限 ${MAX_SNAPSHOT_BYTES / 1024 / 1024}MiB。请联系我们走人工迁移方案`,
      details: { byteSize: r.bytes.byteLength, limit: MAX_SNAPSHOT_BYTES, code: 'SNAPSHOT_TOO_LARGE' },
    })
  }
  return r
}
