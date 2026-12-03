/**
 * `restore:apply` —— 把备份恢复成一个**新 farm**（规格 04 §7）。
 * 同一个 plan 重复执行返回同一 newFarmId；需要受控运维身份和人类确认，不暴露公网接口。
 *
 * ⚠️ "只能恢复到新 farm"是安全设计：恢复到已有 farm 时备份里的 id 可能跟现有的撞上，
 *    要么覆盖（丢数据）要么中途失败。新 farm 意味着没有任何已有的行会被碰到。
 * ⚠️ ID 必须**全部重映射**：照搬的话同一备份恢复两次会撞主键，
 *    而且备份里的 id 可能跟别的账号相同（同 farm 内唯一、跨 farm 不唯一）。
 * ⚠️ 整个过程**一个事务**：留一个"恢复了一半"的 farm 比恢复失败更糟 ——
 *    用户会以为数据回来了。
 */
import { randomUUID } from 'node:crypto'

import type { Pool, PoolClient } from 'pg'

import { ApiError } from '../plugins/errors.ts'

export interface ApplyResult {
  newFarmId: string
  /**
   * ⚠️ **恢复出来的园子是不是归档状态**（现在恒为 true）。
   *    调用方（CLI）必须据此告诉运维"用户现在看不到它"，
   *    并给出启用命令 —— 不然运维以为恢复完就完事了。
   */
  archived: boolean
  planId: string
  /** ⚠️ 重复 apply 时是 true，且 newFarmId 跟第一次相同 */
  alreadyApplied: boolean
  /**
   * ⚠️ **确认码这次有没有被校验过**。
   *
   *    已应用的 plan 走的是"幂等短路"，**确认码压根没比对**。
   *    不把这个事实传出去的话，运维会以为"我给的确认码被验过了" ——
   *    而他可能给的是一串乱码。
   *
   *    这不是安全问题（已应用的 plan 改不了任何东西），
   *    是**别让输出撒谎**。
   */
  confirmVerified: boolean
  /** 每个实体类型恢复了多少条 */
  restored: Record<string, number>
  /** ⚠️ **没能恢复的照片**。规格：绝不编占位 */
  missingMedia: { oldId: string; reason: string }[]
}

export interface ApplyDeps {
  pool: Pool
  /** ⚠️ 恢复出来的 farm 的归属人。**必填** —— 没主的果园谁也看不到 */
  ownerUserId: string
  /**
   * ⚠️ **重新读备份文件**。
   *    plan 里不存文件内容（那会让表涨到几十 MB），
   *    所以 apply 要再读一次，靠 `file_sha256` 核对"还是那份文件"。
   */
  readBackup: () => Promise<Buffer>
  now?: () => number
}

/** 备份里的实体行 */
type Row = Record<string, unknown>

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/**
 * 按已 check 过的计划把备份恢复成一个**新 farm**（整段一个事务）。
 * @param deps.pool 连接池；`ownerUserId` 是新园子的归属人（CLI `--owner`）
 * @param deps.readBackup 重新读备份文件，用来核对 `file_sha256`（plan 里不存文件内容）
 * @param planId 来源 `restore:check` 输出的 planId
 * @param confirmSha256 人类确认码，必须等于 plan 的 `plan_sha256`（确认的是那份差异，不是文件名）
 * @param operator 执行人，写进 `farms.import_source`（`restore:<源>:by:<人>`）
 * @returns newFarmId / archived（恒 true）/ restored 计数 / missingMedia
 * @throws ApiError NOT_FOUND（没有这个计划）/ SYNC_RESET_REQUIRED（计划过期）/ VALIDATION_FAILED（确认码不符、文件换了）
 * @sideEffect 插 `farms` `scopes` 各业务表 + `operation_materials`，回写 `restore_plans`
 */
