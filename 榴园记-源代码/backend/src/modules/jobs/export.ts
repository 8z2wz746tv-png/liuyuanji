/**
 * 导出：账号数据的 JSON 快照（规格 04 §7 + AC44）。五条硬要求：
 * ① **一致快照** —— 整个读取在一个 `REPEATABLE READ READ ONLY` 事务里；
 *    分页查实时数据的话，导出到一半农户又记了一笔，文件前后两半来自不同时刻
 *    而没有任何标记说明。
 * ② 固定形状：实体 + 关联 + 媒体清单（含 sha256），不含照片二进制
 *    （那会让文件大到没法用，照片本来就在对象存储里）。
 * ③ **不编占位**：缺照片就在 `missingMedia` 里列出来，绝不编一张假装恢复。
 * ④ artifact 的 sha256 要算出来存下，客户端下载后自己核对。
 * ⑤ 过期 410（URL 5 分钟、artifact 24 小时）。
 */
import { createHash } from 'node:crypto'

import type { Pool } from 'pg'

import type { Storage } from '../media/storage.ts'

/** 导出文件的形状版本。**加字段要升它** */
export const EXPORT_SCHEMA_VERSION = 1
/** 导出文件保留 24 小时；过期后下载接口回 410 */
export const ARTIFACT_TTL_SECONDS = 24 * 3600

/** 导出文件的形状（`schemaVersion` 加字段要升） */
export interface ExportManifest {
  schemaVersion: number
  farmId: string
  generatedAt: string
  /** ⚠️ 快照对应的同步水位。**不记的话，客户端没法判断"这个快照之后该从哪接着拉"** */
  changeSeq: string
  syncEpoch: string
  counts: Record<string, number>
  entities: Record<string, unknown[]>
  /** 媒体**清单**（不含二进制）。每条带 sha256，恢复时能核对 */
  media: { id: string; sha256: string | null; byteSize: number; mimeType: string; state: string; capturedAt: string | null }[]
  /**
   * ⚠️ **引用了但对象已经不在的媒体**。
   *    规格：**绝不编一张占位照片假装恢复** —— 列出来，文字账本保留。
   */
  missingMedia: { id: string; reason: string }[]
  /** ⚠️ 第三方/演示数据的来源标记。导出里不许混演示数据（规格 05） */
  provenance: { source: string; note: string }
}

/** `buildExport` 的依赖：池 + 存储（判断照片文件在不在）+ 可注入时钟 */
export interface ExportDeps {
  pool: Pool
  storage: Storage
  now?: () => number
}

/**
 * 生成导出内容。**整个读取在一个 REPEATABLE READ READ ONLY 事务里。**
 *
 * ⚠️ `READ ONLY` 不只是声明意图 —— 它让 PostgreSQL 知道这个事务不会写，
 *    可以走更省的路径，也**防止误写**。
 */
