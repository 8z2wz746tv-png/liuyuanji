/**
 * 观测：一次识别结果，或一次人工判断（规格 02 §2.3）。六条硬规则：
 * ① **创建后不可修改** —— 只能软删或新增一条 `supersedes` 的更正，
 *    允许改的话"当时模型看到的是什么"就没了，事后无法复盘；
 * ② `manual_stage` 的 `confidence`/`model_*` 必须为空，否则看起来像模型输出、混进统计；
 * ③ `disease_classification` 只有整图一个标签，不得造假果框、不得输出期别；
 * ④ 拒答用 `status=abstained` + `reason`，**不许写 `healthy` 冒充成功**
 *    （那是把"不知道"说成"没事"）；
 * ⑤ `source=device_model` 是**设备自报**，不是服务端验证过的准确率；
 * ⑥ 不能自己 supersede 自己、也不能成环（库里有触发器，这里再挡一次给人话）。
 */
import type { Pool } from 'pg'

import { OBSERVATION_SOURCES, OBSERVATION_STATUSES, PHENOLOGY_STAGES } from '@shiliu/contracts'

import { ApiError } from '../../plugins/errors.ts'
import { runMutation, type MutationResult } from '../../shared/mutation.ts'

/**
 * 一颗检出果实的**输入**形状（前端 `DetectedFruit` 的后端对应物）。
 *
 * ⚠️ `defects` 用 `null` 和 `[]` 区分两件事（见迁移 017 的说明）：
 *      null = 这个识别器**不判缺陷**；[] = 判过了、没看出问题
 */
export interface ObservationFruitInput {
  stage?: string | null
  sizeGrade?: string | null
  diameterMm?: number | null
  defects?: string[] | null
  box: { x: number; y: number; w: number; h: number }
  confidence: number
}

/**
 * 一条识别的对外形状。`toRow()` 负责把下划线列名转成这层驼峰，
 * 路由直接把它回给前端（含 `fruits`）。
 */
export interface ObservationRow {
  id: string
  scopeId: string
  capturedAt: string
  mediaId: string | null
  task: string
  source: string
  modelId: string | null
  modelVersion: string | null
  status: string
  stage: string | null
  confidence: string | null
  diseaseClass: string | null
  reason: string | null
  supersedesObservationId: string | null
  version: number
  /**
   * 这次识别检出的果实。
   * ⚠️ **空数组 = 这次一颗都没检出**（整树模式常见），不是"没查"。
   */
  fruits: ObservationFruitRow[]
}

export interface ObservationFruitRow extends ObservationFruitInput {
  /** 这张图里的第几颗，**1 起** */
  idx: number
}

const COLS = `id, scope_id,
  to_char(captured_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS captured_at,
  media_id, task, source, model_id, model_version, status, stage,
  confidence::text AS confidence, disease_class, reason, supersedes_observation_id, version`