export async function applyRestore(
  deps: ApplyDeps,
  planId: string,
  confirmSha256: string,
  operator: string
): Promise<ApplyResult> {
  const now = deps.now ? deps.now() : Date.now()

  const planRow = await deps.pool.query<{
    file_sha256: string; file_bytes: string; plan_sha256: string; source_farm_id: string;
    counts: Record<string, number>; diffs: unknown[]; expires_at: Date; applied_at: Date | null; new_farm_id: string | null;
  }>(
    `SELECT file_sha256, file_bytes::text AS file_bytes, plan_sha256, source_farm_id, counts, diffs,
            expires_at, applied_at, new_farm_id
       FROM restore_plans WHERE id = $1`, [planId]
  )
  const plan = planRow.rows[0]
  if (!plan) throw new ApiError('NOT_FOUND', { message: `找不到计划 ${planId}，先跑 restore:check` })

  // ⚠️ **幂等**：已经应用过就返回**同一个 newFarmId**，不再做任何事。
  //    规格明写「同 plan 重复执行返回同一 newFarmId」。
  //    ⚠️ 这一步要在过期检查**之前** —— 一个已应用的 plan 过期了，
  //       重复执行也该返回同一个结果，而不是报"计划过期了"
  if (plan.applied_at !== null && plan.new_farm_id !== null) {
    return {
      newFarmId: plan.new_farm_id, planId, alreadyApplied: true,
      archived: true, confirmVerified: false,
      restored: (plan.counts ?? {}) as Record<string, number>,
      missingMedia: [],
    }
  }

  if (plan.expires_at.getTime() < now) {
    throw new ApiError('SYNC_RESET_REQUIRED', {
      message: '这个恢复计划已经过期了',
      hint: '重新跑一次 restore:check 生成新计划（过期是为了保证你确认的是当前那份差异）',
    })
  }

  // ⚠️ **人类确认的凭据**：`--confirm` 必须等于 check 打出来的 planSha256。
  //    这不是形式主义 —— 它保证运维确认的是**那份差异清单**，
  //    而不是"我大概看过那个文件"
  if (confirmSha256 !== plan.plan_sha256) {
    throw new ApiError('VALIDATION_FAILED', {
      message: '确认码跟计划对不上',
      hint: '把 restore:check 输出的 planSha256 原样传给 --confirm',
      details: { expected: plan.plan_sha256, got: confirmSha256 },
    })
  }

  // ⚠️ plan 里**不存备份文件内容**（那会让表涨到几十 MB）。
  //    所以 apply 要重新读文件 —— 靠 file_sha256 核对"还是那份文件"
  const diffsList = (plan.diffs ?? []) as { kind: string; message: string }[]
  const realDiffs = diffsList.filter((d) => d.kind !== 'MISSING_MEDIA')
  if (realDiffs.length > 0) {
    // ⚠️ 有实质差异**不自动放行** —— 让人显式确认。
    //    （缺照片不算实质差异：规格要求文字账本照常恢复）
    throw new ApiError('VALIDATION_FAILED', {
      message: `这份备份有 ${realDiffs.length} 处结构问题，不能直接恢复`,
      hint: '先看 restore:check 的差异清单，确认要不要人工处理',
      details: { diffs: realDiffs.slice(0, 20) },
    })
  }

  const bytes = await deps.readBackup()
  // ⚠️ **重新核对 sha256**：check 的是一个文件，apply 的可能已经换了
  const { createHash } = await import('node:crypto')
  const actualSha = createHash('sha256').update(bytes).digest('hex')
  if (actualSha !== plan.file_sha256) {
    throw new ApiError('VALIDATION_FAILED', {
      message: '备份文件跟 check 时不是同一份了',
      hint: '重新跑 restore:check',
      details: { expected: plan.file_sha256, got: actualSha },
    })
  }
  // ⚠️ **媒体在顶层 `media`，不在 `entities` 里**（导出就是这么放的）。
  //    我第一版从 `entities.media` 找，循环压根没跑，
  //    `missingMedia` 永远是空的 —— 测试报"要如实报出来"才发现。
  //    这种 bug 不会抛错，只会**静默少做一件事**。
  const backup = JSON.parse(bytes.toString('utf8')) as {
    entities?: Record<string, Row[]>
    media?: Row[]
    missingMedia?: Row[]
  }
  const entities = backup.entities ?? {}
  const mediaRows = Array.isArray(backup.media) ? backup.media : []

  const newFarmId = randomUUID()
  const client = await deps.pool.connect()
  try {
    // ⚠️ **一个事务**。做到一半失败要全部回滚 ——
    //    留个"恢复了一半"的 farm 比失败更糟：用户以为数据回来了
    await client.query('BEGIN')

    // ⚠️ 恢复出来的 farm 要有**归属人**。规格说 apply 需要 `--owner <userId>`，
    //    那个在 check 时定了；这里从 plan 的 requested_by 拿不到 userId，
    //    所以 apply 的签名里要带 owner。**见 CLI**。
    const owner = deps.ownerUserId
    /**
     * ⚠️ **恢复出来的园子标 `archived = true`，不自动变成"活园"。**
     *
     *    两个理由：
     *    ① **不能动用户现有的数据**。恢复的是**旧备份**，
     *       而用户可能正在用一个更新的园子 —— 自动切换等于把新数据藏起来。
     *    ② **014 的唯一索引只管 `archived = false`**，所以标归档天然不冲突，
     *       不用为"恢复"这个场景给约束开后门。
     *
     *    代价：恢复完**用户看不到**。所以 CLI 必须**明说**，
     *    并给出启用命令 —— 见 `scripts/restore-activate.ts`。
     */
    await client.query(
      `INSERT INTO farms (id, owner_user_id, sync_epoch, import_source, imported_at, imported_from_plan, archived)
       VALUES ($1,$2,gen_random_uuid(),$3,now(),$4,true)`,
      [newFarmId, owner, `restore:${plan.source_farm_id}`, planId]
    )

    // ── ID 重映射表。**所有外键都要经过它** ──
    const idMap = new Map<string, string>()
    const mapId = (old: unknown): string | null => {
      const s = str(old)
      if (s === null) return null
      return idMap.get(s) ?? null
    }
    const restored: Record<string, number> = {}

    /* ── ① scopes（按层级顺序：plot → block → tree） ──
       ⚠️ **顺序很重要**：parent_id 是自引用外键，
          子节点必须先有父。乱序插会撞 FK。 */
    const scopes = (entities.scopes ?? []) as Row[]
    const order: Record<string, number> = { plot: 0, block: 1, tree: 2, fruit: 3 }
    const sortedScopes = [...scopes].sort((a, b) => (order[String(a.kind)] ?? 9) - (order[String(b.kind)] ?? 9))
    for (const sc of sortedScopes) {
      const oldId = str(sc.id)!
      const newId = randomUUID()
      idMap.set(oldId, newId)
      // ⚠️ 先插**不带 parent_id**，等全部插完再回填 ——
      //    同层内也可能有先后依赖（虽然现在只有三层）
      await client.query(
        `INSERT INTO scopes (id,farm_id,kind,parent_id,label,cultivar,lat,lon,area_mu,planted_on,
                             planting_precision,traits,reported_health,archived,version,deleted_at)
         VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,$8::numeric,$9,$10,$11,$12,$13,$14,
                 CASE WHEN $15 THEN now() ELSE NULL END)`,
        [newId, newFarmId, String(sc.kind), String(sc.label ?? '（无名）'),
         str(sc.cultivar), num(sc.lat), num(sc.lon), str(sc.area_mu),
         str(sc.planted_on), str(sc.planting_precision),
         Array.isArray(sc.traits) ? sc.traits : [], str(sc.reported_health),
         sc.archived === true, num(sc.version) ?? 1, sc.deleted === true]
      )
      restored.scopes = (restored.scopes ?? 0) + 1
    }
    // 回填 parent_id
    for (const sc of sortedScopes) {
      const oldParent = str(sc.parent_id)
      if (oldParent === null) continue
      const newId = mapId(sc.id)!
      const newParent = mapId(oldParent)
      if (newParent === null) continue
      await client.query(`UPDATE scopes SET parent_id=$2, version=version+1 WHERE id=$1`, [newId, newParent])
    }

    /* ── ② 业务实体 ── */
    const SCOPE_FK: [string, string][] = [
      ['operations', 'operation'],
      ['ledgerEntries', 'ledger_entry'],
      ['harvests', 'harvest'],
      ['tasks', 'task'],
    ]
    for (const [key, entityType] of SCOPE_FK) {
      for (const row of (entities[key] ?? []) as Row[]) {
        const newId = randomUUID()
        idMap.set(str(row.id)!, newId)
        const newScope = mapId(row.scope_id)
        if (newScope === null) {
          // ⚠️ 悬空外键**必须抛**。check 应该已经报过 DANGLING_REFERENCE，
          //    走到这里说明 check 和 apply 的判断不一致 —— 不能静默跳过
          throw new Error(`${key} ${String(row.id)} 的 scope_id 找不到对应 —— check 应该报过`)
        }
        await insertEntity(client, newFarmId, key, entityType, newId, newScope, row)
        restored[key] = (restored[key] ?? 0) + 1
      }
    }

    /* ── ③ 观察（supersedes 是自引用，要两趟） ── */
    const obs = (entities.observations ?? []) as Row[]
    for (const row of obs) {
      const newId = randomUUID()
      idMap.set(str(row.id)!, newId)
      const newScope = mapId(row.scope_id)
      if (newScope === null) throw new Error(`observation ${String(row.id)} 的 scope_id 找不到`)
      await client.query(
        `INSERT INTO observations (id,farm_id,scope_id,captured_at,media_id,task,source,model_id,model_version,
                                   status,stage,confidence,disease_class,reason,supersedes_observation_id,version,deleted_at)
         VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11::numeric,$12,$13,NULL,$14,
                 CASE WHEN $15 THEN now() ELSE NULL END)`,
        [newId, newFarmId, newScope, row.captured_at ?? new Date().toISOString(),
         String(row.task), String(row.source), str(row.model_id), str(row.model_version),
         String(row.status), str(row.stage), str(row.confidence), str(row.disease_class),
         str(row.reason), num(row.version) ?? 1, row.deleted === true]
      )
      restored.observations = (restored.observations ?? 0) + 1
    }
    for (const row of obs) {
      const oldSup = str(row.supersedes_observation_id)
      if (oldSup === null) continue
      const newSup = mapId(oldSup)
      if (newSup === null) continue
      await client.query(`UPDATE observations SET supersedes_observation_id=$2, version=version+1 WHERE id=$1`, [mapId(row.id)!, newSup])
    }

    /* ── ④ 农事用料（挂在 operations 上） ── */
    for (const row of (entities.operationMaterials ?? []) as Row[]) {
      const newOp = mapId(row.operation_id)
      if (newOp === null) continue
      await client.query(
        `INSERT INTO operation_materials (farm_id,operation_id,ordinal,product_name,registration_no,
                                          quantity,unit,water_volume_l,label_pre_harvest_interval_days,label_reference)
         VALUES ($1,$2,$3,$4,$5,$6::numeric,$7,$8::numeric,$9,$10)`,
        [newFarmId, newOp, num(row.ordinal) ?? 0, String(row.product_name), str(row.registration_no),
         String(row.quantity), String(row.unit), str(row.water_volume_l),
         num(row.label_pre_harvest_interval_days), str(row.label_reference)]
      )
      restored.operationMaterials = (restored.operationMaterials ?? 0) + 1
    }

    /* ── ⑤ 媒体 ──
       ⚠️ **照片二进制不在备份里**（规格明写）。
          所以这里只能建 media 行、**不能建对象** ——
          恢复出来的照片是"记录在、文件缺"的状态。
          规格：「缺照片时列 missingMedia 并保留文字账本，**绝不编一张占位照片假装恢复**」。 */
    const missingMedia: { oldId: string; reason: string }[] = []
    for (const m of mediaRows) {
      const oldId = str(m.id)!
      // ⚠️ **一行都不建**，只记进 missingMedia。
      //
      //    为什么不建行：媒体表有两条硬约束 ——
      //      · `ready` 必须有 `processed_object_key` 和 `pixel_count`
      //      · 非 ready 必须有 `expires_at` 且不能有 processed 键
      //    照片文件不在（备份不含二进制），**两条都满足不了**。
      //    硬填的话要么违反约束，要么把一条没有文件的记录标成 ready ——
      //    那就是规格明禁的"编一张占位照片假装恢复"。
      //
      //    ⚠️ 所以 `recordMedia` 关联也**一并跳过**：
      //       指向不存在的 media 的关联，只会让界面显示一堆加载不出来的占位。
      //       文字账本（operations 等）**照常恢复** —— 那才是规格要的。
      missingMedia.push({
        oldId,
        reason: '备份不含照片二进制。这条记录的照片需要重新上传（文字账本已恢复）',
      })
    }

    /* ── ⑥ 写回执 ── */
    // ⚠️ 把**谁执行了**记进 farms 的 import_source —— 规格要求"保留 import 来源"，
    //    而"来源"包括**哪份计划**和**谁批的**。出问题时要能一路查回去
    await client.query(
      `UPDATE farms SET import_source = $2 WHERE id = $1`,
      [newFarmId, `restore:${plan.source_farm_id}:by:${operator}`]
    )
    await client.query(
      `UPDATE restore_plans SET applied_at = now(), new_farm_id = $2 WHERE id = $1`,
      [planId, newFarmId]
    )

    await client.query('COMMIT')
    return { newFarmId, planId, alreadyApplied: false, archived: true, confirmVerified: true, restored, missingMedia }
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

/** 按实体类型插业务行。⚠️ 每个分支的列都**硬编码**，不从备份里拿列名 */
/**
 * 按实体类型插一行业务数据（列名全部硬编码，不从备份里取列名）。
 * @param client 恢复事务内的连接
 * @param farmId 新园子 id（备份里的 id 全部丢弃）
 * @param key 备份里的键名（`operations` / `ledgerEntries` / `harvests` / `tasks`）
 * @param entityType 实体类型，用于报错信息
 * @param newId 重映射后的新 id
 * @param newScope 重映射后的 `scope_id`
 * @param row 备份里的原始行
 * @throws Error 任务状态与 `completed_at` 不一致、或遇到不认识的实体类型
 */
async function insertEntity(
  client: PoolClient, farmId: string, key: string, entityType: string, newId: string, newScope: string, row: Row
): Promise<void> {
  const deleted = row.deleted === true
  const version = num(row.version) ?? 1
  switch (key) {
    case 'operations':
      await client.query(
        `INSERT INTO operations (id,farm_id,scope_id,kind,custom_label,occurred_on,occurred_time,note,
                                  worked_area_mu,irrigation_volume_m3,duration_minutes,version,deleted_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::numeric,$10::numeric,$11,$12, CASE WHEN $13 THEN now() ELSE NULL END)`,
        [newId, farmId, newScope, String(row.kind), str(row.custom_label), String(row.occurred_on),
         str(row.occurred_time), str(row.note), str(row.worked_area_mu),
         str(row.irrigation_volume_m3), num(row.duration_minutes), version, deleted]
      )
      return
    case 'ledgerEntries':
      await client.query(
        `INSERT INTO ledger_entries (id,farm_id,scope_id,direction,category,amount,occurred_on,occurred_time,
                                     counterparty,related_operation_id,related_harvest_id,note,version,deleted_at)
         VALUES ($1,$2,$3,$4,$5,$6::numeric,$7,$8,$9,NULL,NULL,$10,$11, CASE WHEN $12 THEN now() ELSE NULL END)`,
        [newId, farmId, newScope, String(row.direction), String(row.category), String(row.amount),
         String(row.occurred_on), str(row.occurred_time), str(row.counterparty), str(row.note), version, deleted]
      )
      return
    case 'harvests':
      await client.query(
        `INSERT INTO harvests (id,farm_id,scope_id,occurred_on,occurred_time,weight_kg,grade,note,version,deleted_at)
         VALUES ($1,$2,$3,$4,$5,$6::numeric,$7,$8,$9, CASE WHEN $10 THEN now() ELSE NULL END)`,
        [newId, farmId, newScope, String(row.occurred_on), str(row.occurred_time),
         String(row.weight_kg), str(row.grade), str(row.note), version, deleted]
      )
      return
    case 'tasks': {
      // ⚠️ `completed_at` 与 `status` 必须一致（数据库 CHECK）。
      //    备份里不一致的话直接抛，不"帮忙修正" —— 那会掩盖源数据的 bug
      const status = String(row.status)
      const completedAt = str(row.completed_at)
      if ((status === 'done') !== (completedAt !== null)) {
        throw new Error(`task ${String(row.id)} 的 status=${status} 与 completed_at=${completedAt} 不一致 —— 源数据有问题`)
      }
      await client.query(
        `INSERT INTO tasks (id,farm_id,scope_id,title,due_on,status,completed_at,note,version,deleted_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $10 THEN now() ELSE NULL END)`,
        [newId, farmId, newScope, String(row.title), String(row.due_on), status, completedAt,
         str(row.note), version, deleted]
      )
      return
    }
    default:
      throw new Error(`不认识的实体类型 ${entityType}（表 ${key}）—— apply 里没有对应分支`)
  }
}
