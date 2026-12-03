/**
 * 媒体垃圾回收。AC38 最要紧的一条：**已引用图不被误删**。
 *
 * 三种会误删的写法：只看 `state != 'ready'`（漏掉正在被 complete 处理的）；
 * 只看 `expires_at < now()`（complete 进行中还没提交时 GC 会看到旧值）；
 * 删对象时没查 `record_media`。
 * 做法：先选候选 → 逐个在自己事务里锁行复查 → 才删，而且**提交之后才删对象**
 * （反过来事务回滚了就变成"行还在、图没了"）。
 */
import type { Pool } from 'pg'

import type { Storage } from '../../modules/media/storage.ts'

export interface MediaGcDeps {
  pool: Pool
  storage: Storage
  now?: () => number
}

export interface MediaGcResult {
  /** 扫描到的候选数 */
  scanned: number
  /** 实际删掉的会话数 */
  deletedRows: number
  /** 删掉的对象数（原始 + 处理后的） */
  deletedObjects: number
  /** **因为被引用而跳过**的 —— 这条要有，否则"少删了"和"忘了删"分不清 */
  skippedReferenced: number
  /** 复查时发现已经变成 ready 而跳过的 */
  skippedBecameReady: number
}

/** 未完成的上传会话保留多久（超过就回收） */
export const UPLOAD_TTL_SECONDS = 24 * 3600

/**
 * 扫一遍媒体表，回收"没上传完/被拒"的超时会话及其对象。
 * @param deps.pool worker 的连接池
 * @param deps.storage 存储驱动（`createStorage` 的产物），用来删对象
 * @param deps.now 注入时钟；缺省 `Date.now`（测试用固定时间来造超时）
 * @returns 扫描数 / 删掉的行数 / 删掉的对象数 / 两种跳过计数
 * @throws 锁行复查或删行出错时上抛（队列记失败重试）；但**单个对象删不掉不中断**
 * @sideEffect 删 `media` 行、删存储里的对象
 */
export async function runMediaGc(deps: MediaGcDeps): Promise<MediaGcResult> {
  const now = deps.now ? deps.now() : Date.now()
  const out: MediaGcResult = { scanned: 0, deletedRows: 0, deletedObjects: 0, skippedReferenced: 0, skippedBecameReady: 0 }

  const candidates = await deps.pool.query<{ id: string }>(
    `SELECT id
       FROM media
      WHERE state IN ('awaiting_upload', 'rejected')
        AND created_at < to_timestamp($1 / 1000.0)
        AND (expires_at IS NULL OR expires_at < now())
      ORDER BY created_at
      LIMIT 500`,
    [now - UPLOAD_TTL_SECONDS * 1000]
  )
  out.scanned = candidates.rows.length

  for (const c of candidates.rows) {
    const client = await deps.pool.connect()
    try {
      await client.query('BEGIN')
      // ⚠️ **锁行 + 复查状态**。不复查的话，
      //    从"选出候选"到"删"之间这张照片可能已经被 complete 成功转成 ready 了。
      const cur = await client.query<{ state: string; object_key: string; processed_object_key: string | null }>(
        `SELECT state, object_key, processed_object_key FROM media WHERE id = $1 FOR UPDATE`,
        [c.id]
      )
      const row = cur.rows[0]
      if (!row) { await client.query('ROLLBACK'); continue }
      if (row.state === 'ready' || row.state === 'processing') {
        // 在候选之后被处理了 —— **绝不能删**
        out.skippedBecameReady += 1
        await client.query('ROLLBACK')
        continue
      }

      // ⚠️ **被业务记录引用的不删**。直接问数据库，不靠"理论上附不上去"。
      const ref = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM record_media WHERE media_id = $1`, [c.id]
      )
      if (Number(ref.rows[0]?.n ?? 0) > 0) {
        out.skippedReferenced += 1
        await client.query('ROLLBACK')
        continue
      }

      await client.query(`DELETE FROM media WHERE id = $1`, [c.id])
      await client.query('COMMIT')
      out.deletedRows += 1

      // ⚠️ **提交之后才删对象**。反过来（先删对象再提交）的话，
      //    事务一回滚就变成"行还在、图没了"。
      //    ⚠️ 对象删不掉**不中断 GC** —— 否则第一个坏对象之后的全都不回收了
      for (const key of [row.object_key, row.processed_object_key]) {
        if (key === null) continue
        try {
          await deps.storage.delete(key)
          out.deletedObjects += 1
        } catch { /* 记不上就跳过，行已经删了，对象是孤儿 */ }
      }
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }
  return out
}
