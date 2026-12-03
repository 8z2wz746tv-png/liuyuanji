/**
 * 唯一的写入口。所有业务写都走这里：
 *
 * ① 实体 + 变更日志 + 回执**同事务** —— 分开写时崩溃在中间会留下
 *    "实体在、日志没在"，增量同步永远看不到这条记录，换设备就丢，且没有报错。
 * ② 提交水位**不能用 `nextval`**：sequence 在提交前就分配了，"序号小的先提交"不成立，
 *    增量同步按 seq 拉会跳过晚提交的小序号。用 `next_change_seq(farm_id)` ——
 *    它本质是行锁，同一 farm 的取号顺序 == 提交顺序。
 * ③ 幂等靠 `mutation_receipts` 且要**比请求指纹**：同一个 operationId 换了 payload
 *    就是 `IDEMPOTENCY_CONFLICT`，不能当成重复提交把旧结果还回去。
 */
import { createHash } from 'node:crypto'

import type { PoolClient } from 'pg'

import { ApiError } from '../plugins/errors.ts'

export type MutationError =
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'NOT_FOUND'
  | 'HAS_DEPENDENTS'
  | 'DEPENDENCY_MISSING'
  | 'VALIDATION_FAILED'
  | 'RECORD_PURGED'
  | 'CROSS_FARM'

export interface MutationContext {
  farmId: string
  userId: string
  /** 客户端生成的 UUIDv7。**重试时不变**（规格 02 §1） */
  operationId: string
  deviceId?: string | null
}

export interface MutationOk<T> {
  ok: true
  /** 是否是重复提交（同 operationId 同 payload） */
  duplicate: boolean
  entityId: string
  version: number
  changeSequence: number
  data: T
}
/**
 * ⚠️ 只有成功一种返回，错误一律**抛** `ApiError`。
 *    混两套机制（幂等冲突用返回值、版本冲突用异常）会让调用方按返回值
 *    写的分支走不到，HTTP 层也得处理两种。统一之后只需要一个错误处理器。
 */
export type MutationResult<T> = MutationOk<T>

/** 请求指纹：决定"同 operationId 的两次请求算不算同一个操作" */
/**
 * 算请求指纹，决定"同 operationId 的两次请求算不算同一个操作"。
 * @param payload 请求体里参与业务的那部分（各 service 传入的 spec.payload）
 * @returns sha256 十六进制；存进 `mutation_receipts.request_hash`，第二次提交时比对
 */
export function requestHash(payload: unknown): string {
  // ⚠️ 递归排序键再哈希 —— 键顺序不同但内容相同的 JSON 必须得到同一个指纹，
  //    否则客户端换个字段顺序就会被判成 IDEMPOTENCY_CONFLICT
  return createHash('sha256').update(canonicalize(payload), 'utf8').digest('hex')
}

function canonicalize(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  if (Array.isArray(v)) return `[${v.map(canonicalize).join(',')}]`
  const entries = Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${canonicalize(val)}`).join(',')}}`
}

export interface WriteSpec<T> {
  entityType: string
  entityId: string
  payload: unknown
  /** 新版本号。创建 = 1，更新 = 旧版本 + 1 */
  version: number
  op: 'create' | 'update' | 'delete' | 'restore'
  changedFields: string[]
  /** 实际写业务表。**在同一个事务里**，抛错则整体回滚 */
  apply: (client: PoolClient, seq: bigint) => Promise<T>
}

/**
 * 执行一次变更。
 *
 * ⚠️ 整个函数就是**一个事务**。任何一步失败全部回滚。
 */
/**
 * 执行一次业务写：查回执 → 取变更序号 → 写业务表 → 写 change_log → 写回执 → 提交。
 * @param client 事务内连接（调用方已 BEGIN 或由上一层传入，本函数自己再 BEGIN 一次）
 * @param ctx.farmId 归属园子，来源路由里的 `farmOf(userId)`；所有写都带它做隔离
 * @param ctx.userId 操作人，来源 `authOf(req).userId`；写进回执用于追溯
 * @param ctx.operationId 客户端 `Idempotency-Key`；同号同 payload = 重复提交，同号不同 payload = IDEMPOTENCY_CONFLICT
 * @param spec.apply 真正写业务表的回调，拿到同一个 client 与刚取的 `seq`
 * @returns `{ duplicate, entityId, version, changeSequence, data }`；路由原样回给客户端做增量同步
 * @throws ApiError IDEMPOTENCY_CONFLICT / 以及 `spec.apply` 抛的任何业务错
 * @sideEffect 写业务表、`change_log`、`mutation_receipts`；失败整体回滚
 */
export async function runMutation<T>(
  client: PoolClient,
  ctx: MutationContext,
  spec: WriteSpec<T>
): Promise<MutationResult<T>> {
  const hash = requestHash(spec.payload)
  await client.query('BEGIN')
  try {
    // ① 先看有没有这个 operationId 的回执
    const prev = await client.query<{
      request_hash: string
      entity_id: string | null
      entity_version: number | null
      change_sequence: string | null
      result: unknown
    }>(
      `SELECT request_hash, entity_id, entity_version, change_sequence, result
         FROM mutation_receipts WHERE farm_id = $1 AND operation_id = $2`,
      [ctx.farmId, ctx.operationId]
    )
    const p = prev.rows[0]
    if (p) {
      if (p.request_hash !== hash) {
        // ⚠️ **同 operationId 换了 payload** —— 不能当成重复提交（AC11）
        await client.query('ROLLBACK')
        throw new ApiError('IDEMPOTENCY_CONFLICT', {
          message: '这次提交用的操作号跟之前的内容不一样',
          hint: '重开一次表单再提交',
        })
      }
      // 真的重复提交：把上次的结果原样还回去
      await client.query('COMMIT')
      return {
        ok: true,
        duplicate: true,
        entityId: p.entity_id ?? spec.entityId,
        version: p.entity_version ?? spec.version,
        changeSequence: Number(p.change_sequence ?? 0),
        data: (p.result ?? null) as T,
      }
    }

    // ② 取提交水位（行锁，保证同 farm 串行）
    const seqRow = await client.query<{ s: string }>('SELECT next_change_seq($1) AS s', [ctx.farmId])
    const seq = BigInt(seqRow.rows[0]!.s)

    // ③ 写业务表（调用方提供，同事务）
    const data = await spec.apply(client, seq)

    // ④ 变更日志
    await client.query(
      `INSERT INTO change_log (farm_id, seq, entity_type, entity_id, version, op, changed_fields, sync_epoch)
       SELECT $1,$2,$3,$4,$5,$6,$7, sync_epoch FROM farms WHERE id = $1`,
      [ctx.farmId, seq.toString(), spec.entityType, spec.entityId, spec.version, spec.op, spec.changedFields]
    )

    // ⑤ 回执
    await client.query(
      `INSERT INTO mutation_receipts
         (farm_id, operation_id, user_id, device_id, request_hash, entity_type, entity_id, entity_version, change_sequence, result)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        ctx.farmId,
        ctx.operationId,
        ctx.userId,
        ctx.deviceId ?? null,
        hash,
        spec.entityType,
        spec.entityId,
        spec.version,
        seq.toString(),
        JSON.stringify(data),
      ]
    )

    await client.query('COMMIT')
    return { ok: true, duplicate: false, entityId: spec.entityId, version: spec.version, changeSequence: Number(seq), data }
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  }
}