function toRow(r: Record<string, unknown>): ObservationRow {
  return {
    id: String(r.id), scopeId: String(r.scope_id), capturedAt: String(r.captured_at),
    mediaId: (r.media_id as string | null) ?? null,
    task: String(r.task), source: String(r.source),
    modelId: (r.model_id as string | null) ?? null,
    modelVersion: (r.model_version as string | null) ?? null,
    status: String(r.status), stage: (r.stage as string | null) ?? null,
    confidence: (r.confidence as string | null) ?? null,
    diseaseClass: (r.disease_class as string | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    supersedesObservationId: (r.supersedes_observation_id as string | null) ?? null,
    version: Number(r.version),
    // ⚠️ 果实**不在 observations 表里**（子表），由 `list` 单独捞了再填 ——
    //    这里给空数组，别写 null（"没查"和"没有"要分开）
    fruits: [],
  }
}

/**
 * 新建识别的入参。字段名与 `POST /api/v1/observations` 的请求体一一对应，
 * 由 `routes-ledger.ts` 的 `ObservationBody` 校验后原样传进来。
 */
export interface CreateObservationInput {
  /**
   * 这次识别检出的果实。
   * ⚠️ 可以为空数组（整树模式经常一颗都没检出），**但不要传 undefined 就当成"没这个字段"** ——
   *    服务端统一按"这次识别有几颗果"处理，空就是空。
   */
  fruits?: ObservationFruitInput[]
  scopeId: string
  capturedAt: string
  /** ⚠️ **可为空** —— 人工判断可以没有照片（规格 02 §2.2） */
  mediaId?: string | null
  task: string
  source: string
  modelId?: string | null
  modelVersion?: string | null
  status: string
  stage?: string | null
  confidence?: number | null
  diseaseClass?: string | null
  reason?: string | null
  supersedesObservationId?: string | null
}

/**
 * @param deps.pool 数据库连接池，`buildApp()` 传
 * @param deps.now 注入时钟（当前实现未使用，历史遗留）
 */
export interface ObservationDeps {
  pool: Pool
  now?: () => number
}

/**
 * 观测的读写。路由 `routes-ledger.ts`（`/observations`）与识别链路都走它；
 * 识别结果是**只增不改**的，改动只能靠 `supersedes` 或软删。
 */
export class ObservationService {
  private readonly deps: ObservationDeps
  constructor(deps: ObservationDeps) {
    this.deps = deps
  }

  /**
   * @param ctx.farmId 当前用户园子，来自路由的 `farmOf`
   * @param ctx.userId 登录者，用于变更日志
   * @param ctx.operationId 幂等键算出的实体 id，落 `observations.id`
   * @param input 请求体原样，先过 `validate()` 再落库
   * @returns 写好的行（含 `fruits`）+ 版本/幂等标记，路由包成 `ok:true,data`
   * @sideEffect 写 `observations`、`observation_fruits`，以及 `runMutation` 记的变更日志
   */
  async create(
    ctx: { farmId: string; userId: string; operationId: string },
    input: CreateObservationInput
  ): Promise<MutationResult<ObservationRow>> {
    this.validate(input)

    // 作用域必须同 farm，且**只能是 block/tree**
    const sc = await this.deps.pool.query<{ kind: string }>(
      `SELECT kind FROM scopes WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [ctx.farmId, input.scopeId]
    )
    if (sc.rows.length === 0) throw new ApiError('NOT_FOUND', { message: '找不到这个地块' })
    const kind = sc.rows[0]!.kind
    if (kind !== 'block' && kind !== 'tree') {
      throw new ApiError('VALIDATION_FAILED', {
        message: '识别只能记在片区或单株上',
        hint: '果实是这次识别的产物，不能当它的上级',
      })
    }

    // 媒体必须 ready 且同 farm
    if (input.mediaId != null) {
      const m = await this.deps.pool.query<{ state: string }>(
        `SELECT state FROM media WHERE farm_id=$1 AND id=$2`, [ctx.farmId, input.mediaId]
      )
      if (m.rows.length === 0) throw new ApiError('NOT_FOUND', { message: '找不到这张照片' })
      if (m.rows[0]!.state !== 'ready') {
        throw new ApiError('VALIDATION_FAILED', {
          message: '这张照片还没传完，不能作为识别依据',
          hint: '等它传完再记这次识别',
        })
      }
    }

    // supersedes 必须同 farm
    if (input.supersedesObservationId != null) {
      const s = await this.deps.pool.query(
        `SELECT 1 FROM observations WHERE farm_id=$1 AND id=$2`, [ctx.farmId, input.supersedesObservationId]
      )
      if (s.rows.length === 0) throw new ApiError('NOT_FOUND', { message: '要更正的那条记录找不到' })
    }

    const id = ctx.operationId
    const client = await this.deps.pool.connect()
    try {
      return await runMutation(client, ctx, {
        entityType: 'observation', entityId: id, payload: input, version: 1, op: 'create',
        changedFields: ['task', 'source', 'status', 'stage', 'confidence', 'diseaseClass'],
        apply: async (c) => {
          const r = await c.query(
            `INSERT INTO observations
               (id,farm_id,scope_id,captured_at,media_id,task,source,model_id,model_version,
                status,stage,confidence,disease_class,reason,supersedes_observation_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
             RETURNING ${COLS}`,
            [id, ctx.farmId, input.scopeId, input.capturedAt, input.mediaId ?? null,
             input.task, input.source, input.modelId ?? null, input.modelVersion ?? null,
             input.status, input.stage ?? null, input.confidence ?? null,
             input.diseaseClass ?? null, input.reason ?? null, input.supersedesObservationId ?? null]
          )
          const row = toRow(r.rows[0]!)
          /**
           * ⚠️ **果实跟识别在同一个事务里写**（`apply` 内部）——
           *    分两次写的话，中间失败会留下"识别在、果实没了"的半截数据，
           *    而界面显示 0 个果，用户以为模型没检出，其实是写挂了。
           */
          row.fruits = await insertFruits(c, ctx.farmId, id, input.fruits ?? [])
          return row
        },
      })
    } finally {
      client.release()
    }
  }

  /**
   * 校验。**跨字段的规则都在这里**（规格 02 §2.3 的一串"必须为 null"）。
   */
  /**
   * @param input 待落库的识别入参
   * @returns 无返回值；有问题抛 `VALIDATION_FAILED` 并带 `details.fieldErrors`
   */
  validate(input: CreateObservationInput): void {
    const fields: { path: string; message: string }[] = []

    if (!(OBSERVATION_SOURCES as readonly string[]).includes(input.source)) {
      fields.push({ path: 'source', message: `来源只能是 ${OBSERVATION_SOURCES.join(' / ')}` })
    }
    if (!(OBSERVATION_STATUSES as readonly string[]).includes(input.status)) {
      fields.push({ path: 'status', message: `状态只能是 ${OBSERVATION_STATUSES.join(' / ')}` })
    }
    if (input.capturedAt.trim() === '' || Number.isNaN(Date.parse(input.capturedAt))) {
      fields.push({ path: 'capturedAt', message: '要有拍摄时间（ISO 8601）' })
    }

    /* ── ① 人工判断：confidence / model_* 必须为空 ──
       ⚠️ 人工填个 confidence 会让它看起来像模型输出，混进准确率统计 */
    if (input.source === 'manual') {
      if (input.confidence != null) {
        fields.push({ path: 'confidence', message: '人工判断没有置信度这一说 —— 请留空' })
      }
      if (input.modelId != null || input.modelVersion != null) {
        fields.push({ path: 'modelId', message: '人工判断不该带模型信息' })
      }
      // ⚠️ 人工判断的 task 必须是 manual_stage（规格：task 三选一）
      if (input.task !== 'manual_stage') {
        fields.push({ path: 'task', message: '人工判断的 task 要是 manual_stage' })
      }
    }

    /* ── ② device_model：必须带 modelId + modelVersion ──
       ⚠️ 不带的话，事后分不清"哪个模型版本给的结论" */
    if (input.source === 'device_model') {
      if (input.modelId == null || input.modelId.trim() === '') {
        fields.push({ path: 'modelId', message: '设备识别要写清是哪个模型' })
      }
      if (input.modelVersion == null || input.modelVersion.trim() === '') {
        fields.push({ path: 'modelVersion', message: '要写模型版本 —— 不然后面分不清是哪一版给的结论' })
      }
      if (input.task === 'manual_stage') {
        fields.push({ path: 'task', message: 'manual_stage 是人填的，来源不该是 device_model' })
      }
    }

    /* ── ③ 拒答必须带原因 ──
       ⚠️ **不写 healthy 冒充成功**（规格 02 §84：低置信/拒答有单独 status/reason） */
    if (input.status === 'abstained') {
      const reason = (input.reason ?? '').trim()
      if (reason.length === 0) {
        fields.push({ path: 'reason', message: '拒答要说清为什么 —— 空着用户只看到"没结果"' })
      } else if (reason.length > 500) {
        fields.push({ path: 'reason', message: '原因最多 500 字' })
      }
      // ⚠️ 拒答就不该给结论
      if (input.stage != null) fields.push({ path: 'stage', message: '拒答时不该给期别' })
      if (input.diseaseClass != null) fields.push({ path: 'diseaseClass', message: '拒答时不该给病害结论' })
    }

    /* ── ④ 期别词表 ── */
    if (input.stage != null) {
      if (!(PHENOLOGY_STAGES as readonly string[]).includes(input.stage)) {
        fields.push({ path: 'stage', message: `期别只能是 ${PHENOLOGY_STAGES.join(' / ')}` })
      }
      // ⚠️ 病害识别**不得输出期别**（规格 02 §84）
      if (input.task === 'disease_classification') {
        fields.push({ path: 'stage', message: '病害识别只给整图一个标签，不输出期别' })
      }
    }

    /* ── ⑤ 病害分类：整图一个标签，不建"全图框假果" ── */
    if (input.task === 'disease_classification' && input.status === 'accepted' && (input.diseaseClass ?? '').trim() === '') {
      fields.push({ path: 'diseaseClass', message: '病害识别要有结论，或者改成"拒答"' })
    }

    /* ── ⑥ confidence 范围 ── */
    if (input.confidence != null) {
      if (!(input.confidence >= 0 && input.confidence <= 1)) {
        fields.push({ path: 'confidence', message: '置信度要在 0 到 1 之间' })
      }
    }

    if (fields.length > 0) {
      throw new ApiError('VALIDATION_FAILED', {
        message: '这次识别的信息有问题', hint: '看看标红的那几项', details: { fieldErrors: fields },
      })
    }
  }

  /**
   * 更新 —— **永远抛**。
   *
   * ⚠️ 规格 02 §2.3：「观察创建后**内容不可修改**，只可撤回(软删除)或新增人工更正并 supersedes」。
   *
   *    做成"抛"而不是"没有这个方法"，是因为**调用方会来找它**。
   *    有一个明确说"不能改，请用更正"的错误，比 404 更能让人找对路。
   */
  async replace(): Promise<never> {
    throw new ApiError('VALIDATION_FAILED', {
      message: '识别记录不能改',
      hint: '要更正的话，新建一条并关联到原来那条（supersedes）；不想用就删掉',
    })
  }

  /**
   * @param farmId 当前用户园子（跨账号查不到）
   * @param id 观测 id
   * @returns 单条识别（**带果实**）；没有就是 null，路由据此回 404
   */
  async get(farmId: string, id: string): Promise<ObservationRow | null> {
    const r = await this.deps.pool.query(`SELECT ${COLS} FROM observations WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [farmId, id])
    if (!r.rows[0]) return null
    const row = toRow(r.rows[0])
    /**
     * ⚠️ **`get` 也要带果实**。
     *    原来只有 `list` 带 —— 于是"单查一条"和"列表里那一条"**果实数不一样**，
     *    而调用方根本看不出差别（都是 `ObservationRow`）。
     *    ⚠️ 实测是在写测试时撞出来的：`get` 返回的 `fruits` 永远是 `[]`。
     */
    row.fruits = (await this.fruitsFor(farmId, [id])).get(id) ?? []
    return row
  }

  /**
   * @param farmId 当前用户园子
   * @param scopeId 可选的片区/单株过滤，来自 `GET /observations?scopeId=`
   * @returns 按拍摄时间倒序的列表（果实一次批量捞回）；路由包成 `data.items`
   */
  async list(farmId: string, scopeId?: string): Promise<ObservationRow[]> {
    const args: unknown[] = [farmId]
    let where = 'farm_id = $1 AND deleted_at IS NULL'
    if (scopeId) { args.push(scopeId); where += ` AND scope_id = $${args.length}` }
    const r = await this.deps.pool.query(
      `SELECT ${COLS} FROM observations WHERE ${where} ORDER BY captured_at DESC, id DESC`, args
    )
    const rows = r.rows.map(toRow)
    /**
     * ⚠️ **果实按 observation_id 一次捞回**，不是每条识别查一次。
     *    列表一次几百条识别，逐条查就是几百次往返（N+1）。
     */
    const byObs = await this.fruitsFor(farmId, rows.map((x) => x.id))
    for (const row of rows) row.fruits = byObs.get(row.id) ?? []
    return rows
  }

  /** 批量取果实，按 observation_id 分组。⚠️ 没有果实的识别**不出现在 Map 里**（调用方给空数组） */
  private async fruitsFor(farmId: string, ids: string[]): Promise<Map<string, ObservationFruitRow[]>> {
    const out = new Map<string, ObservationFruitRow[]>()
    if (ids.length === 0) return out
    const r = await this.deps.pool.query(
      `SELECT observation_id, idx, stage, size_grade, diameter_mm::text AS diameter_mm,
              defects, box_x::text AS box_x, box_y::text AS box_y,
              box_w::text AS box_w, box_h::text AS box_h, confidence::text AS confidence
         FROM observation_fruits
        WHERE farm_id = $1 AND observation_id = ANY($2::uuid[])
        ORDER BY observation_id, idx`,
      [farmId, ids]
    )
    for (const x of r.rows as Record<string, unknown>[]) {
      const oid = String(x.observation_id)
      if (!out.has(oid)) out.set(oid, [])
      out.get(oid)!.push(fruitRow(x))
    }
    return out
  }

  /**
   * 某个 scope 上**当前生效**的观测 —— 排除被更正掉的。
   *
   * ⚠️ 排的是"被别人 supersede 的那条"，不是"自己 supersede 了别人的那条"。
   *    弄反的话，界面会显示已经作废的结论。
   */
  /**
   * @param farmId 当前用户园子
   * @param scopeId 某个片区/单株
   * @returns 该 scope 上**没被更正掉**的观测，给展示"当前结论"的地方用
   */
  async currentFor(farmId: string, scopeId: string): Promise<ObservationRow[]> {
    const r = await this.deps.pool.query(
      `SELECT ${COLS} FROM observations o
        WHERE o.farm_id=$1 AND o.scope_id=$2 AND o.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM observations newer
             WHERE newer.farm_id=o.farm_id AND newer.supersedes_observation_id=o.id AND newer.deleted_at IS NULL
          )
        ORDER BY o.captured_at DESC, o.id DESC`,
      [farmId, scopeId]
    )
    return r.rows.map(toRow)
  }
}

/* ── 果实明细的读写辅助 ──
   ⚠️ **`defects` 的三种取值要原样保留**（见迁移 017）：
        NULL → 这个识别器不判缺陷（现在的 YOLO11n 就是这样）
        []   → 判过了，没看出问题
        非空 → 判出了这几种缺陷
      合成一种的话，"没判"会被显示成"健康"—— 那是替模型编结论。 */
async function insertFruits(
  c: { query: (sql: string, args: unknown[]) => Promise<unknown> },
  farmId: string,
  observationId: string,
  fruits: ObservationFruitInput[]
): Promise<ObservationFruitRow[]> {
  const out: ObservationFruitRow[] = []
  let idx = 0
  for (const f of fruits) {
    idx += 1
    await c.query(
      `INSERT INTO observation_fruits
         (farm_id, observation_id, idx, stage, size_grade, diameter_mm, defects,
          box_x, box_y, box_w, box_h, confidence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [farmId, observationId, idx, f.stage ?? null, f.sizeGrade ?? null,
       f.diameterMm ?? null,
       // ⚠️ null 原样传（pg 会存 NULL）；数组原样传（存 text[]）
       f.defects === undefined ? null : f.defects,
       f.box.x, f.box.y, f.box.w, f.box.h, f.confidence]
    )
    out.push({ idx, ...f, defects: f.defects ?? null })
  }
  return out
}

function fruitRow(x: Record<string, unknown>): ObservationFruitRow {
  return {
    idx: Number(x.idx),
    stage: (x.stage as string | null) ?? null,
    sizeGrade: (x.size_grade as string | null) ?? null,
    diameterMm: x.diameter_mm === null ? null : Number(x.diameter_mm),
    // ⚠️ 空数组要保持是空数组，别被 `?? null` 吃掉 —— 那是"判过了没问题"
    defects: (x.defects as string[] | null) ?? null,
    box: {
      x: Number(x.box_x), y: Number(x.box_y),
      w: Number(x.box_w), h: Number(x.box_h),
    },
    confidence: Number(x.confidence),
  }
}
