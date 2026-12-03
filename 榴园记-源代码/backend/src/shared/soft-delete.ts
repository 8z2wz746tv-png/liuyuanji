/**
 * 软删除 / 恢复 / 回收站。所有实体共用一套。
 *
 * ⚠️ 抽出来的原因：各实体写一套的话，"删除前查依赖""恢复时重做约束"
 *    这类规则很容易只在一个实体上做对。
 *    软删除、回收站、隐私清除是**三条不同路径**，不许混。
 * 两条不能省的检查：
 *  ① 删除前查依存（片区下面还有活着的树 → `HAS_DEPENDENTS`）
 *  ② 恢复时重做约束（父级已删/已归档 → 不许恢复）
 */
import type { PoolClient } from 'pg'

import { ApiError } from '../plugins/errors.ts'
import { runMutation, type MutationResult } from './mutation.ts'

/** 支持软删除的表。**白名单**，不接受任意表名（防 SQL 注入） */
export const SOFT_DELETE_TABLES = {
  operation: 'operations',
  ledger_entry: 'ledger_entries',
  harvest: 'harvests',
  task: 'tasks',
  scope: 'scopes',
} as const

export type SoftDeleteEntity = keyof typeof SOFT_DELETE_TABLES

export interface SoftDeleteCtx {
  farmId: string
  userId: string
  operationId: string
}

export interface DeleteDeps {
  client: PoolClient
  /** 删除前的依存检查。返回 null = 可以删；返回字符串 = 拒绝原因 */
  checkDependents?: (c: PoolClient, farmId: string, id: string) => Promise<string | null>
  /** 恢复前的父级检查。返回 null = 可以恢复 */
  checkRestorable?: (c: PoolClient, farmId: string, id: string) => Promise<string | null>
}

/**
 * 软删除。**幂等**：删两次，第二次是 `duplicate`。
 *
 * ⚠️ 乐观锁：`WHERE version = $expected`，版本不符报 `VERSION_CONFLICT`
 *    并带 `currentVersion`（AC12 的同一条规则，回收站操作也一样）。
 */
/**
 * 软删除一条记录（`deleted_at = now()`，行还在）。
 * @param ctx 归属园子 / 操作人 / 幂等键，全部来自路由的 `ctxOf(req)`
 * @param entity 实体类型，**白名单键**（见 `SOFT_DELETE_TABLES`）
 * @param id 记录 id，来源 URL 的 `:id`
 * @param expectedVersion 客户端读到的版本，来源请求体的 `expectedVersion`
 * @param deps.client 事务内连接；`checkDependents` 返回非 null 就抛 HAS_DEPENDENTS
 * @returns `{ id, version }`；路由原样回给客户端
 * @throws ApiError HAS_DEPENDENTS / NOT_FOUND / VERSION_CONFLICT
 * @sideEffect 写业务表与 change_log、mutation_receipts
 */
export async function softDelete(
  ctx: SoftDeleteCtx,
  entity: SoftDeleteEntity,
  id: string,
  expectedVersion: number,
  deps: DeleteDeps
): Promise<MutationResult<{ id: string; version: number }>> {
  const table = SOFT_DELETE_TABLES[entity]

  // ⚠️ 依存检查要在事务里做（跟删除同一个事务），不然两个并发删+建会漏
  if (deps.checkDependents) {
    const why = await deps.checkDependents(deps.client, ctx.farmId, id)
    if (why !== null) {
      throw new ApiError('HAS_DEPENDENTS', {
        message: '这条下面还挂着别的记录',
        hint: why,
      })
    }
  }

  return runMutation(deps.client, ctx, {
    entityType: entity,
    entityId: id,
    payload: { id, expectedVersion, op: 'delete' },
    version: expectedVersion + 1,
    op: 'delete',
    changedFields: ['deletedAt'],
    apply: async (c) => {
      const r = await c.query<{ version: number }>(
        `UPDATE ${table} SET deleted_at = now(), version = version + 1, updated_at = now()
          WHERE farm_id=$1 AND id=$2 AND version=$3 AND deleted_at IS NULL
          RETURNING version`,
        [ctx.farmId, id, expectedVersion]
      )
      if (r.rows.length === 0) throw await conflictOrMissing(c, table, ctx.farmId, id, expectedVersion)
      return { id, version: Number(r.rows[0]!.version) }
    },
  })
}

/** 从回收站恢复。**恢复时重做约束** */
/**
 * 从回收站恢复（`deleted_at = NULL`）。**恢复时要重做约束** —— 父级已删/已归档就不许恢复。
 * @param ctx 同上（园子/操作人/幂等键）
 * @param entity 白名单里的实体类型
 * @param id 记录 id
 * @param expectedVersion 回收站列表里看到的版本号
 * @param deps.checkRestorable 返回非 null 即 `DEPENDENCY_MISSING`（带那句原因作 hint）
 * @returns `{ id, version }`（新版本号 = 旧版本 + 1）
 * @throws ApiError DEPENDENCY_MISSING / NOT_FOUND / VERSION_CONFLICT
 */
