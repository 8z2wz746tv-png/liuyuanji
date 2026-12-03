/**
 * 导出任务的服务层 + 路由用的查询。
 *
 * ⚠️ AC44 的四条：一致快照 / 不重复任务副作用 / 过期 410 / 越权 404 /
 *    **ready 前无下载假成功**。
 */
import { randomUUID } from 'node:crypto'

import type { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import type { Queue } from '../../queue/index.ts'
import { QUEUES } from '../../queue/index.ts'
import type { Storage } from '../media/storage.ts'
import { ARTIFACT_TTL_SECONDS, buildExport, serializeExport } from './export.ts'
import { buildSnapshot, serializeSnapshot } from './bootstrap.ts'
import type { TokenService } from '../auth/token.ts'

/** `jobs` 一行的对外形状（前端轮询看 `state`） */
export interface JobRow {
  id: string
  type: string
  state: 'queued' | 'running' | 'ready' | 'failed' | 'expired'
  artifactSha256: string | null
  byteSize: number | null
  errorCode: string | null
  createdAt: string
  expiresAt: string | null
}

const COLS = `id, type, state, artifact_sha256, byte_size::text AS byte_size, error_code,
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
  CASE WHEN expires_at IS NULL THEN NULL
       ELSE to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS expires_at`

function toRow(r: Record<string, unknown>): JobRow {
  return {
    id: String(r.id), type: String(r.type), state: r.state as JobRow['state'],
    artifactSha256: (r.artifact_sha256 as string | null) ?? null,
    byteSize: r.byte_size === null ? null : Number(r.byte_size),
    errorCode: (r.error_code as string | null) ?? null,
    createdAt: String(r.created_at),
    expiresAt: (r.expires_at as string | null) ?? null,
  }
}

/** 导出 artifact 的对象键前缀。**唯一出处** */
export function exportArtifactKey(farmId: string, jobId: string): string {
  return `export-artifacts/${farmId}/${jobId}.json`
}

/** bootstrap 快照的对象键。⚠️ 跟导出**分开前缀** —— 两者的 TTL 和用途都不同 */
export function bootstrapArtifactKey(farmId: string, jobId: string): string {
  return `bootstrap-snapshots/${farmId}/${jobId}.json`
}

/** `JobService` 的依赖：池 + 存储 + 队列 + 可选的 `TokenService`（只有 bootstrap 用） */
export interface JobServiceDeps {
  pool: Pool
  storage: Storage
  queue: Queue
  /** ⚠️ 只有 bootstrap 用得上（要签快照游标）。不给的话 bootstrap 路由不注册 */
  tokens?: TokenService | null
  now?: () => number
}

/**
 * 任务的门面：**API 进程只入队，文件由 worker 生成**（见 `runExportJob`/`runBootstrapJob`）。
 * 台账在 `jobs` 表，幂等靠 `UNIQUE(user_id, type, request_key)`。
 *
 * @sideEffect 写 `jobs` 表；把消息发给 `QUEUES.export` / `QUEUES.bootstrap`
 */
export class JobService {
  private readonly deps: JobServiceDeps
  constructor(deps: JobServiceDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  /**
   * 有没有 bootstrap 的能力（要签名密钥）。
   * ⚠️ 路由拿它决定**注册不注册**，而不是注册了再在运行时报 500。
   */
  hasBootstrap(): boolean {
    return this.deps.tokens != null
  }

  /**
   * 创建 bootstrap 任务。⚠️ 形状跟导出一样（`jobs` 表 + 幂等键），
   *    只是 `type='bootstrap'`，且**客户端拿到的是快照不是导出**。
   */
  /**
   * @param ctx.farmId 当前园子 id，来自路由 `farmOf`
   * @param ctx.userId 发起人，进 `jobs.user_id`（后续查询都带它做越权过滤）
   * @param requestKey 请求头 `Idempotency-Key`，同一把键只会有一个 job
   * @param requestHash 路由算的 `sha256(userId:bootstrap:key)`，存 `jobs.request_hash`
   * @returns `{job, created}`；created=false 表示命中幂等、返回的是原来那条
   * @sideEffect 新建时插 `jobs` 并向 `QUEUES.bootstrap` 发消息
   */
  async createBootstrap(
    ctx: { farmId: string; userId: string },
    requestKey: string,
    requestHash: string
  ): Promise<{ job: JobRow; created: boolean }> {
    const id = randomUUID()
    const ins = await this.deps.pool.query<Record<string, unknown>>(
      `INSERT INTO jobs (id, user_id, farm_id, type, request_key, request_hash, input)
       VALUES ($1,$2,$3,'bootstrap',$4,$5,'{}'::jsonb)
       ON CONFLICT (user_id, type, request_key) DO NOTHING
       RETURNING ${COLS}`,
      [id, ctx.userId, ctx.farmId, requestKey, requestHash]
    )
    if (ins.rows.length > 0) {
      await this.deps.queue.send(QUEUES.bootstrap, { jobId: id, farmId: ctx.farmId, userId: ctx.userId })
      return { job: toRow(ins.rows[0]!), created: true }
    }
    const prev = await this.deps.pool.query<Record<string, unknown>>(
      `SELECT ${COLS} FROM jobs WHERE user_id=$1 AND type='bootstrap' AND request_key=$2`,
      [ctx.userId, requestKey]
    )
    return { job: toRow(prev.rows[0]!), created: false }
  }

  /**
   * 创建导出任务。
   *
   * ⚠️ **幂等靠 `UNIQUE(user_id, type, request_key)`**（AC44「不重复任务副作用」）。
   *    同一个 requestKey 重复提交返回**同一个 job**，不新建。
   *    不同 requestKey 但内容相同的**也不去重** —— 用户点了两次导出，
   *    该给他两个文件还是一个？**答案是同一个**（用 requestKey 判断"是不是同一次点击"）。
   */
  /**
   * @param ctx.farmId 当前园子 id，来自路由 `farmOf`（决定导出哪个园的数据）
   * @param ctx.userId 发起人，进 `jobs.user_id`
   * @param requestKey 请求头 `Idempotency-Key`
   * @param requestHash 路由算的 `sha256(userId:export:key)`
   * @returns `{job, created}`；created=false = 同一次点击，返回原来那个 job
   * @sideEffect 新建时插 `jobs` 并向 `QUEUES.export` 发消息
   */
  async createExport(
    ctx: { farmId: string; userId: string },
    requestKey: string,
    requestHash: string
  ): Promise<{ job: JobRow; created: boolean }> {
    const id = randomUUID()
    const ins = await this.deps.pool.query<Record<string, unknown>>(
      `INSERT INTO jobs (id, user_id, farm_id, type, request_key, request_hash, input)
       VALUES ($1,$2,$3,'export',$4,$5,'{}'::jsonb)
       ON CONFLICT (user_id, type, request_key) DO NOTHING
       RETURNING ${COLS}`,
      [id, ctx.userId, ctx.farmId, requestKey, requestHash]
    )
    if (ins.rows.length > 0) {
      await this.deps.queue.send(QUEUES.export, { jobId: id, farmId: ctx.farmId, userId: ctx.userId })
      return { job: toRow(ins.rows[0]!), created: true }
    }
    // 已经有一个了 —— **把原来那个还回去**，不新建
    const prev = await this.deps.pool.query<Record<string, unknown>>(
      `SELECT ${COLS} FROM jobs WHERE user_id=$1 AND type='export' AND request_key=$2`,
      [ctx.userId, requestKey]
    )
    return { job: toRow(prev.rows[0]!), created: false }
  }

  /**
   * 查任务。
   *
   * ⚠️ **必须带 `user_id` 条件** —— AC44 要求"B 拿 A 的 job → 404"。
   *    只按 id 查再做属主判断的话，一个疏忽就泄漏了。
   */
  /**
   * @param userId 当前登录用户（来自 `authOf(req)`），直接进 SQL 的 WHERE
   * @param jobId 路由路径里的 job id
   * @returns `JobRow`（前端轮询用它的 `state` 决定显示"排队中/可下载/过期"）
   * @sideEffect 发现已过期的 ready 任务时把它更新成 `state='expired'`
   */
  async get(userId: string, jobId: string): Promise<JobRow> {
    const r = await this.deps.pool.query<Record<string, unknown>>(
      `SELECT ${COLS} FROM jobs WHERE id=$1 AND user_id=$2`, [jobId, userId]
    )
    const row = r.rows[0]
    // ⚠️ 别人的 job 一律 404，**不泄漏存在性**
    if (!row) throw new ApiError('NOT_FOUND', { message: '找不到这个任务' })
    const job = toRow(row)

    // ⚠️ **过期要转成 410**（AC44：「文件过期」）。
    //    返回 200 + 一个下载不了的 URL 就是"ready 前无下载假成功"的反面教材
    if (job.state === 'ready' && job.expiresAt !== null && Date.parse(job.expiresAt) < this.now()) {
      await this.deps.pool.query(`UPDATE jobs SET state='expired' WHERE id=$1`, [jobId])
      return { ...job, state: 'expired' }
    }
    return job
  }

  /**
   * 下载地址。
   *
   * ⚠️ **只有 ready 才给**（AC44「ready 前无下载假成功」）。
   *    queued/running 时给 URL 的话，客户端一下载就是 404 或者半个文件。
   */
  /**
   * @param userId 当前登录用户，越权一律 404
   * @param jobId 路由路径里的 job id
   * @returns `{url, sha256, expiresInSeconds}`；url 是对象存储的临时签名地址（300 秒）
   * @sideEffect 无写入（只读 `jobs.artifact_key` 并让存储生成签名）
   */
  async downloadUrl(userId: string, jobId: string): Promise<{ url: string; sha256: string; expiresInSeconds: number }> {
    const job = await this.get(userId, jobId)
    if (job.state === 'expired') {
      throw new ApiError('SYNC_RESET_REQUIRED', {
        message: '这个导出文件已经过期了',
        hint: `导出文件保留 ${ARTIFACT_TTL_SECONDS / 3600} 小时，重新导出一份`,
      })
    }
    if (job.state !== 'ready') {
      throw new ApiError('VALIDATION_FAILED', {
        message: '导出还没准备好',
        hint: job.state === 'failed' ? `导出失败了（${job.errorCode ?? '未知原因'}）` : '稍等一下再试',
        details: { state: job.state },
      })
    }
    // ⚠️ 真实 key 从库里取（导出和 bootstrap 的前缀不同，这里不该猜）
    const r = await this.deps.pool.query<{ artifact_key: string }>(`SELECT artifact_key FROM jobs WHERE id=$1`, [jobId])
    return {
      // ⚠️ **临时 URL**（5 分钟），不是永久公开地址
      url: await this.deps.storage.presignGet(r.rows[0]!.artifact_key, 300),
      sha256: job.artifactSha256 ?? '',
      expiresInSeconds: 300,
    }
  }
}

/**
 * 跑一次导出。**由 worker 调用**。
 *
 * ⚠️ 幂等：任务被重放时（worker 崩溃后重试），如果 artifact 已经生成且
 *    sha256 对得上，**直接返回，不重复生成** —— 那会覆盖掉上一次的结果。
 */
/**
 * @param deps.pool 数据库池；`storage` 写 artifact；`now` 可注入时钟（测试用）
 * @param jobId worker 从队列消息 `job.data.jobId` 里拿到的 id
 * @returns `{skipped, sha256}`；skipped=true 表示重放且原文件还在，worker 只记日志
 * @sideEffect 改 `jobs`（running → ready，成功时写 artifact_key/sha256/byte_size/
 *   snapshot_seq/snapshot_epoch/expires_at；失败写 state='failed' + error_code=EXPORT_FAILED）；
 *   把 JSON 写进对象存储的 `export-artifacts/{farmId}/{jobId}.json`
 */
export async function runExportJob(
  deps: { pool: Pool; storage: Storage; now?: () => number },
  jobId: string
): Promise<{ skipped: boolean; sha256: string }> {
  const now = deps.now ? deps.now() : Date.now()
  const j = await deps.pool.query<{ state: string; farm_id: string | null; artifact_sha256: string | null }>(
    `SELECT state, farm_id, artifact_sha256 FROM jobs WHERE id=$1`, [jobId]
  )
  const job = j.rows[0]
  if (!job) throw new Error(`job ${jobId} 不存在`)
  // ⚠️ **已经是 ready 就直接返回** —— 重放不该重做
  if (job.state === 'ready' && job.artifact_sha256 !== null) {
    return { skipped: true, sha256: job.artifact_sha256 }
  }
  if (job.farm_id === null) throw new Error(`job ${jobId} 没有 farm_id`)

  await deps.pool.query(`UPDATE jobs SET state='running', started_at=now() WHERE id=$1`, [jobId])
  try {
    const manifest = await buildExport({ pool: deps.pool, storage: deps.storage, ...(deps.now ? { now: deps.now } : {}) }, job.farm_id)
    const { bytes, sha256 } = serializeExport(manifest)
    const key = exportArtifactKey(job.farm_id, jobId)
    await deps.storage.put(key, bytes, 'application/json')

    await deps.pool.query(
      `UPDATE jobs SET state='ready', artifact_key=$2, artifact_sha256=$3, byte_size=$4,
                        snapshot_seq=$5::bigint, snapshot_epoch=$6::uuid,
                        finished_at=now(), expires_at=to_timestamp($7 / 1000.0)
        WHERE id=$1`,
      [jobId, key, sha256, bytes.byteLength, manifest.changeSeq, manifest.syncEpoch, now + ARTIFACT_TTL_SECONDS * 1000]
    )
    return { skipped: false, sha256 }
  } catch (e) {
    // ⚠️ **失败要写 error_code**（数据库的 jobs_failed_ck 要求）。
    //    只改 state 的话约束会拒，而且用户只看到"失败了"不知为什么
    await deps.pool.query(
      `UPDATE jobs SET state='failed', error_code=$2, error_message=$3, finished_at=now() WHERE id=$1`,
      [jobId, 'EXPORT_FAILED', e instanceof Error ? e.message.slice(0, 500) : String(e)]
    )
    throw e
  }
}

/**
 * 跑一次 bootstrap 快照。**由 worker 调用**。
 *
 * ⚠️ 幂等同导出：已经 ready 就直接返回，不重做。
 */
/**
 * @param deps.tokens 用来给快照里的 `changesCursor` 签名（`signChangesCursor`）
 * @param jobId worker 从 `QUEUES.bootstrap` 消息里拿到的 id
 * @returns `{skipped, sha256}`；跳过的条件与导出一致（已 ready 且 sha256 在）
 * @sideEffect 改 `jobs`（同导出）；写对象存储 `bootstrap-snapshots/{farmId}/{jobId}.json`；
 *   失败时 `error_code` 是 `SNAPSHOT_TOO_LARGE` 或 `SNAPSHOT_FAILED`
 */
export async function runBootstrapJob(
  deps: { pool: Pool; storage: Storage; tokens: TokenService; now?: () => number },
  jobId: string
): Promise<{ skipped: boolean; sha256: string }> {
  const now = deps.now ? deps.now() : Date.now()
  const j = await deps.pool.query<{ state: string; farm_id: string | null; artifact_sha256: string | null }>(
    `SELECT state, farm_id, artifact_sha256 FROM jobs WHERE id=$1`, [jobId]
  )
  const job = j.rows[0]
  if (!job) throw new Error(`job ${jobId} 不存在`)
  if (job.state === 'ready' && job.artifact_sha256 !== null) {
    return { skipped: true, sha256: job.artifact_sha256 }
  }
  if (job.farm_id === null) throw new Error(`job ${jobId} 没有 farm_id`)

  await deps.pool.query(`UPDATE jobs SET state='running', started_at=now() WHERE id=$1`, [jobId])
  try {
    const snap = await buildSnapshot(
      { pool: deps.pool, storage: deps.storage, tokens: deps.tokens, ...(deps.now ? { now: deps.now } : {}) },
      job.farm_id
    )
    // ⚠️ `serializeSnapshot` 会**检查 100MiB 上限**，超了抛 SNAPSHOT_TOO_LARGE
    const { bytes, sha256 } = serializeSnapshot(snap)
    const key = bootstrapArtifactKey(job.farm_id, jobId)
    await deps.storage.put(key, bytes, 'application/json')

    await deps.pool.query(
      `UPDATE jobs SET state='ready', artifact_key=$2, artifact_sha256=$3, byte_size=$4,
                        snapshot_seq=$5::bigint, snapshot_epoch=$6::uuid,
                        finished_at=now(), expires_at=to_timestamp($7 / 1000.0)
        WHERE id=$1`,
      [jobId, key, sha256, bytes.byteLength, snap.highWaterMark, snap.syncEpoch, now + ARTIFACT_TTL_SECONDS * 1000]
    )
    return { skipped: false, sha256 }
  } catch (e) {
    const isTooLarge = e instanceof ApiError && (e.details as { code?: string } | undefined)?.code === 'SNAPSHOT_TOO_LARGE'
    await deps.pool.query(
      `UPDATE jobs SET state='failed', error_code=$2, error_message=$3, finished_at=now() WHERE id=$1`,
      [jobId, isTooLarge ? 'SNAPSHOT_TOO_LARGE' : 'SNAPSHOT_FAILED',
       e instanceof Error ? e.message.slice(0, 500) : String(e)]
    )
    throw e
  }
}
