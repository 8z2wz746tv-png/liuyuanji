/**
 * 收支与汇总。三条硬规定：
 * ① 金额只走十进制字符串，**求和也在数据库里做**（`SUM` 返回 NUMERIC）——
 *    取出来用 JS number 加会多出浮点尾数（`0.1+0.2`），农户对不上账。
 * ② 层级继承只影响**可见性**，不影响统计：园级的一条支出在 100 棵树里都看得见，
 *    但汇总园子时只算一次。做法是祖先链用递归 CTE 查，统计只在物理行上做。
 * ③ 不把已记现金流当利润：收入 − 支出是"净已记现金流"，
 *    接口和字段名都不许叫 profit。
 */
import type { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import { runMutation } from '../../shared/mutation.ts'
import { replaceEntity } from '../../shared/replace.ts'

/** 收支方向（金额本身恒为正，方向靠这个字段表达） */
export type Direction = 'expense' | 'income'

/** 金额：恰好两位小数的十进制字符串，正数。跟 contracts 的 MONEY_RE 一致 */
const MONEY_RE = /^(0|[1-9]\d{0,8})\.\d{2}$/

/** 记账入参（金额是两位小数**字符串**，路由已校验格式） */
export interface LedgerInput {
  scopeId: string
  direction: Direction
  category: string
  /** ⚠️ 十进制字符串，**不是 number** */
  amount: string
  occurredOn: string
  occurredTime?: string | null
  counterparty?: string | null
  relatedOperationId?: string | null
  relatedHarvestId?: string | null
  note?: string | null
}

/** 支出/收入的分类白名单；不在里面就是 400 */
export const CATEGORIES = new Set([
  'material', 'labor', 'machine', 'irrigation', 'transport', 'sales', 'subsidy', 'other',
])

/**
 * 校验一笔账的入参，**一次收集全部字段错误**再抛（前端按 `fieldErrors` 标红）。
 *
 * @param input 前端记账表单提交的原始内容（路由层已在 schema 层挡掉类型错误）
 * @param today `YYYY-MM-DD`，由 `LedgerService.today()` 给（东八区），用来禁未来日期
 * @returns 无；不合法时抛 HTTP 400 VALIDATION_FAILED，`details.fieldErrors` 逐字段说明
 */
export function validateLedger(input: LedgerInput, today: string): void {
  const fields: { path: string; message: string }[] = []
  if (input.direction !== 'expense' && input.direction !== 'income') {
    fields.push({ path: 'direction', message: '要是 expense 或 income' })
  }
  if (!CATEGORIES.has(input.category)) {
    fields.push({ path: 'category', message: `不认识的分类「${input.category}」` })
  }
  // ⚠️ **金额必须 > 0**。正负由 direction 表达，不是靠负数（规格 02 §1）
  if (!MONEY_RE.test(input.amount)) {
    fields.push({ path: 'amount', message: '金额要恰好两位小数、不带负号的十进制字符串，例如 "100.00"' })
  } else if (input.amount === '0.00') {
    fields.push({ path: 'amount', message: '金额要大于 0；没有花钱就别记这一笔' })
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.occurredOn)) {
    fields.push({ path: 'occurredOn', message: '日期要 YYYY-MM-DD' })
  } else if (input.occurredOn > today) {
    fields.push({ path: 'occurredOn', message: '日期不能是未来' })
  } else if (input.occurredOn < '1900-01-01') {
    fields.push({ path: 'occurredOn', message: '日期不能早于 1900-01-01' })
  }
  if (fields.length > 0) {
    throw new ApiError('VALIDATION_FAILED', {
      message: '填的内容有问题', hint: '看看标红的那几项', details: { fieldErrors: fields },
    })
  }
}

/** `ledger_entries` 一行的对外形状（金额是字符串） */
export interface LedgerRow {
  id: string
  scopeId: string
  direction: Direction
  category: string
  /** ⚠️ **字符串**，不是 number */
  amount: string
  occurredOn: string
  version: number
}

const COLS = `id, scope_id, direction, category,
  amount::text AS amount,
  to_char(occurred_on,'YYYY-MM-DD') AS occurred_on, version`

