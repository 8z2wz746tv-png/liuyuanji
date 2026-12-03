/**
 * 清掉端到端测试留下的内容条目。
 *
 * ⚠️ 为什么要这个脚本：`admin/test/e2e-modules.mjs` 每跑一次都会造一条"已审定"的
 *    `端到端政策…`。内容**没有删除接口**（产品上只能作废），而作废的内容
 *    **仍然会进签名包**（端上靠 `isVisible` 隐藏）—— 所以只作废的话，
 *    农户手机里会一直堆着"端到端政策1792…"这种测试数据。
 *    清理只能走这个脚本（直接删行）。
 *
 * ⚠️ 只删 `title LIKE '端到端%'`（e2e 的固定前缀）—— 不碰任何真实内容。
 *
 * 用法：
 *   node --experimental-strip-types scripts/purge-test-content.ts
 */
// 什么时候跑：手工，跑完 `admin/test/e2e-modules.mjs` 之后；跑在能连库的开发/联调机上。
// 会删：`content_items` 里 `title LIKE '端到端%'` 的行 —— **DELETE，删了就回不来**。
// 失败：没有 try/catch，抛错直接非 0 退出；已经删掉的那部分不会回滚。
import { Pool } from 'pg'

/**
 * ⚠️ 用**迁移/超管**连接：应用角色对 content_items 没有 DELETE 权限（产品上只允许作废），
 *    所以清理测试数据只能走超管 —— 跟 `reset-test-accounts.ts` 同一个口径。
 */
const url = process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL_SUPER ?? process.env.DATABASE_URL
const pool = new Pool({ connectionString: url, max: 1 })
try {
  const r = await pool.query<{ id: string; title: string; status: string }>(
    `DELETE FROM content_items WHERE title LIKE '端到端%' RETURNING id, title, status`
  )
  if (r.rowCount === 0) {
    console.log('没有测试内容需要清（标题前缀 端到端%）')
  } else {
    console.log(`清掉 ${r.rowCount} 条测试内容：`)
    for (const row of r.rows) console.log(`  [${row.status}] ${row.title}`)
    console.log('\n⚠️ 清完要重发一版，否则手机上的包还是旧的：后台「发布」点一次')
  }
} finally {
  await pool.end()
}
