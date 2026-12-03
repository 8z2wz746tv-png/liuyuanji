#!/usr/bin/env node
/**
 * 把内置的 17 条建议种进 `content_items`。**幂等**，可以每次启动都跑。
 *
 * ⚠️ 为什么必须在部署流程里跑：**发布是"整包替换"** ——
 *    `/api/v1/kb` 发的包里只有库里那些行。库里空着就发一个空包，
 *    端上会把手机上那 17 条全换掉，也就是"点一下发布，农户手机上的建议全没了"。
 *
 * ⚠️ 用**迁移角色**跑（有写权限），跟迁移一样只在 `api` 容器上跑一次。
 *    逻辑在 `src/modules/admin/kb-seed.ts` —— 这里只是入口。
 */
// 什么时候跑：部署流程里每次启动都跑一遍（幂等）；用迁移角色连库。
// 会写：`content_items` —— 只 INSERT、已存在就跳过；不 DELETE、不改已有行。
// 失败：抛错非 0。⚠️ 库里一条建议都没有时发出去的包里也是空的，端上会被整包换掉。
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Pool } from 'pg'

import { seedKbAdvice } from '../src/modules/admin/kb-seed.ts'
import { loadDotenv } from '../src/shared/dotenv.ts'

loadDotenv(dirname(fileURLToPath(import.meta.url)))

const url = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL
if (!url) {
  console.error('缺 DATABASE_URL_MIGRATE（或 DATABASE_URL）')
  process.exit(1)
}

const pool = new Pool({ connectionString: url, max: 1 })
try {
  const r = await seedKbAdvice(pool)
  // ⚠️ 两种结果都要打印：`skipped` 全是"库里已有"时说明跑过一遍了，
  //    而"一条都没插进去"如果是第一次跑，那是个配置问题，不该看着像成功
  console.log(`[kb-seed] 新种 ${r.inserted} 条，已存在跳过 ${r.skipped} 条`)
} finally {
  await pool.end()
}