function toRow(r: Record<string, unknown>): LedgerRow {
  return {
    id: String(r.id), scopeId: String(r.scope_id),
    direction: r.direction as Direction, category: String(r.category),
    amount: String(r.amount), occurredOn: String(r.occurred_on), version: Number(r.version),
  }
}

/** 收支汇总：合计、净已记现金流、成交均价与条数；null 表示没有可算的成交 */
export interface Summary {
  scopeId: string
  /** 支出合计，十进制字符串 */
  expense: string
  /** 收入合计 */
  income: string
  /**
   * ⚠️ **叫"净已记现金流"，不叫利润**。
   *    利润还要算投入折旧、损耗、自用工，这里算不出来，也不该冒充。
   */
  netRecordedCashFlow: string
  /**
   * 卖出去了多少斤、卖了多少钱、**平均一斤多少钱**。
   *
   * ⚠️ 三个都可能是 `null` —— **"没记过成交"和"成交价是 0"是两回事**。
   *    只有"收入流水挂了对应的采收批次"（`related_harvest_id`）才进这个计算：
   *    没挂的话我们**知道卖了多少钱、但不知道卖了多少斤**，硬除就是编数字。
   */
  soldWeightKg: string | null
  soldAmount: string | null
  /** 平均每公斤多少钱（元/kg）。⚠️ 不是"每斤"——采收记的是公斤 */
  avgPricePerKg: string | null
  /** 这个汇总包含多少条物理行（**不是**"在几棵树里可见"） */
  entryCount: number
  /** 统计范围说明，界面要显示 */
  note: string
}

/** `LedgerService` 的依赖：池 + 可注入的"今天" */
export interface LedgerDeps {
  pool: Pool
  today?: () => string
}

/**
 * 收支台账服务。所有写操作都走 `runMutation`/`replaceEntity`，所以
 * **每笔写都带一条 `change_log`**（离线同步靠它，见 `modules/sync`）。
 * 金额一律以十进制字符串进出，求和只在 Postgres 里做。
 *
 * @sideEffect 写 `ledger_entries` + `change_log`；读 `scopes`/`harvests` 做归属与汇总校验
 */
export class LedgerService {
  private readonly deps: LedgerDeps
  constructor(deps: LedgerDeps) {
    this.deps = deps
  }

  private today(): string {
    if (this.deps.today) return this.deps.today()
    const sh = new Date(Date.now() + 8 * 3600_000)
    return sh.toISOString().slice(0, 10)
  }

  /**
   * 新建一笔收支。
   *
   * @param ctx.farmId 当前园子 id，由路由 `farmOf` 推出；决定这笔账落在哪个园
   * @param ctx.userId 操作人，写进 change_log 的 actor
   * @param ctx.operationId 路由生成的实体 id（同时当幂等键：同 id 重放不会写两条）
   * @param input 表单字段，见 `LedgerInput`；`scopeId` 必须是本园的 `scopes` 行
   * @returns `{id, version, duplicate}` —— 前端拿 id 做后续编辑，duplicate 表示幂等命中
   * @sideEffect 插 `ledger_entries` 并追加一条 `change_log`（entityType=ledger_entry）
   */
  async create(
    ctx: { farmId: string; userId: string; operationId: string },
    input: LedgerInput
  ): Promise<{ id: string; version: number; duplicate: boolean }> {
    validateLedger(input, this.today())
    await this.assertScope(ctx.farmId, input.scopeId)
    const id = ctx.operationId
    const client = await this.deps.pool.connect()
    try {
      const r = await runMutation(client, ctx, {
        entityType: 'ledger_entry', entityId: id, payload: input, version: 1, op: 'create',
        changedFields: Object.keys(input),
        apply: async (c) => {
          await c.query(
            `INSERT INTO ledger_entries (id,farm_id,scope_id,direction,category,amount,occurred_on,occurred_time,counterparty,related_operation_id,related_harvest_id,note)
             VALUES ($1,$2,$3,$4,$5,$6::numeric,$7,$8,$9,$10,$11,$12)`,
            [id, ctx.farmId, input.scopeId, input.direction, input.category, input.amount,
             input.occurredOn, input.occurredTime ?? null, input.counterparty ?? null,
             input.relatedOperationId ?? null, input.relatedHarvestId ?? null, input.note ?? null]
          )
          return { id }
        },
      })
      return { id, version: r.version, duplicate: r.duplicate }
    } finally {
      client.release()
    }
  }