export async function restoreSoftDeleted(
  ctx: SoftDeleteCtx,
  entity: SoftDeleteEntity,
  id: string,
  expectedVersion: number,
  deps: DeleteDeps
): Promise<MutationResult<{ id: string; version: number }>> {
  const table = SOFT_DELETE_TABLES[entity]

  if (deps.checkRestorable) {
    const why = await deps.checkRestorable(deps.client, ctx.farmId, id)
    if (why !== null) throw new ApiError('DEPENDENCY_MISSING', { message: '恢复不了', hint: why })
  }

  return runMutation(deps.client, ctx, {
    entityType: entity,
    entityId: id,
    payload: { id, expectedVersion, op: 'restore' },
    version: expectedVersion + 1,
    op: 'restore',
    changedFields: ['deletedAt'],
    apply: async (c) => {
      const r = await c.query<{ version: number }>(
        `UPDATE ${table} SET deleted_at = NULL, version = version + 1, updated_at = now()
          WHERE farm_id=$1 AND id=$2 AND version=$3 AND deleted_at IS NOT NULL
          RETURNING version`,
        [ctx.farmId, id, expectedVersion]
      )
      if (r.rows.length === 0) throw await conflictOrMissing(c, table, ctx.farmId, id, expectedVersion)
      return { id, version: Number(r.rows[0]!.version) }
    },
  })
}

/**
 * ⚠️ 区分"没了"和"别人改了"—— 混成一个的话，
 *    客户端没法知道该刷新列表还是该看冲突详情。
 */
async function conflictOrMissing(
  c: PoolClient,
  table: string,
  farmId: string,
  id: string,
  expectedVersion: number
): Promise<ApiError> {
  // ⚠️ 查**含已删除**的行 —— 恢复场景下记录本来就是 deleted 状态
  const cur = await c.query<{ version: number }>(`SELECT version FROM ${table} WHERE farm_id=$1 AND id=$2`, [farmId, id])
  if (cur.rows.length === 0) return new ApiError('NOT_FOUND', { message: '找不到这条记录' })
  return new ApiError('VERSION_CONFLICT', {
    message: '这条记录已在其他设备修改',
    hint: '刷新看看最新状态',
    details: { entityId: id, currentVersion: Number(cur.rows[0]!.version), expectedVersion },
  })
}

/** 回收站的一条 */
export interface TrashItem {
  entity: SoftDeleteEntity
  id: string
  /** 展示用的摘要（**不含用户正文**，规格 02 要求隐私清除后不留正文） */
  label: string
  deletedAt: string
  version: number
  /** ⚠️ 距离被清理还有几天。规格：回收站保留 30 天 */
  daysLeft: number
}

/** 回收站保留期（天）。规格 02 §2.1 第 8 条 */
export const TRASH_RETENTION_DAYS = 30

/**
 * 统一回收站。
 *
 * ⚠️ **只列摘要，不列正文** —— 回收站是"我误删了什么、要不要恢复"，
 *    不是"再读一遍内容"。这也让隐私清除后回收站里不留用户正文。
 */
/**
 * 列这个园子的回收站（五张表各查一次，合并后按删除时间倒序）。
 * @param client 从池借的连接（只读查询，不开事务）
 * @param farmId 来源路由的 `farmOf(userId)`
 * @returns 摘要 + 剩余天数（`TRASH_RETENTION_DAYS` - 已过天数，最小 0）
 * @sideEffect 无写：五条 SELECT，只读
 */
export async function listTrash(client: PoolClient, farmId: string): Promise<TrashItem[]> {
  const out: TrashItem[] = []
  const queries: [SoftDeleteEntity, string][] = [
    ['operation', `SELECT id, kind AS label, deleted_at, version FROM operations WHERE farm_id=$1 AND deleted_at IS NOT NULL`],
    ['ledger_entry', `SELECT id, (direction || ' ' || category || ' ' || amount::text) AS label, deleted_at, version FROM ledger_entries WHERE farm_id=$1 AND deleted_at IS NOT NULL`],
    ['harvest', `SELECT id, (weight_kg::text || ' kg') AS label, deleted_at, version FROM harvests WHERE farm_id=$1 AND deleted_at IS NOT NULL`],
    ['task', `SELECT id, title AS label, deleted_at, version FROM tasks WHERE farm_id=$1 AND deleted_at IS NOT NULL`],
    ['scope', `SELECT id, (kind || ' ' || label) AS label, deleted_at, version FROM scopes WHERE farm_id=$1 AND deleted_at IS NOT NULL`],
  ]
  for (const [entity, sql] of queries) {
    const r = await client.query<{ id: string; label: string; deleted_at: Date; version: number }>(sql, [farmId])
    for (const row of r.rows) {
      const deletedAt = row.deleted_at.getTime()
      const daysLeft = Math.max(0, TRASH_RETENTION_DAYS - Math.floor((Date.now() - deletedAt) / 86400_000))
      out.push({ entity, id: row.id, label: String(row.label), deletedAt: row.deleted_at.toISOString(), version: Number(row.version), daysLeft })
    }
  }
  return out.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : -1))
}
