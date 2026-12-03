/**
 * `restore:check` —— **只读**验证一份备份文件（规格 04 §7），
 * 产出有期限的 plan、计数和差异。
 *
 * ⚠️ "只读"是硬要求：不碰任何业务数据，连 `farms` 都不碰，只写 `restore_plans` 一行 ——
 *    这样运维可以拿可疑文件先 check，没有任何风险。
 * ⚠️ 发现问题**不等于 check 失败**：缺照片、日期越界这类是"差异"，要列出来给人看，
 *    直接拒绝的话用户连缺了什么都不知道。真正失败的是文件本身不可解析或结构不对。
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import type { Pool } from 'pg'

/** plan 的有效期（规格：「有期限的 plan」）。1 小时够运维看完差异再决定 */
export const PLAN_TTL_SECONDS = 3600

export interface Diff {
  /** 机器可读的分类，脚本能按它分支 */
  kind:
    | 'SCHEMA_VERSION_UNKNOWN'
    | 'MISSING_MEDIA'
    | 'DATE_OUT_OF_RANGE'
    | 'MONEY_FORMAT'
    | 'DANGLING_REFERENCE'
    | 'DUPLICATE_ID'
    | 'COUNT_MISMATCH'
    | 'UNKNOWN_ENTITY'
  /** 人看的话 */
  message: string
  /** 涉及的实体（可能为空） */
  ref?: string
}

export interface CheckResult {
  planId: string
  planSha256: string
  fileSha256: string
  fileBytes: number
  sourceFarmId: string
  schemaVersion: number
  counts: Record<string, number>
  diffs: Diff[]
  expiresAt: string
}

export interface CheckDeps {
  pool: Pool
  now?: () => number
}

/** 备份文件里的一个实体。**宽进严出**：这里只做结构校验，不猜业务含义 */
type Row = Record<string, unknown>

interface BackupShape {
  schemaVersion?: unknown
  farmId?: unknown
  changeSeq?: unknown
  syncEpoch?: unknown
  counts?: unknown
  entities?: unknown
  media?: unknown
  missingMedia?: unknown
}

/** 规格 02：`schemaVersion=1` 是我们认识的唯一版本 */
const KNOWN_SCHEMA_VERSIONS = new Set([1])

/** 日期合理区间。跟数据库 CHECK 一致（1900-01-01） */
const MIN_DATE = '1900-01-01'

/** 金额格式。跟 contracts 的 MONEY_RE 一致 */
const MONEY_RE = /^(0|[1-9]\d{0,8})\.\d{2}$/
const QTY_RE = /^(0|[1-9]\d{0,8})\.\d{3}$/

/**
 * 只读校验一份备份文件，生成有期限的恢复计划。
 * @param deps.pool 连接池（**只写 `restore_plans` 一行**，不碰任何业务表）
 * @param filePath 备份文件路径，来源 CLI `restore:check <file>` 的参数
 * @param requestedBy 运维身份，写进 `restore_plans.requested_by`，出事能追到人
 * @returns plan id / planSha256（`--confirm` 要原样传回来）/ 计数 / 差异清单 / 过期时刻
 * @throws Error 文件不是合法 JSON、或缺 `farmId`（这不是差异，是文件根本不对）
 * @sideEffect 插入一行 `restore_plans`
 */