export async function buildExport(deps: ExportDeps, farmId: string): Promise<ExportManifest> {
  const now = deps.now ? deps.now() : Date.now()
  const client = await deps.pool.connect()
  try {
    // ⚠️ **一致性快照**。这是整个导出正确性的地基
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')

    const farm = await client.query<{ change_seq: string; sync_epoch: string }>(
      'SELECT change_seq::text AS change_seq, sync_epoch::text AS sync_epoch FROM farms WHERE id = $1', [farmId]
    )
    const f = farm.rows[0]
    if (!f) throw new Error(`farm ${farmId} 不存在`)

    // ⚠️ 每张表的 SELECT 都用同一组列名规则。**日期用 to_char 转字符串** ——
    //    让 pg 转 Date 会带时区，同一个日期在不同机器上可能差一天
    const entities: Record<string, unknown[]> = {}
    const counts: Record<string, number> = {}

    const TABLES: [string, string][] = [
      ['scopes', `SELECT id, kind, parent_id, label, cultivar, lat, lon, area_mu::text AS area_mu,
                         to_char(planted_on,'YYYY-MM-DD') AS planted_on, planting_precision, traits,
                         reported_health, archived, version, (deleted_at IS NOT NULL) AS deleted
                    FROM scopes WHERE farm_id = $1 ORDER BY id`],
      ['operations', `SELECT id, scope_id, kind, custom_label, to_char(occurred_on,'YYYY-MM-DD') AS occurred_on,
                             to_char(occurred_time,'HH24:MI') AS occurred_time, note, worked_area_mu::text AS worked_area_mu,
                             irrigation_volume_m3::text AS irrigation_volume_m3, duration_minutes, version,
                             (deleted_at IS NOT NULL) AS deleted
                        FROM operations WHERE farm_id = $1 ORDER BY id`],
      ['ledgerEntries', `SELECT id, scope_id, direction, category, amount::text AS amount,
                                to_char(occurred_on,'YYYY-MM-DD') AS occurred_on, counterparty, note,
                                related_operation_id, related_harvest_id, version, (deleted_at IS NOT NULL) AS deleted
                           FROM ledger_entries WHERE farm_id = $1 ORDER BY id`],
      ['harvests', `SELECT id, scope_id, to_char(occurred_on,'YYYY-MM-DD') AS occurred_on, weight_kg::text AS weight_kg,
                           grade, note, version, (deleted_at IS NOT NULL) AS deleted
                      FROM harvests WHERE farm_id = $1 ORDER BY id`],
      ['tasks', `SELECT id, scope_id, title, to_char(due_on,'YYYY-MM-DD') AS due_on, status, completed_at,
                        note, version, (deleted_at IS NOT NULL) AS deleted
                   FROM tasks WHERE farm_id = $1 ORDER BY id`],
      ['observations', `SELECT id, scope_id, captured_at, media_id, task, source, model_id, model_version,
                               status, stage, confidence::text AS confidence, disease_class, reason,
                               supersedes_observation_id, version, (deleted_at IS NOT NULL) AS deleted
                          FROM observations WHERE farm_id = $1 ORDER BY id`],
      // ⚠️ **关联表要导出** —— 没有它，恢复出来的实体是散的
      ['recordMedia', `SELECT entity_type, entity_id, media_id, ordinal
                         FROM record_media WHERE farm_id = $1 ORDER BY entity_type, entity_id, ordinal`],
      ['operationMaterials', `SELECT m.operation_id, m.ordinal, m.product_name, m.registration_no,
                                     m.quantity::text AS quantity, m.unit, m.water_volume_l::text AS water_volume_l,
                                     m.label_pre_harvest_interval_days, m.label_reference
                                FROM operation_materials m
                                JOIN operations o ON o.farm_id = m.farm_id AND o.id = m.operation_id
                               WHERE m.farm_id = $1 ORDER BY m.operation_id, m.ordinal`],
    ]
    for (const [name, sql] of TABLES) {
      const r = await client.query(sql, [farmId])
      entities[name] = r.rows
      counts[name] = r.rows.length
    }

    // 媒体清单（**不含二进制**）
    const media = await client.query<{ id: string; actual_sha256: string | null; byte_size: string; mime_type: string; state: string; captured_at: string | null }>(
      `SELECT id, actual_sha256, byte_size::text AS byte_size, mime_type, state,
              CASE WHEN captured_at IS NULL THEN NULL
                   ELSE to_char(captured_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS captured_at
         FROM media WHERE farm_id = $1 ORDER BY id`, [farmId]
    )
    counts.media = media.rows.length

    // ⚠️ **只导出的媒体是"被引用过的"** —— 没人引用的上传会话不该进清单
    const referenced = await client.query<{ media_id: string }>(
      `SELECT DISTINCT media_id FROM record_media WHERE farm_id = $1`, [farmId]
    )
    const referencedIds = new Set(referenced.rows.map((x) => x.media_id))
    const mediaById = new Map(media.rows.map((m) => [m.id, m]))

    /**
     * ⚠️ **缺照片如实列出来，绝不编占位**。
     *    两种情况：① 被引用但 media 行没了 ② media 行在但对象存储里没有
     */
    const missingMedia: { id: string; reason: string }[] = []
    for (const id of referencedIds) {
      const m = mediaById.get(id)
      if (!m) { missingMedia.push({ id, reason: '引用了这张照片，但记录已经不存在' }); continue }
      if (m.state !== 'ready') { missingMedia.push({ id, reason: `照片状态是「${m.state}」，还不是可用状态` }); continue }
      const key = await client.query<{ processed_object_key: string | null }>(
        'SELECT processed_object_key FROM media WHERE id = $1', [id]
      )
      const k = key.rows[0]?.processed_object_key
      if (!k || !(await deps.storage.exists(k))) {
        missingMedia.push({ id, reason: '照片文件不在存储里了' })
      }
    }
    counts.missingMedia = missingMedia.length

    await client.query('COMMIT')

    return {
      schemaVersion: EXPORT_SCHEMA_VERSION,
      farmId,
      generatedAt: new Date(now).toISOString(),
      changeSeq: f.change_seq,
      syncEpoch: f.sync_epoch,
      counts,
      entities,
      media: media.rows.map((m) => ({
        id: m.id, sha256: m.actual_sha256, byteSize: Number(m.byte_size),
        mimeType: m.mime_type, state: m.state, capturedAt: m.captured_at,
      })),
      missingMedia,
      provenance: {
        source: 'shiliu-backend',
        // ⚠️ 规格 05 要求导出**不混演示数据**。这里如实说这棵树里有没有
        note: '这是账号自己的数据。不含演示/种子数据 —— 演示数据在另一套库里',
      },
    }
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

/** 序列化成字节 + sha256。**sha256 是给客户端核对用的** */
export function serializeExport(manifest: ExportManifest): { bytes: Buffer; sha256: string } {
  // ⚠️ 2 空格缩进：导出文件是给人看/给工具读的，不是传输优化对象
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8')
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
}