  /**
   * 全量替换。**乐观锁**：`expectedVersion` 不符就 `VERSION_CONFLICT`，
   * 并返回服务器最新版本（AC12 的同一条规则）。
   */
  /**
   * 入参与返回：
   * @param ctx 同 `create`（farmId 定归属，userId 进 change_log，operationId 当幂等键）
   * @param id 要改的那条 `ledger_entries.id`，前端从列表行里带上来
   * @param expectedVersion 前端读到的版本号；跟库里不一致就抛 VERSION_CONFLICT（附最新版本）
   * @param input 全量新值，逐字段覆盖（PUT 语义，不是打补丁）
   * @returns `{id, version, duplicate}`，前端用新 version 更新本地副本
   * @sideEffect 更新 `ledger_entries` 并追加一条 change_log（op=update）
   */
  async replace(
    ctx: { farmId: string; userId: string; operationId: string },
    id: string,
    expectedVersion: number,
    input: LedgerInput
  ): Promise<{ id: string; version: number; duplicate: boolean }> {
    validateLedger(input, this.today())
    await this.assertScope(ctx.farmId, input.scopeId)
    const client = await this.deps.pool.connect()
    try {
      const r = await replaceEntity(
        client,
        ctx,
        {
          table: 'ledger_entries', entityType: 'ledger_entry', id, expectedVersion,
          sets: {
            scope_id: input.scopeId, direction: input.direction, category: input.category,
            amount: input.amount, occurred_on: input.occurredOn,
            occurred_time: input.occurredTime ?? null, counterparty: input.counterparty ?? null,
            related_operation_id: input.relatedOperationId ?? null,
            related_harvest_id: input.relatedHarvestId ?? null, note: input.note ?? null,
          },
          payload: { id, expectedVersion, ...input }, changedFields: Object.keys(input),
        },
        (row) => toRow(row),
        COLS
      )
      return { id, version: r.version, duplicate: r.duplicate }
    } finally {
      client.release()
    }
  }

  /**
   * 列出流水（已删除的不返回）。
   *
   * @param farmId 当前园子 id，来自路由 `farmOf`
   * @param scopeId 可选地块过滤；传了就只出这个地块的物理行，不含子孙
   * @returns 按日期倒序的行数组，前端台账列表直接渲染
   */
  async list(farmId: string, scopeId?: string): Promise<LedgerRow[]> {
    const args: unknown[] = [farmId]
    let where = 'farm_id = $1 AND deleted_at IS NULL'
    if (scopeId) { args.push(scopeId); where += ` AND scope_id = $${args.length}` }
    const r = await this.deps.pool.query(`SELECT ${COLS} FROM ledger_entries WHERE ${where} ORDER BY occurred_on DESC, id DESC`, args)
    return r.rows.map(toRow)
  }