export async function checkBackup(deps: CheckDeps, filePath: string, requestedBy: string): Promise<CheckResult> {
  const now = deps.now ? deps.now() : Date.now()
  const bytes = await readFile(filePath)
  const fileSha256 = createHash('sha256').update(bytes).digest('hex')

  // ⚠️ 解析失败就直接抛 —— 这不是"差异"，是文件根本不对
  let raw: BackupShape
  try {
    raw = JSON.parse(bytes.toString('utf8')) as BackupShape
  } catch (e) {
    throw new Error(`备份文件不是合法 JSON：${e instanceof Error ? e.message : String(e)}`)
  }

  const diffs: Diff[] = []
  const schemaVersion = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : -1
  if (!KNOWN_SCHEMA_VERSIONS.has(schemaVersion)) {
    // ⚠️ 认不出的版本**只报差异、不硬拒** —— 让人看到"这是版本 3 的文件"，
    //    比"check 失败"有用得多
    diffs.push({
      kind: 'SCHEMA_VERSION_UNKNOWN',
      message: `Schema 版本是 ${schemaVersion}，这个工具只认识 ${[...KNOWN_SCHEMA_VERSIONS].join('/')}。别硬恢复。`,
    })
  }

  const sourceFarmId = typeof raw.farmId === 'string' ? raw.farmId : ''
  if (sourceFarmId === '') {
    throw new Error('备份文件里没有 farmId —— 这不是一份导出文件')
  }
  const entities = (typeof raw.entities === 'object' && raw.entities !== null ? raw.entities : {}) as Record<string, Row[]>
  const declared = (typeof raw.counts === 'object' && raw.counts !== null ? raw.counts : {}) as Record<string, number>

  const counts: Record<string, number> = {}
  const seenIds = new Map<string, string>() // id → 表名，用来查跨表重复

  for (const [table, rows] of Object.entries(entities)) {
    if (!Array.isArray(rows)) {
      diffs.push({ kind: 'UNKNOWN_ENTITY', message: `「${table}」不是数组，跳过`, ref: table })
      continue
    }
    counts[table] = rows.length
    // ⚠️ 声明的计数跟实际不符 —— 说明文件被改过或生成时有 bug
    if (declared[table] !== undefined && declared[table] !== rows.length) {
      diffs.push({
        kind: 'COUNT_MISMATCH',
        message: `「${table}」声明 ${declared[table]} 条，实际 ${rows.length} 条`,
        ref: table,
      })
    }

    for (const row of rows) {
      const id = typeof row.id === 'string' ? row.id : null
      if (id !== null) {
        const prev = seenIds.get(id)
        if (prev !== undefined) {
          diffs.push({ kind: 'DUPLICATE_ID', message: `id ${id} 在「${prev}」和「${table}」里都出现了`, ref: id })
        } else seenIds.set(id, table)
      }
      // 日期越界
      for (const key of ['occurred_on', 'due_on', 'planted_on']) {
        const v = row[key]
        if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && v < MIN_DATE) {
          // ⚠️ `exactOptionalPropertyTypes` 下**不能显式传 undefined**，
          //    要用条件展开。这不是洁癖 —— 那个选项就是为了区分
          //    "没有这个键"和"这个键的值是 undefined"
          diffs.push({
            kind: 'DATE_OUT_OF_RANGE',
            message: `${table} ${id ?? '?'} 的 ${key}=${v} 早于 ${MIN_DATE}`,
            ...(id !== null ? { ref: id } : {}),
          })
        }
      }
      // 金额/数量格式
      const amount = row['amount']
      if (typeof amount === 'string' && !MONEY_RE.test(amount)) {
        diffs.push({
          kind: 'MONEY_FORMAT',
          message: `${table} ${id ?? '?'} 的金额「${amount}」不是两位小数十进制`,
          ...(id !== null ? { ref: id } : {}),
        })
      }
      const weight = row['weight_kg']
      if (typeof weight === 'string' && !QTY_RE.test(weight)) {
        diffs.push({
          kind: 'MONEY_FORMAT',
          message: `${table} ${id ?? '?'} 的重量「${weight}」不是三位小数十进制`,
          ...(id !== null ? { ref: id } : {}),
        })
      }
    }
  }

  // ⚠️ **外键完整性**：每张表的 scope_id / parent_id 都要能在 scopes 里找到。
  //    悬空引用恢复出来就是一棵挂不上树的记录。
  const scopeIds = new Set((entities.scopes ?? []).map((r) => (typeof r.id === 'string' ? r.id : '')).filter((x) => x !== ''))
  for (const [table, rows] of Object.entries(entities)) {
    if (table === 'scopes') continue
    for (const row of rows) {
      const sid = row['scope_id']
      if (typeof sid === 'string' && !scopeIds.has(sid)) {
        diffs.push({
          kind: 'DANGLING_REFERENCE',
          message: `${table} ${String(row['id'] ?? '?')} 的 scope_id=${sid} 在 scopes 里找不到`,
          ref: String(row['id'] ?? ''),
        })
      }
      const pid = row['parent_id']
      if (typeof pid === 'string' && !scopeIds.has(pid)) {
        diffs.push({
          kind: 'DANGLING_REFERENCE',
          message: `scopes ${String(row['id'] ?? '?')} 的 parent_id=${pid} 找不到`,
          ref: String(row['id'] ?? ''),
        })
      }
    }
  }

  // ⚠️ **缺照片**（导出文件自己记的 missingMedia）要带进 plan ——
  //    规格：「缺照片时列 missingMedia 并保留文字账本，**绝不编一张占位照片假装恢复**」
  const missing = Array.isArray(raw.missingMedia) ? raw.missingMedia : []
  if (missing.length > 0) {
    diffs.push({
      kind: 'MISSING_MEDIA',
      message: `${missing.length} 张照片的文件不在存储里。恢复后这些记录的文字账本还在，只是看不到图。`,
    })
  }

  // ⚠️ **plan 的 sha256 是给 `--confirm` 用的**。
  //    它覆盖 文件 sha256 + 全部 diffs + 计数 —— 运维确认的是"这份差异"，
  //    不是"这个文件"。文件没变但差异变了（不可能，但保险）也能挡住
  const canonical = JSON.stringify({
    fileSha256,
    schemaVersion,
    sourceFarmId,
    counts,
    diffs: diffs.map((d) => `${d.kind}:${d.message}`).sort(),
  })
  const planSha256 = createHash('sha256').update(canonical).digest('hex')

  const planId = randomUUID()
  const expiresAt = new Date(now + PLAN_TTL_SECONDS * 1000)
  await deps.pool.query(
    `INSERT INTO restore_plans (id, file_sha256, file_bytes, plan_sha256, source_farm_id, source_schema_version,
                                requested_by, counts, diffs, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [planId, fileSha256, bytes.byteLength, planSha256, sourceFarmId, schemaVersion,
     requestedBy, JSON.stringify(counts), JSON.stringify(diffs), expiresAt]
  )

  return {
    planId, planSha256, fileSha256, fileBytes: bytes.byteLength,
    sourceFarmId, schemaVersion, counts, diffs,
    expiresAt: expiresAt.toISOString(),
  }
}
