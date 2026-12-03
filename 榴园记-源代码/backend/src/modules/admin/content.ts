/**
 * 内容管理（农事建议 / 政策 / 资讯）。**后台的核心**。
 *
 * ⚠️ 重点不是增删改查，是**拦住危险内容**（docs/后台管理系统清单.md §〇）——
 *    每个写入口都跑共享守门。数据库上也有一层 CHECK，两层都要有：
 *    服务端拦得住绕过前端的请求，数据库拦得住服务端漏写的路径。
 * ⚠️ **只有农事建议走 `lintAdvice`**：政策/资讯没有期别、剂量那些字段，
 *    拿建议那套规则去量它们会误报。
 * ⚠️ **id 有两套别混**：`id` 是主键（UUID），`kb_id` 才是**发布包里的条目 id**。
 *    守门这边一律用 `kb_id` —— 报错里出现 UUID 的话，录东西的人对不上是哪条。
 */
import { randomUUID } from 'node:crypto'

import { lintAdvice, type AdviceReviewState, type LintableAdvice } from '@shiliu/contracts'
import { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import type { Db } from '../../shared/tx.ts'

/** 三类内容：农事建议 / 政策 / 资讯。只有 advice 走 `lintAdvice` 守门 */
export type ContentKind = 'advice' | 'policy' | 'article'
/** 内容的四个状态，流转见 `ContentService`：draft → unreviewed → expert_approved，任一可 deprecated */
export type ContentStatus = 'draft' | 'unreviewed' | 'expert_approved' | 'deprecated'

/** `content_items` 一行（含自连接出来的 `superseded_kb_id`）；逐字段含义见行内注释 */
export interface ContentRow {
  /** 主键（UUID）。⚠️ **不是发布包里的 id** —— 那个是 `kb_id` */
  id: string
  /** 发布包里的条目 id。内置那 17 条用的是可读的稳定串 */
  kb_id: string
  kind: ContentKind
  title: string
  body: string
  /** ⚠️ **数组**。端上 `adviceFor` 是 `stages.includes(当前期别)` ——
      单值存不下"这条跨两个期别"，硬发会掉一个期别 */
  stages: string[] | null
  region: string | null
  dosage: string | null
  review: string | null
  /** 审定人单位。发布包里的 `review` 是 `{by, org, date}`，缺 org 发不出去 */
  review_org: string | null
  reviewed_at: Date | null
  superseded_by: string | null
  /** 被它取代的那条的 **kb_id**（join 出来的） */
  superseded_kb_id: string | null
  source_ref: string
  source_date: string
  source_type: string | null
  /** 端上 `Advice.kind`（operation/warning/input）。**跟上面那个 `kind` 不是一回事** */
  advice_kind: string | null
  /** 对症病害（迁移 033）。⚠️ 空 = 按期别说事，不是"没有目标" */
  disease_classes: string[] | null
  /** 天气风险对策（迁移 035）。空 = 按期别说事 */
  risk_ids: string[] | null
  /** 指向来源库（迁移 026）里的哪一条。⚠️ 可空，老数据只有快照三字段 */
  source_id: string | null
  /* ── 政策 / 资讯专用（迁移 027） ── */
  summary: string | null
  tag: string | null
  published_on: string | null
  status: ContentStatus
  /** ⚠️ NULL = **系统导入**（内置那 17 条），不是"不知道谁建的" */
  created_by: string | null
  updated_at: Date
}

/** 新建/修改内容的入参（路由 `ContentBody` 校验后传进来） */
export interface ContentInput {
  kind: ContentKind
  title: string
  body: string
  stages?: string[] | null
  region?: string | null
  dosage?: string | null
  sourceRef: string
  sourceDate: string
  sourceType?: string | null
  adviceKind?: string | null
  /** 对症病害（可空）。只有建议类在用 */
  diseaseClasses?: string[] | null
  /** 天气风险对策（可空）。只有建议类在用 */
  riskIds?: string[] | null
  sourceId?: string | null
  summary?: string | null
  tag?: string | null
  publishedOn?: string | null
}

/**
 * 要选的列。**只此一处** ——
 * 漏选一个字段的后果是运行期 `undefined`，而界面上表现成"这项是空的"，
 * 看不出是 SQL 忘了选。所以这里写成一张 `Record<keyof ContentRow, 0>`，
 * 给 `ContentRow` 加字段却忘了加进这里，类型检查会红。
 *
 * ⚠️ 列名**带 `c.` 前缀**，因为下面 join 了自己（要取替代条目的 kb_id）。
 *    ⚠️ 拼 SQL 时**不要用字符串替换**（`x.replace('status','c.status')` 那种）：
 *       加一个带 status 字样的列就会悄悄改错。
 */
const COLUMNS = [
  ...(Object.keys({
    id: 0, kb_id: 0, kind: 0, title: 0, body: 0, stages: 0, region: 0, dosage: 0,
    review: 0, review_org: 0, reviewed_at: 0, superseded_by: 0, source_ref: 0,
    source_date: 0, source_type: 0, advice_kind: 0, disease_classes: 0, risk_ids: 0, source_id: 0,
    summary: 0, tag: 0,
    published_on: 0, status: 0, created_by: 0, updated_at: 0,
  } as Record<keyof Omit<ContentRow, 'superseded_kb_id'>, 0>)).map((c) => `c.${c}`),
  'sup.kb_id AS superseded_kb_id',
].join(', ')

/** 拼一个"带自连接"的查询。⚠️ 只此一处，别处不许再手写这段 */
const SELECT_CONTENT = `SELECT ${COLUMNS} FROM content_items c
  LEFT JOIN content_items sup ON sup.id = c.superseded_by`

/** 写审计日志时要比的列（`updated_at` 每次都变，不进去） */
const DIFF_COLUMNS = [
  'kb_id', 'title', 'body', 'stages', 'region', 'dosage', 'review', 'review_org',
  'superseded_kb_id', 'source_ref', 'source_date', 'source_type', 'advice_kind',
  'disease_classes', 'risk_ids', 'source_id', 'summary', 'tag', 'published_on', 'status',
] as const

/**
 * 内容里不许有 Markdown 标记（App 上屏是纯文本）。
 * ⚠️ `check-copy` 只扫代码字面量，扫不到数据库里的正文 —— 所以这道闸必须在这里。
 */
function assertPlainText(title: string, body: string, summary: string | null): void {
  const marks: { re: RegExp; what: string }[] = [
    { re: /\*\*[^*]+\*\*/, what: '加粗（**…**）' },
    { re: /^#{1,6}\s/m, what: '标题（#）' },
    { re: /`[^`]+`/, what: '代码（`…`）' },
    { re: /^\s*>\s/m, what: '引用（>）' },
    { re: /\[[^\]]+\]\([^)]+\)/, what: '链接（[文字](地址)）' },
  ]
  for (const [text, where] of [
    [title, '标题'],
    [body, '正文'],
    [summary ?? '', '摘要'],
  ] as const) {
    for (const m of marks) {
      if (m.re.test(text)) {
        throw new ApiError('VALIDATION_FAILED', {
          message: `${where}里有 Markdown 标记：${m.what}`,
          hint: 'App 上屏是纯文本，这些符号会原样显示给农户；去掉标记只留文字',
        })
      }
    }
  }
}

/**
 * 内容的读写与状态机。四态流转只在这里实现：
 * `draft →(submit)→ unreviewed →(review)→ expert_approved`，任一条可 `(deprecate)→ deprecated`；
 * `update` 会把审定过的退回 `draft` 并清空审定记录（审定的是旧文本）。
 *
 * @sideEffect 写 `content_items`；不写审计（审计由路由在**同一个事务**里记）
 */
export class ContentService {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  /** 传了事务就用事务，没传就用池子（读操作、测试里直接调） */
  private q(db?: Db): Db {
    return db ?? this.pool
  }

  /**
   * 库里的行 → 守门要的形状。
   *
   * ⚠️ `status` → `reviewed` 的对应关系只在 `reviewedOf` 里：
   *    散在多处的话，"什么算审定过"就会出现两种口径。
   */
  private static toLintable(r: ContentRow): LintableAdvice {
    return {
      id: r.kb_id,
      text: r.body,
      reviewed: ContentService.reviewedOf(r.status),
      dosage: r.dosage,
      review: r.review,
      /**
       * ⚠️ 指向的那条**查不到时给一个哨兵值**，不要给 null。
       *    `superseded_by` 上没有外键（守门规则④才是那道闸），所以"指向一个
       *    不存在的 id"是能存进去的。给 null 的话守门会报"废弃了却没写 supersededBy" ——
       *    那句话是错的（写了，只是指向的东西不存在），而且和真实原因差得很远。
       */
      supersededBy: r.superseded_by === null ? null : (r.superseded_kb_id ?? '(指向的条目不存在)'),
      source: { ref: r.source_ref, date: r.source_date },
    }
  }

  /**
   * `status` → 守门的 `reviewed`。
   *
   * ⚠️ 只有 `expert_approved` 算审定过。`draft` / `unreviewed` 都按**未审定**处理 ——
   *    宁可严一点：给未审定的内容按"已审定"看待，就等于放行了它。
   */
  private static reviewedOf(status: ContentStatus): AdviceReviewState {
    if (status === 'expert_approved') return 'expert-approved'
    if (status === 'deprecated') return 'deprecated'
    return 'unreviewed'
  }

  /** 按 id 取那一条。路由要拿它做"改动前"的快照 */
  /**
   * @param id `content_items.id`（主键 UUID，不是 `kb_id`）
   * @param db 可选事务；路由里必须传 tx，才能让"取 before"和"写"在同一快照里
   * @returns 整行或 null；null 由路由翻成 404 NOT_FOUND
   */
  async get(id: string, db?: Db): Promise<ContentRow | null> {
    const r = await this.q(db).query<ContentRow>(`${SELECT_CONTENT} WHERE c.id = $1`, [id])
    return r.rows[0] ?? null
  }

  /** 列表。后台主界面用 */
  /**
   * @param kind 三种内容之一，来自后台页的 tab（`?kind=advice|policy|article`）
   * @param db 可选事务；列表读一般不传
   * @returns 该 kind 的行，`updated_at` 倒序，最多 500 条；后台表格直接渲染
   */
  async list(kind: ContentKind, db?: Db): Promise<ContentRow[]> {
    const r = await this.q(db).query<ContentRow>(
      `${SELECT_CONTENT} WHERE c.kind = $1 ORDER BY c.updated_at DESC LIMIT 500`,
      [kind]
    )
    return r.rows
  }

  /**
   * 形状校验：三种内容各自必填什么。
   *
   * ⚠️ **必须在服务层挡，不能等数据库 CHECK**：CHECK 违约抛的是 500
   *    （"服务端出错了"），而这是用户填漏了一项 —— 该给 400 + 中文 + 点名哪一格。
   *    数据库那层留着兜底（服务端漏写路径时它才响）。
   */
  private assertShape(input: ContentInput): void {
    const errs: { path: string; message: string }[] = []
    if (input.kind === 'advice') {
      if (input.stages === undefined || input.stages === null || input.stages.length === 0) {
        errs.push({ path: 'stages', message: '期别不能留空（至少选一个）' })
      }
      if (input.region === undefined || input.region === null || input.region === '') {
        errs.push({ path: 'region', message: '产区不能留空' })
      }
      if (input.adviceKind === undefined || input.adviceKind === null || input.adviceKind === '') {
        errs.push({ path: 'adviceKind', message: '建议类型不能留空' })
      }
    } else {
      if (input.summary === undefined || input.summary === null || input.summary.trim() === '') {
        errs.push({ path: 'summary', message: '摘要不能留空（列表上显示的那一句）' })
      }
      if (input.publishedOn === undefined || input.publishedOn === null || input.publishedOn === '') {
        errs.push({ path: 'publishedOn', message: '文件日期不能留空' })
      }
    }
    if (input.sourceType === undefined || input.sourceType === null || input.sourceType === '') {
      errs.push({ path: 'sourceType', message: '来源类型不能留空' })
    }
    if (errs.length > 0) {
      throw new ApiError('VALIDATION_FAILED', {
        message: '填的内容有问题',
        hint: '看看标红的那几项',
        details: { fieldErrors: errs },
      })
    }
  }

  /** 这一条的内容（不含 id/时间戳），给审计日志做 before/after */
  /**
   * @param row 刚读出来的内容行（before 或 after）
   * @returns 只含 `DIFF_COLUMNS` 那几列的普通对象，交给 `diffFields` 比前后差异
   */
  static snapshot(row: ContentRow): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const k of DIFF_COLUMNS) out[k] = row[k]
    return out
  }

  /**
   * 取"要判定的那一条"+ 它指向的那一条，一起跑守门。
   *
   * ⚠️ **不能全表校验**。第一版是"把整张 advice 表拿去跑" ——
   *    实测后果很严重：只要库里**有一条**历史遗留的坏数据，
   *    `assertLintable` 就永远非空 → **任何人都再也建不了任何内容** ✗
   *    而且报错指的是**别的条目**，看的人完全不知道跟自己这条有什么关系。
   *
   * ⚠️ 但也不能只看这一条：规则④要判"`supersededBy` 指向的条目**存在**"。
   *    `lintAdvice` 是靠"指向的 id 在不在这一批的 id 集合里"判的，
   *    所以得把指向的那条**也放进来** —— 查不到就不放，规则④自然会报。
   */
  private async lintOne(db: Db, pending: LintableAdvice): Promise<string[]> {
    const toCheck: LintableAdvice[] = [pending]
    if (pending.supersededBy) {
      const ref = await db.query<ContentRow>(`${SELECT_CONTENT} WHERE c.kb_id = $1`, [pending.supersededBy])
      // ⚠️ 指向的那条**查不到就不加进 toCheck** —— 那样 `ids` 里没有它，
      //    规则④自然会报"指向不存在的 id"。
      //    这里**不能自己编一条塞进去**，那会把"不存在"变成"存在"。
      toCheck.push(...ref.rows.map((r) => ContentService.toLintable(r)))
    }
    return lintAdvice(toCheck)
  }

  /**
   * 新建。
   *
   * ⚠️ **新建一律是 `draft`**，不接受调用方指定状态 ——
   *    能直接建出 `expert_approved` 的话，"审定"这一步就白设了。
   *    审定要走 `review()`。
   */
  /**
   * @param input 新建表单（路由已按 `ContentBody` 校验过类型与长度）
   * @param adminId 当前管理员 id，写进 `content_items.created_by`
   * @param db 事务；路由用 `withTx` 传进来，保证内容与审计一起成功/一起回滚
   * @returns 新行的主键 id，路由回给后台前端（201）
   * @sideEffect 插入 `content_items`，状态固定为 `draft`；`kb_id` 交给列默认值生成
   */
  async create(input: ContentInput, adminId: string, db?: Db): Promise<string> {
    const q = this.q(db)
    this.assertShape(input)
    await this.assertLintable(q, input)

    const id = randomUUID()
    // ⚠️ `kb_id` 不给：它有默认值（`gen_random_uuid()::text`）。
    //    在这里显式造一个的话，"谁负责保证它唯一"就有两处了
    await q.query(
      `INSERT INTO content_items
         (id, kind, title, body, stages, region, dosage, source_ref, source_date,
          source_type, advice_kind, disease_classes, risk_ids, source_id, summary, tag,
          published_on, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'draft',$18)`,
      [
        id, input.kind, input.title, input.body,
        input.stages ?? null, input.region ?? null, input.dosage ?? null,
        input.sourceRef, input.sourceDate,
        input.sourceType ?? null, input.adviceKind ?? null,
        input.diseaseClasses && input.diseaseClasses.length > 0 ? input.diseaseClasses : null,
        input.riskIds && input.riskIds.length > 0 ? input.riskIds : null,
        input.sourceId ?? null,
        input.summary ?? null, input.tag ?? null, input.publishedOn ?? null,
        adminId,
      ]
    )
    return id
  }

  /**
   * 改。⚠️ 改完**退回 `draft`**：内容变了就得重新审定（不然审定的是旧文本）。
   *
   * ⚠️ **已审定的不许直接改**：改了就得重新审定（审的是新文本），
   *    而"直接改"会让审定的记录对不上内容 —— "谁签的字"就成了一句空话。
   *    正确做法：作废旧的 + 新建一条。
   */
  /**
   * @param id 要改的那条 `content_items.id`
   * @param input 全量新值（PUT 语义）
   * @param db 事务；路由在同一个事务里先取 before、改完再取 after 记审计
   * @returns 无
   * @sideEffect 更新字段并**把状态压回 `draft`、清空 review/review_org/reviewed_at**；
   *   目标是已审定/已作废时影响 0 行 → 抛 400 INVALID_STATE
   */
  async update(id: string, input: ContentInput, db?: Db): Promise<void> {
    const q = this.q(db)
    this.assertShape(input)
    await this.assertLintable(q, input)

    const r = await q.query(
      `UPDATE content_items
          SET title=$2, body=$3, stages=$4, region=$5, dosage=$6, source_ref=$7, source_date=$8,
              source_type=$9, advice_kind=$10, disease_classes=$11, risk_ids=$12, source_id=$13,
              summary=$14, tag=$15, published_on=$16,
              status='draft', review=NULL, review_org=NULL, reviewed_at=NULL, updated_at=now()
        WHERE id=$1 AND status NOT IN ('expert_approved', 'deprecated')`,
      [
        id, input.title, input.body,
        input.stages ?? null, input.region ?? null, input.dosage ?? null,
        input.sourceRef, input.sourceDate,
        input.sourceType ?? null, input.adviceKind ?? null,
        input.diseaseClasses && input.diseaseClasses.length > 0 ? input.diseaseClasses : null,
        input.riskIds && input.riskIds.length > 0 ? input.riskIds : null,
        input.sourceId ?? null,
        input.summary ?? null, input.tag ?? null, input.publishedOn ?? null,
      ]
    )
    if (r.rowCount === 0) {
      // ⚠️ 两种状态都会走到这里：已审定（改了审定就对不上）与已作废
      //    （改完落回 draft 会撞"deprecated ⇔ 必须指向替代条目"那条 CHECK → 500）。
      //    实测：界面给已作废的行渲染了「改」，用户一点保存就 400/500，死路。
      throw new ApiError('INVALID_STATE', {
        message: '已审定或已作废的条目不能直接改',
        hint: '已审定：新建一条再作废旧的并指向它；已作废：作废是终态，要改就新建一条',
      })
    }
  }

  /**
   * 提交审定（draft → unreviewed）。
   * ⚠️ 分成两步是为了留痕：**谁提交的、谁审的**是两个人。
   */
  /**
   * @param row 路由先用 `get` 取出来的那行（守门要按它的**库里真实状态**判）
   * @param db 事务
   * @returns 无
   * @sideEffect 状态 `draft → unreviewed`；不是草稿 → 400 INVALID_STATE
   */
  async submit(row: ContentRow, db?: Db): Promise<void> {
    const q = this.q(db)
    /**
     * ⚠️ **正文里不许有 Markdown**：App 上屏就是纯文本，`**加粗**` 会原样显示，
     *    而 `check-copy` 只扫代码字面量、扫不到数据库里的内容。
     *    在"提交审定"这道闸拦住，比等农户看到再回来改便宜。
     */
    assertPlainText(row.title, row.body, row.summary)
    await this.assertLintableById(q, row)
    const r = await q.query(
      `UPDATE content_items SET status='unreviewed', updated_at=now() WHERE id=$1 AND status='draft'`,
      [row.id]
    )
    if (r.rowCount === 0) {
      throw new ApiError('INVALID_STATE', { message: '只有草稿能提交审定', hint: '刷新看看最新状态' })
    }
  }

  /**
   * 审定（unreviewed → expert_approved）。
   *
   * ⚠️ **审定人和单位都必填**：守门规则③，数据库 CHECK 也强制。
   *    "系统里写着审过了但不知道谁审的"等于没审；而光有名字常常追不到人 ——
   *    发布包里的 `review` 就是 `{by, org, date}`，缺 org 也发不出去。
   * ⚠️ **剂量在审定时才填**：数据库要求"剂量非空必须有审定记录"，
   *    而新建/修改一律落成 draft 且清空审定记录 —— 所以剂量只可能从这里进来。
   *    它原来只挂在新建表单上，那条路必被守门规则②挡掉，也就是谁都填不进去。
   */
  /**
   * @param row 要审定的那行（须是 `unreviewed`）
   * @param reviewer 审定人姓名，来自审定弹窗的 `reviewer`（写进 `review` 列）
   * @param reviewOrg 审定人单位，来自弹窗的 `reviewOrg`（写进 `review_org` 列）
   * @param dosage 剂量，可选；**只有建议类能带**，政策/资讯带它直接 400
   * @param db 事务
   * @returns 无
   * @sideEffect `unreviewed → expert_approved`，写 `review`/`review_org`/`dosage`/`reviewed_at`
   */
  async review(row: ContentRow, reviewer: string, reviewOrg: string, dosage?: string | null, db?: Db): Promise<void> {
    if (reviewer.trim() === '') {
      throw new ApiError('VALIDATION_FAILED', { message: '要写审定人', hint: '谁签的字就写谁' })
    }
    if (reviewOrg.trim() === '') {
      throw new ApiError('VALIDATION_FAILED', {
        message: '要写审定人单位',
        hint: '比如"本地农技站"；发出去的包里要带这个',
      })
    }
    const q = this.q(db)
    await this.assertLintableById(q, row)
    const d = typeof dosage === 'string' && dosage.trim() !== '' ? dosage.trim() : null
    /**
     * ⚠️ **非建议类不许有剂量**：数据库那条 `content_items_advice_only_ck` 是对的，
     *    但它违约抛的是 **500「服务端出错了」**，而真实原因是"这一类内容没有剂量这回事"。
     *    这里先翻成 400 + 中文点名，别让用户以为系统坏了。
     */
    if (row.kind !== 'advice' && d !== null) {
      throw new ApiError('VALIDATION_FAILED', {
        message: `政策/资讯没有「剂量」这一栏`,
        hint: '剂量只有农事建议才有；这一格留空就行',
      })
    }
    const r = await q.query(
      `UPDATE content_items
          SET status='expert_approved', review=$2, review_org=$3, dosage=$4, reviewed_at=now(), updated_at=now()
        WHERE id=$1 AND status='unreviewed'`,
      [row.id, reviewer.trim(), reviewOrg.trim(), d]
    )
    if (r.rowCount === 0) {
      throw new ApiError('INVALID_STATE', { message: '只有"待审定"的条目能审定', hint: '刷新看看最新状态' })
    }
  }

  /**
   * 作废。
   *
   * ⚠️ **必须指向替代条目**（守门规则④，数据库也强制）——
   *    不指路的话农户会看到一条已经作废的建议，而且不知道该看哪条。
   */
  /**
   * @param row 要作废的那行
   * @param supersededBy 替代条目的**主键 id**（`superseded_by` 列存的就是它）
   * @param db 事务
   * @returns 无
   * @sideEffect `status='deprecated'` + 写 `superseded_by`；指到自己 → 400，
   *   已经是 deprecated → 400 INVALID_STATE（终态）
   */
  async deprecate(row: ContentRow, supersededBy: string, db?: Db): Promise<void> {
    if (supersededBy === row.id) {
      throw new ApiError('VALIDATION_FAILED', { message: '不能指向自己', hint: '替代条目得是另一条' })
    }
    const q = this.q(db)
    const r = await q.query(
      `UPDATE content_items SET status='deprecated', superseded_by=$2, updated_at=now()
        WHERE id=$1 AND status <> 'deprecated'`,
      [row.id, supersededBy]
    )
    if (r.rowCount === 0) {
      throw new ApiError('INVALID_STATE', { message: '这条已经是废弃状态了', hint: '刷新看看' })
    }
    // ⚠️ 指到一个不存在的条目要在**这里**发现，不能等端上渲染不出来。
    //    改完再取一次（要带上新的 superseded_by 才能判规则④）
    const fresh = await this.get(row.id, q)
    if (fresh === null) throw new ApiError('NOT_FOUND', { message: '找不到这条内容', hint: '刷新看看' })
    await this.assertLintableById(q, fresh)
  }

  /** 按 id 取那一条跑守门。**只判它自己**（见 `lintOne` 的说明） */
  private async assertLintableById(db: Db, row: ContentRow): Promise<void> {
    if (row.kind !== 'advice') return
    // ⚠️ 用它在**库里的真实状态**判，不是当成新录的草稿 ——
    //    已作废的条目带着 superseded_by，要按 deprecated 那套规则判
    this.throwIfBad(await this.lintOne(db, ContentService.toLintable(row)))
  }

  /**
   * 落库前/改动前的守门。
   * ⚠️ 一律按 `unreviewed`（最严）算：审定的内容改完会退回草稿，
   *    按"已经审过了"判就是放行。
   */
  private async assertLintable(db: Db, input: ContentInput): Promise<void> {
    // ⚠️ 非 advice（政策/资讯）不走 advice 的守门 —— 它们没有期别/剂量那些字段
    if (input.kind !== 'advice') return
    this.throwIfBad(
      await this.lintOne(db, {
        id: '(这条)',
        text: input.body,
        reviewed: 'unreviewed',
        dosage: input.dosage ?? null,
        review: null,
        supersededBy: null,
        source: { ref: input.sourceRef, date: input.sourceDate },
      })
    )
  }

  /**
   * ⚠️ 把**全部**问题一次报出来（不是第一个就停）—— 录的人一次改完比来回五轮好。
   *    报错形状 `details.fieldErrors` 是契约的一部分（规格 03 §1）。
   */
  private throwIfBad(errors: string[]): void {
    if (errors.length === 0) return
    throw new ApiError('VALIDATION_FAILED', {
      message: '这条内容过不了守门',
      hint: errors[0] ?? '',
      details: { fieldErrors: errors.map((e) => ({ path: '', message: e })) },
    })
  }
}
