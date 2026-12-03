/**
 * 回填 `media.pixel_count` / `is_animated`。
 *
 * ⚠️ **必须真读文件**。SQL 里补算不了 —— 要读对象存储、要解析文件头。
 *    我第一次加约束时直接失败（82 行 ready 的 pixel_count 是 NULL），
 *    因为**我把"加列"和"上约束"当成一步做了**。
 *
 * ⚠️ 读不出来（文件没了/格式不认识）的，**标 rejected 并写明原因** ——
 *    不填个 0 混过去。填 0 的话约束能过，但那个值是假的。
 *
 * 用法：
 *   DATABASE_URL_MIGRATE=... MEDIA_STORAGE_DRIVER=local-fs MEDIA_LOCAL_ROOT=... \
 *     node --experimental-strip-types scripts/backfill-pixels.ts [--dry-run]
 */
// 什么时候跑：给 `media.pixel_count` 上非空约束之前/之后各跑一次；`--dry-run` 只统计不写库。
// 会写：`media` —— 成功回填 `pixel_count`/`is_animated`；读不出来的整行标 `state='rejected'`。
// 失败：单行失败不中断整批；结尾**不设退出码**，只看最后一行"成功 N / 失败 M"。
import { Pool } from 'pg'

import { readImageInfo } from '../src/modules/media/dimensions.ts'
import { createStorage } from '../src/modules/media/storage.ts'

const dryRun = process.argv.includes('--dry-run')
const url = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL_TEST ?? ''
if (!url) {
  console.error('要 DATABASE_URL_MIGRATE')
  process.exit(1)
}
const driver = (process.env.MEDIA_STORAGE_DRIVER ?? 'local-fs') as 's3' | 'local-fs'
const storage = createStorage({
  driver,
  ...(process.env.MEDIA_LOCAL_ROOT ? { localRoot: process.env.MEDIA_LOCAL_ROOT } : {}),
  s3: {
    endpoint: process.env.S3_ENDPOINT ?? '', region: process.env.S3_REGION ?? '',
    bucket: process.env.S3_BUCKET ?? '', accessKey: process.env.S3_ACCESS_KEY ?? '',
    secretKey: process.env.S3_SECRET_KEY ?? '',
  },
})

const pool = new Pool({ connectionString: url, max: 4 })
const rows = await pool.query<{ id: string; object_key: string; mime_type: string }>(
  `SELECT id, object_key, mime_type FROM media WHERE pixel_count IS NULL AND state = 'ready'`
)
console.log(`  待回填 ${rows.rows.length} 行${dryRun ? '（dry-run，不写库）' : ''}`)

let ok = 0
let failed = 0
for (const row of rows.rows) {
  try {
    const bytes = await storage.get(row.object_key)
    const info = readImageInfo(bytes, row.mime_type)
    if (!dryRun) {
      await pool.query(
        `UPDATE media SET pixel_count = $2, is_animated = $3 WHERE id = $1`,
        [row.id, info.pixelCount, info.animated]
      )
    }
    ok++
  } catch (e) {
    failed++
    const why = e instanceof Error ? e.message : String(e)
    console.log(`  ✗ ${row.id}: ${why}`)
    if (!dryRun) {
      // ⚠️ **标 rejected 并写明原因**，不填 0 混过去。
      //
      //    ⚠️ **必须同时清空 `processed_object_key`** ——
      //    数据库的 `media_ready_ck` 规定「非 ready 状态不能有 processed 键」。
      //    只改 state 会报 `violates check constraint "media_ready_ck"`（实测）。
      //
      //    这是**对的结构**：一个被拒的媒体不该还挂着一个"处理好的对象"。
      //    清掉之后那个对象成了孤儿，由 GC 清理。
      await pool.query(
        `UPDATE media SET state='rejected', failure_code='PIXEL_UNREADABLE',
                          processed_object_key=NULL, version=version+1
          WHERE id=$1`,
        [row.id]
      )
    }
  }
}
console.log(`  回填成功 ${ok}，失败（标 rejected）${failed}`)
await pool.end()
