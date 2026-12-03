/**
 * 把内置的 32 条建议种进 `content_items`（17 条按期别 + 15 条对症）。**幂等**，每次启动都跑一遍没关系。
 *
 * ⚠️ 为什么必须有这一步：**发布是"整包替换"**，包里只有库里那些行 ——
 *    库里空着就发一个空包，端上把手机上那 32 条全换掉，
 *    也就是"点一下发布，农户手机上的建议全没了"。
 * ⚠️ `ON CONFLICT (kb_id) DO NOTHING`：**已经改过的不许被种子覆盖** ——
 *    专家改了、审定了，重启一次容器就把改动冲掉那是数据事故。
 * ⚠️ 状态种成 `unreviewed` 而不是 `expert_approved`：它们本来就是
 *    "公开资料、未在本地核实"。种成已审定等于替专家签字。
 */
import { LOCAL_ADVICE } from '@shiliu/contracts'
import { Pool } from 'pg'

/** 种子导入结果：这次新插了几条、因已存在跳过几条 */
export interface KbSeedResult {
  inserted: number
  skipped: number
}

/**
 * 把 `@shiliu/contracts` 里的 `LOCAL_ADVICE`（内置 32 条）种进 `content_items`。
 *
 * @param pool 数据库池；启动时由 `main.ts` 调一次，重复调用无害（`ON CONFLICT (kb_id) DO NOTHING`）
 * @returns `{inserted, skipped}` —— 分别是这次新插了几条、因为已存在跳过几条，供启动日志用
 * @sideEffect 插 `content_items`（kind=advice，状态 `unreviewed`，`created_by` 为 NULL）
 */
export async function seedKbAdvice(pool: Pool): Promise<KbSeedResult> {
  let inserted = 0
  let skipped = 0
  for (const a of LOCAL_ADVICE) {
    // ⚠️ `created_by` 写 NULL = **系统导入**（迁移 024 允许为空）。
    //    挑一个管理员写上会把系统导入记成某个真人录的，出事追责时指到他头上
    const r = await pool.query(
      `INSERT INTO content_items
         (id, kb_id, kind, title, body, stages, region, advice_kind, source_ref, source_date, source_type,
          disease_classes, risk_ids, status, created_by)
       VALUES (gen_random_uuid(), $1, 'advice', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
              'unreviewed', NULL)
       ON CONFLICT (kb_id) DO NOTHING`,
      [
        a.id,
        // ⚠️ 标题：建议正文就是一句话，取前 20 字当标题。**不编一个概括性的标题** ——
        //    那会让人以为标题是专家写的
        a.text.slice(0, 20),
        a.text,
        a.stages,
        a.region,
        a.kind,
        a.source.ref,
        a.source.date,
        a.source.type,
        // ⚠️ 对症类才有这个维度；空数组要存成 NULL（见发布里那条注释）
        a.diseases !== undefined && a.diseases.length > 0 ? a.diseases : null,
        a.risks !== undefined && a.risks.length > 0 ? a.risks : null,
      ]
    )
    if ((r.rowCount ?? 0) > 0) inserted += 1
    else skipped += 1
  }
  return { inserted, skipped }
}