  /**
   * 汇总。**在数据库里 SUM**，不把值取出来用 JS 加。
   *
   * ⚠️ 传 `scopeId` 时统计的是**这个 scope 的物理行**，
   *    **不包含子孙**。要看整片地就把 scopeId 传那个片区 ——
   *    但**绝不能把父级的账复制到每个子级**（AC18）。
   */
  /**
   * 入参与返回：
   * @param farmId 当前园子 id，来自路由 `farmOf`
   * @param scopeId 可选地块；传了就只统计该地块的物理行（**不聚合子孙**）
   * @returns `Summary`：支出/收入合计、净已记现金流（不是利润）、成交均价与条数说明
   *   —— 前端「收支汇总」卡逐个字段读它，null 表示"没有可算的成交"
   */
  async summary(farmId: string, scopeId?: string): Promise<Summary> {
    const args: unknown[] = [farmId]
    /**
     * ⚠️ 汇总的普通查询也**带别名 `l.`**：现在只有单表所以无所谓，
     *    但将来一加 JOIN（`ledger_entries` 和 `harvests` 都有 `deleted_at`）
     *    就会撞 42702 —— 已经在那里踩过一次，别让下一处再踩。
     */
    let where = 'l.farm_id = $1 AND l.deleted_at IS NULL'
    /**
     * ⚠️ join 那条查询要**带表别名**的条件：`ledger_entries` 和 `harvests` 都有
     *    `deleted_at`，不带别名的话 Postgres 报"column reference is ambiguous"（42702）。
     *    ⚠️ 而且**不能用字符串替换从上面那份派出来**（第一版就是那么写的）：
     *       替换掉 `farm_id` 但漏掉 `deleted_at`，类型检查看不出来，只有真跑才炸。
     */
    let whereL = 'l.farm_id = $1 AND l.deleted_at IS NULL'
    if (scopeId) { args.push(scopeId); where += ` AND l.scope_id = $${args.length}`; whereL += ` AND l.scope_id = $${args.length}` }

    // ⚠️ COALESCE 到 '0.00' 而不是让 null 漏出去 ——
    //    "没有记录"和"合计为 0"在界面上要分开说，但**合计值**本身是 0
    const r = await this.deps.pool.query<{ expense: string; income: string; n: string }>(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE direction='expense'), 0)::numeric(11,2)::text AS expense,
         COALESCE(SUM(amount) FILTER (WHERE direction='income'),  0)::numeric(11,2)::text AS income,
         count(*)::text AS n
       FROM ledger_entries l WHERE ${where}`,
      args
    )
    const row = r.rows[0]!
    const n = Number(row.n)

    // ⚠️ 净额也在**数据库里**算 —— 取出两个字符串在 JS 里相减又要碰浮点
    const net = await this.deps.pool.query<{ net: string }>(
      `SELECT (COALESCE(SUM(amount) FILTER (WHERE direction='income'),0)
             - COALESCE(SUM(amount) FILTER (WHERE direction='expense'),0))::numeric(11,2)::text AS net
       FROM ledger_entries l WHERE ${where}`,
      args
    )

    /**
     * 成交均价。
     *
     * ⚠️ **只算"收入挂了采收批次"的那部分**：`related_harvest_id` 有值才说明
     *    "这笔钱对应这批果"。没挂的收入（比如补贴、零星卖果）**金额算进净额、
     *    但不进均价** —— 把不知道斤数的钱摊进去，算出来的"一斤多少钱"是假的。
     * ⚠️ 完全没挂过 → 三个字段都是 `null`（不是 0）。
     */
    const sale = await this.deps.pool.query<{
      weight: string | null
      amount: string | null
      avg: string | null
      n: string
    }>(
      /**
       * ⚠️ 这里**不再防"分母为 0"**：`harvests_weight_range` 那条 CHECK 要求
       *    `weight_kg > 0`（实测 0 公斤插不进去），再写一个 CASE 就是永远不会走到的分支。
       *    没有配对行时 `hasSale` 为 false，三个字段直接给 null。
       */
      `SELECT
         SUM(h.weight_kg)::numeric(12,3)::text AS weight,
         SUM(l.amount)::numeric(12,2)::text AS amount,
         (SUM(l.amount) / SUM(h.weight_kg))::numeric(12,2)::text AS avg,
         count(*)::text AS n
       FROM ledger_entries l
       JOIN harvests h ON h.id = l.related_harvest_id AND h.deleted_at IS NULL
      WHERE ${whereL} AND l.direction = 'income'`,
      args
    )
    const saleRow = sale.rows[0]!
    const hasSale = Number(saleRow.n) > 0

    return {
      scopeId: scopeId ?? farmId,
      expense: row.expense,
      income: row.income,
      netRecordedCashFlow: net.rows[0]!.net,
      soldWeightKg: hasSale ? saleRow.weight : null,
      soldAmount: hasSale ? saleRow.amount : null,
      avgPricePerKg: hasSale ? saleRow.avg : null,
      entryCount: n,
      note:
        n === 0
          ? '还没有记账记录'
          : `统计的是这个范围内的 ${n} 条流水；「净已记现金流」不是利润（利润还要算投入折旧和损耗）`,
    }
  }

  private async assertScope(farmId: string, scopeId: string): Promise<void> {
    const r = await this.deps.pool.query(`SELECT 1 FROM scopes WHERE farm_id=$1 AND id=$2 AND deleted_at IS NULL`, [farmId, scopeId])
    if (r.rows.length === 0) throw new ApiError('NOT_FOUND', { message: '找不到这个地块' })
  }
}
