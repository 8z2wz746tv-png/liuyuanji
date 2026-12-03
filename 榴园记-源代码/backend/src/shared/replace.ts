/**
 * 乐观锁式全量替换。**所有实体共用**。
 *
 * ⚠️ 跟 `softDelete` 同一个理由抽出来：三个实体各写一遍
 *    "WHERE version = $expected + 区分没找到和版本冲突"，
 *    迟早有一个漏掉 `deleted_at IS NULL` 或者报错信息写错。
 *
 * ⚠️ **绝不能"最后写入覆盖"**（规格 07 §不可变规则 2）。
 *    农户在两台手机上改同一条记录，静默覆盖会让他以为改成功了，
 *    而另一台的内容没了。
 */
import type { PoolClient } from 'pg'

import { ApiError } from '../plugins/errors.ts'
import { runMutation, type MutationResult } from './mutation.ts'

export interface ReplaceCtx {
  farmId: string
  userId: string
  operationId: string
}

export interface ReplaceSpec {
  /** 表名。**白名单在调用方**，不接受外部输入 */
  table: string
  entityType: string
  id: string
  expectedVersion: number
  /** 要 SET 的列 → 值。**列名由调用方硬编码**，不是从请求里拿 */
  sets: Record<string, unknown>
  /** 请求指纹用的 payload */
  payload: unknown
  changedFields: string[]
}

/**
 * 执行替换。
 *
 * ⚠️ `RETURNING` 里带上 `version`，影响行数 0 时再去查当前版本 ——
 *    这样才能把 `NOT_FOUND` 和 `VERSION_CONFLICT` **分开报**。
 *    混成一个的话，客户端不知道该刷新列表还是该看冲突详情。
 *
 * ⚠️ `sets` 的值用**参数化**逐列拼，列名是代码里写死的字面量。
 *    整段 SQL 字符串拼接就是注入面。
 */
/**
 * 乐观锁全量替换一个实体（改完影响行数 0 就报冲突或找不到）。
 * @param client 事务内连接（路由里从 pool 借的那一个）
 * @param ctx.farmId 归属园子，来源 `farmOf(userId)`；WHERE 里带它做隔离
 * @param ctx.operationId 客户端 `Idempotency-Key`，写进回执做幂等
 * @param spec.sets 要 SET 的列 → 值；**列名由调用方硬编码**，值走参数
 * @param spec.expectedVersion 客户端读到的版本号；与库里的不一致就 VERSION_CONFLICT
 * @param toRow 行 → 业务对象，各 service 自己传
 * @param returningCols `RETURNING` 的列清单（字符串拼进 SQL，只能来自代码）
 * @returns 变更结果（新 version / 新 changeSequence / 业务对象）
 * @throws ApiError VALIDATION_FAILED（没字段可改）/ NOT_FOUND / VERSION_CONFLICT
 * @sideEffect 写业务表与 change_log、mutation_receipts
 */
export async function replaceEntity<T>(
  client: PoolClient,
  ctx: ReplaceCtx,
  spec: ReplaceSpec,
  toRow: (r: Record<string, unknown>) => T,
  returningCols: string
): Promise<MutationResult<T>> {
  const cols = Object.keys(spec.sets)
  if (cols.length === 0) throw new ApiError('VALIDATION_FAILED', { message: '没有要改的字段' })

  return runMutation(client, ctx, {
    entityType: spec.entityType,
    entityId: spec.id,
    payload: spec.payload,
    version: spec.expectedVersion + 1,
    op: 'update',
    changedFields: spec.changedFields,
    apply: async (c) => {
      // 列名来自代码（spec.sets 的键），值全部走参数
      const setSql = cols.map((col, i) => `${col} = $${i + 3}`).join(', ')
      const args: unknown[] = [ctx.farmId, spec.id, ...cols.map((k) => spec.sets[k])]
      const vIdx = args.length + 1
      args.push(spec.expectedVersion)

      const r = await c.query<Record<string, unknown>>(
        `UPDATE ${spec.table} SET ${setSql}, version = version + 1, updated_at = now()
          WHERE farm_id = $1 AND id = $2 AND version = $${vIdx} AND deleted_at IS NULL
          RETURNING ${returningCols}`,
        args
      )
      if (r.rows.length === 0) throw await conflictOrMissing(c, spec.table, ctx.farmId, spec.id, spec.expectedVersion)
      return toRow(r.rows[0]!)
    },
  })
}

async function conflictOrMissing(
  c: PoolClient,
  table: string,
  farmId: string,
  id: string,
  expectedVersion: number
): Promise<ApiError> {
  // ⚠️ 查**含已删除**的行 —— 记录被删了要报 NOT_FOUND 而不是冲突
  const cur = await c.query<{ version: number; deleted: boolean }>(
    `SELECT version, (deleted_at IS NOT NULL) AS deleted FROM ${table} WHERE farm_id = $1 AND id = $2`,
    [farmId, id]
  )
  const row = cur.rows[0]
  if (!row) return new ApiError('NOT_FOUND', { message: '找不到这条记录' })
  if (row.deleted) {
    return new ApiError('NOT_FOUND', {
      message: '这条记录已被删除',
      hint: '到回收站里恢复之后再改',
    })
  }
  return new ApiError('VERSION_CONFLICT', {
    message: '这条记录已在其他设备修改',
    hint: '查看最新内容，选择保留哪一份后重新保存',
    details: { entityId: id, currentVersion: Number(row.version), expectedVersion },
  })
}
