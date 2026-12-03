/**
 * 区域性病虫害 / 物候观测（农技站录的那一份）。
 *
 * ⚠️ **不是农户端的 `observations`**：那是"某个农户自己园子里拍到的"（带照片、按 scope 归属），
 *    这份是"站里对一片产区的判断"。来源、可信度、可见范围三样都不同，别混。
 *
 * ⚠️ 有 `status`（draft / published / archived）而不是录完就发：
 *    一次误判会推到**所有**农户手机上。`published` 才会进签名包。
 * ⚠️ `archived` 是"这条不再作为当前判断"，但**不删** ——
 *    半年后要能回答"当时为什么报了偏重"。
 */
import { randomUUID } from 'node:crypto'

import { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import type { Db } from '../../shared/tx.ts'

/** 区域观测的四类对象 */
export type ObservationKind = 'pest' | 'disease' | 'phenology' | 'weather_damage'
/** 严重程度三档 */
export type ObservationLevel = 'low' | 'medium' | 'high'
/** 观测状态；只有 `published` 会进签名发布包 */
export type ObservationStatus = 'draft' | 'published' | 'archived'

/** `region_observations` 一行（站里对一片产区的判断，不是农户自己的观测） */
export interface ObservationRow {
  id: string
  region: string
  kind: ObservationKind
  subject: string
  level: ObservationLevel
  observed_on: string
  stages: string[] | null
  detail: string
  source_ref: string
  source_date: string
  status: ObservationStatus
  created_at: Date
  updated_at: Date
}

/** 录入区域观测的入参（路由 `ObservationBody` 校验后传进来） */
export interface ObservationInput {
  region: string
  kind: ObservationKind
  subject: string
  level: ObservationLevel
  observedOn: string
  stages?: string[] | null
  detail: string
  sourceRef: string
  sourceDate: string
}

const COLS = `id, region, kind, subject, level, observed_on, stages, detail,
  source_ref, source_date, status, created_at, updated_at`

/**
 * 区域观测的读写（表 `region_observations`）。**跟农户端 `observations` 是两张表**：
 * 那边是"我家园子里拍到的"，这份是"站里对一片产区的判断"。
 *
 * @sideEffect 写 `region_observations`；状态流转 draft→published→archived
 */
export class ObservationService {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  private q(db?: Db): Db {
    return db ?? this.pool
  }

  /**
   * @param id `region_observations.id`，来自路由 `/api/v1/admin/observations/:id`
   * @param db 可选事务
   * @returns 该行或 null；路由拿它做"改动前"快照和状态前置判断
   */
  async get(id: string, db?: Db): Promise<ObservationRow | null> {
    const r = await this.q(db).query<ObservationRow>(
      `SELECT ${COLS} FROM region_observations WHERE id = $1`,
      [id]
    )
    return r.rows[0] ?? null
  }

  /** 列表。⚠️ 默认连 draft/archived 一起给 —— 后台要能看到自己记过的全部 */
  async list(db?: Db, limit = 200): Promise<ObservationRow[]> {
    const r = await this.q(db).query<ObservationRow>(
      `SELECT ${COLS} FROM region_observations ORDER BY observed_on DESC LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500)]
    )
    return r.rows
  }

  /** 新建。⚠️ 一律 `draft`：录完不能直接推给所有农户 */
  /**
   * @param input 观测表单：`region`、`kind`（pest/disease/phenology/weather_damage）、
   *   `subject`、`level`（low/medium/high）、`observedOn`、`stages`（期别 id 数组）、
   *   `detail`、`sourceRef`/`sourceDate`；已由路由 `ObservationBody` 校验
   * @param adminId 当前管理员 id，写进 `region_observations.created_by`
   * @param db 事务
   * @returns 新行 id（路由回 201）
   * @sideEffect 插 `region_observations`，状态固定 `draft`；同日同区同对象重复 → 409 DUPLICATE_LABEL
   */
  async create(input: ObservationInput, adminId: string, db?: Db): Promise<string> {
    const id = randomUUID()
    try {
      await this.q(db).query(
        `INSERT INTO region_observations
           (id, region, kind, subject, level, observed_on, stages, detail, source_ref, source_date, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'draft',$11)`,
        [
          id, input.region.trim(), input.kind, input.subject.trim(), input.level, input.observedOn,
          input.stages ?? null, input.detail.trim(), input.sourceRef.trim(), input.sourceDate, adminId,
        ]
      )
    } catch (e) {
      throw mapObsError(e)
    }
    return id
  }

  /** 改。⚠️ 已发布的不许改内容 —— 要改先退回 draft（不然"发出去的是什么"就说不清了） */
  /**
   * @param id 要改的观测 id
   * @param input 全量新值（字段同 `create`）
   * @param db 事务
   * @returns 无；已 `published` → 400 INVALID_STATE（必须先退回草稿）
   * @sideEffect 更新 `region_observations` 各列与 `updated_at`
   */
  async update(id: string, input: ObservationInput, db?: Db): Promise<void> {
    const q = this.q(db)
    const row = await this.get(id, db)
    if (row === null) throw new ApiError('NOT_FOUND', { message: '找不到这条观测', hint: '刷新看看' })
    if (row.status === 'published') {
      throw new ApiError('INVALID_STATE', {
        message: '已发布的不许直接改',
        hint: '先退回草稿（这样"当时发出去的是什么"才有据可查），改完再发',
      })
    }
    try {
      await q.query(
        `UPDATE region_observations
            SET region=$2, kind=$3, subject=$4, level=$5, observed_on=$6, stages=$7,
                detail=$8, source_ref=$9, source_date=$10, updated_at=now()
          WHERE id=$1`,
        [
          id, input.region.trim(), input.kind, input.subject.trim(), input.level, input.observedOn,
          input.stages ?? null, input.detail.trim(), input.sourceRef.trim(), input.sourceDate,
        ]
      )
    } catch (e) {
      throw mapObsError(e)
    }
  }

  /** 改状态。`published` 才会进签名包 */
  /**
   * @param row 路由先 `get` 出来的那行（拿它的 id 与当前状态）
   * @param status 目标状态（draft/published/archived），来自 `ObsStatusBody`
   * @param db 事务
   * @returns 无；跟当前状态一样 → 400 INVALID_STATE
   * @sideEffect 更新 `region_observations.status`；只有 published 会进签名包
   */
  async setStatus(row: ObservationRow, status: ObservationStatus, db?: Db): Promise<void> {
    if (row.status === status) {
      throw new ApiError('INVALID_STATE', { message: `这条已经是「${status}」了`, hint: '刷新看看' })
    }
    await this.q(db).query(
      `UPDATE region_observations SET status=$2, updated_at=now() WHERE id=$1`,
      [row.id, status]
    )
  }

  /**
   * @param id 要删的观测 id
   * @param db 事务
   * @returns 无；不存在 → 404，已 published → 400 INVALID_STATE（先退回草稿再删）
   * @sideEffect 物理删 `region_observations` 一行
   */
  async remove(id: string, db?: Db): Promise<void> {
    /**
     * ⚠️ **已发布的不能直接删**：它已经在签名包里、农户手机看得到。
     *    只靠界面藏按钮不够（直接打接口就绕过了），服务端也要拦：
     *    先"退回草稿"再删，这样发布包下一次会如实少一条。
     */
    const cur = await this.get(id, db)
    if (cur === null) throw new ApiError('NOT_FOUND', { message: '找不到这条观测', hint: '刷新看看' })
    if (cur.status === 'published') {
      throw new ApiError('INVALID_STATE', {
        message: '这条观测已经发布了，不能直接删',
        hint: '先「退回草稿」，让它从包里撤下来，再删',
      })
    }
    await this.q(db).query(`DELETE FROM region_observations WHERE id = $1`, [id])
  }
}

function mapObsError(e: unknown): unknown {
  const code = (e as { code?: string }).code
  const constraint = (e as { constraint?: string }).constraint ?? ''
  if (code === '23505') {
    return new ApiError('DUPLICATE_LABEL', {
      message: '同一天、同一区域、同一个对象已经记过了',
      hint: '同一天记两条的话，"今年到底偏不偏重"要看哪条？去改那一条',
    })
  }
  if (code === '23514' && constraint.includes('stages_ck')) {
    return new ApiError('VALIDATION_FAILED', { message: '期别不在词表里', hint: '从界面上给的期别里选' })
  }
  /**
   * ⚠️ 兜底：CHECK 约束**改名**之后，上面那条 `includes` 就静默退回 500 了。
   *    `23514`（违反 CHECK）本身没有别的来源 —— 观测表除了唯一键就只有这几条 CHECK，
   *    所以统一译成"填的值不在允许范围"，比冒出英文数据库报错强。
   */
  if (code === '23514') {
    return new ApiError('VALIDATION_FAILED', {
      message: '有字段的值不在允许范围里',
      hint: '期别、程度、类型只能从界面上给的选项里选',
    })
  }
  return e
}
