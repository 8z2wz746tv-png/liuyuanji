/**
 * 【演示功能③ · 一键发布与签名】 知识库发布：**把库里该发的建议打成一份签名的整包**。
 *
 * 链路：后台点发布 → API 写 `content_publish_jobs(pending)` + 排进队列 → 立刻返回
 *      → worker 读库 → 守门 → 序列化 → **签名** → 写 `content_releases`。
 *
 * ⚠️ 签名在 worker，API 没有私钥（docs/backend-v1/01-architecture.md：
 *    "KB 签名由受控发布任务取密钥"）。代价是"点完不立刻生效"。
 * ⚠️ 发布是**整包替换**：端上会换掉整个 entries，少一条就是删一条 ——
 *    所以 `unreviewed` 和 `deprecated` 也都要发（下面各有一处说明）。
 */
import { createPrivateKey, createPublicKey, sign } from 'node:crypto'

import {
  KB_BUNDLED_VERSION,
  KB_PUBLIC_KEY,
  lintAdvice,
  stableJson,
  type Advice,
  type AdviceReviewState,
  type KbEnvelope,
  type KbPackage,
  type LintableAdvice,
  type MarketItem,
  type MarketSnapshot,
  type Notice,
  type RegionObservation,
} from '@shiliu/contracts'
import { Pool } from 'pg'

import { ApiError } from '../../plugins/errors.ts'
import { withTx, type Db } from '../../shared/tx.ts'

/**
 * 发布包的类别。⚠️ **只有一种**：一份包里装着建议 + 政策资讯 + 行情 + 区域观测
 *    （见 `packages/contracts/src/kb.ts` 的说明）。留 `kind` 这一列是为了
 *    以后真出现"另一份包"（比如给别的产区单独发），现在代码里只认 `kb`。
 */
export type PublishKind = 'kb'
/** 发布任务状态：排队中 / 成功 / 失败（失败原因写 `error`） */
export type PublishJobStatus = 'pending' | 'ok' | 'failed'

/** `content_publish_jobs` 一行：目标版本、发起人、状态与失败原因 */
export interface PublishJob {
  id: string
  kind: PublishKind
  status: PublishJobStatus
  target_version: number
  error: string | null
  note: string | null
  requested_by: string
  requested_by_email: string
  requested_at: Date
  finished_at: Date | null
}

/** `content_releases` 的一行摘要（不含 payload），`entry_count` 从包里数出来 */
export interface ReleaseRow {
  version: number
  kind: PublishKind
  note: string | null
  released_at: Date
  released_by_email: string
  /** 这一版发出去几条。⚠️ 从包里数出来，不另存一个会跟包漂开的计数 */
  entry_count: number
}

/** 能发布的那些行 */
interface PublishableRow {
  /** 发布包里的条目 id。⚠️ 不是主键 —— 见迁移 023 */
  kb_id: string
  /** 被它取代的那条的 kb_id（`superseded_by` 是主键，要 join 出来） */
  superseded_kb_id: string | null
  body: string
  stages: string[] | null
  region: string | null
  dosage: string | null
  review: string | null
  review_org: string | null
  reviewed_at: Date | null
  superseded_by: string | null
  source_ref: string
  source_date: string
  source_type: string | null
  advice_kind: string | null
  /** 对症病害（迁移 033）。为空 = 按期别说事 */
  disease_classes: string[] | null
  /** 天气风险对策（迁移 035）。为空 = 按期别说事 */
  risk_ids: string[] | null
  status: string
}

/**
 * 要选的列。⚠️ 写成一张 `Record<keyof PublishableRow, 0>` 而不是字符串 ——
 *    这样 `PublishableRow` 加了字段却忘了在这里选，**类型检查会红**。
 *    漏选的后果是运行期 `undefined`，而 `toAdvice` 那边只会说"缺字段"，
 *    看不出是 SQL 忘了选。
 */
const COLUMNS = Object.keys({
  kb_id: 0, superseded_kb_id: 0, body: 0, stages: 0, region: 0, dosage: 0,
  review: 0, review_org: 0, reviewed_at: 0, source_ref: 0, source_date: 0,
  source_type: 0, advice_kind: 0, status: 0, disease_classes: 0, risk_ids: 0,
} as Record<keyof PublishableRow, 0>)
  .map((c) => (c === 'superseded_kb_id' ? 'sup.kb_id AS superseded_kb_id' : `c.${c}`))
  .join(', ')

/**
 * `status` → 发布包里的 `reviewed`。**只有这一处映射**。
 * ⚠️ 返回类型是守门那个 `AdviceReviewState`（不含 `'draft'`）——
 *    发布集合里本来就没有 draft。用 `Advice['reviewed']` 的话
 *    传给 `lintAdvice` 会被 `'draft'` 卡住（TS2322），而那正是提醒：
 *    这两个枚举**不是同一个东西**（库的状态 vs 端上认的状态）。
 */
function reviewedOf(status: string): AdviceReviewState {
  if (status === 'expert_approved') return 'expert-approved'
  if (status === 'deprecated') return 'deprecated'
  // `draft` 根本不在发布集合里，所以剩下的就是 unreviewed
  return 'unreviewed'
}

/**
 * `2026-10-16T…`（**时刻**）→ `2026-10-16`。
 * ⚠️ 只用于 `TIMESTAMPTZ`（`reviewed_at`）。**日期列不要走这里** ——
 *    它们已经是 `YYYY-MM-DD` 字符串了（见 plugins/db.ts 里那段说明）。
 */
function dayOf(d: Date | null): string {
  return d === null ? '' : d.toISOString().slice(0, 10)
}

/**
 * 正文切段。
 * ⚠️ 空行**和**单换行都当分段：录的人不会去想"我这是不是空行"，
 *    而"一句话一段"是这个界面里最自然的写法。全空行才算一段的话，
 *    整篇会挤成一段（端上那个详情页就没法看了）。
 */
function splitParas(text: string): string[] {
  return text
    .split(/\n\s*\n|\n/)
    .map((x) => x.trim())
    .filter((x) => x !== '')
}

/**
 * 约几分钟读完（按 300 字/分钟估）。
 *
 * ⚠️ **是估算**：端上必须写"约 N 分钟"。写精确值等于声称我们知道每个人的阅读速度。
 * ⚠️ 至少 1 分钟：不足一分钟的写成"约 0 分钟"很难看。
 */
function readingMinutes(text: string): number {
  return Math.max(1, Math.round(text.length / 300))
}

/**
 * 跟上一个报价比的变化。
 * ⚠️ 只有一条报价时返回 `null`，**不是 0**：没有上一次可比，和没涨没跌是两回事。
 * ⚠️ 用 `Number` 相减会有浮点尾巴（3.85 - 3.60 = 0.25000000000000044），
 *    所以要四舍五入到两位 —— 钱的第二位是分，再往后的位数没有意义。
 */
function changeOf(price: string, prev: string | null): number | null {
  if (prev === null) return null
  const d = Number(price) - Number(prev)
  if (!Number.isFinite(d)) return null
  return Math.round(d * 100) / 100
}

/**
 * 库里的行 → 发布包里的条目。
 *
 * ⚠️ **每个字段都来自库里真实存在的东西，一个都不许兜底成默认值**。
 *    比如 `source.type` 缺了就编一个 `'manual'`，那等于替专家说他参考的是手册。
 *    缺字段应该在**数据库约束**那层就被挡住（迁移 021 就是干这个的）——
 *    所以这里遇到缺字段是**抛**，不是填。
 */
/**
 * 库里一行 → 发布包里的 `Advice`。缺必填字段**抛**（不填默认值）。
 *
 * @param r 一行 `content_items`（含 join 出来的 `superseded_kb_id`），来自 `publishableEntries`
 * @returns 端上认的 `Advice`；`dosage`/`review`/`supersededBy`/`diseases`/`risks`
 *   只在有值时才出现这个键（写 null/[] 会被端上理解成另一种意思）
 */
export function toAdvice(r: PublishableRow): Advice {
  const missing: string[] = []
  if (r.stages === null || r.stages.length === 0) missing.push('stages')
  if (r.region === null) missing.push('region')
  if (r.advice_kind === null) missing.push('advice_kind')
  if (r.source_type === null) missing.push('source_type')
  if (missing.length > 0) {
    // ⚠️ 说清**是哪一条**缺什么。只说"缺字段"的话，几百条内容里没法定位
    throw new Error(`内容 ${r.kb_id} 缺 ${missing.join('/')} —— 发布包里这几个字段不能缺（迁移 021 应该挡住了，说明库被绕过改了）`)
  }
  const advice: Advice = {
    id: r.kb_id,
    stages: r.stages as Advice['stages'],
    region: r.region as string,
    kind: r.advice_kind as Advice['kind'],
    text: r.body,
    source: { type: r.source_type as Advice['source']['type'], ref: r.source_ref, date: r.source_date },
    reviewed: reviewedOf(r.status),
  }
  // ⚠️ 这几个键**只在有值时才写**。写 `undefined` 的话 `stableJson` 会把它序列化成
  //    `null`，于是包里凭空多出 `"dosage":null` —— 那跟"这条没有剂量"不是一回事，
  //    而且端上不会报错（`isPackage` 只看形状）
  if (r.dosage !== null) advice.dosage = r.dosage
  if (r.review !== null && r.review_org !== null) {
    advice.review = { by: r.review, org: r.review_org, date: dayOf(r.reviewed_at) }
  }
  if (r.superseded_kb_id !== null) advice.supersededBy = r.superseded_kb_id
  // ⚠️ 空数组不写这个键：写 `[]` 会被端上理解成"哪种病都不对症"，跟"按期别"不是一回事
  if (r.disease_classes !== null && r.disease_classes.length > 0) {
    // ⚠️ `exactOptionalPropertyTypes` 下不能把 `T | undefined` 塞进可选键，先断言成数组
    advice.diseases = r.disease_classes as NonNullable<Advice['diseases']>
  }
  if (r.risk_ids !== null && r.risk_ids.length > 0) {
    advice.risks = r.risk_ids as NonNullable<Advice['risks']>
  }
  return advice
}

/** `Advice` → 守门要的形状。映射只在这里做一次（`status` 的翻译在 `reviewedOf`） */
/**
 * @param a 已打包的 `Advice`
 * @returns 守门（`lintAdvice`）要的形状；`reviewed` 里的 `draft` 按未审定处理
 */
export function toLintable(a: Advice): LintableAdvice {
  return {
    id: a.id,
    text: a.text,
    /**
     * ⚠️ `Advice.reviewed` 比守门那个枚举多一个 `'draft'`。发布集合里不会有 draft，
     *    但类型上要交代清楚 —— 按**未审定**算（宁可严一点：
     *    把 draft 当"已审定"看待就是放行它）。跟 `ContentService.reviewedOf` 同一个口径。
     */
    reviewed: a.reviewed === 'draft' ? 'unreviewed' : a.reviewed,
    dosage: a.dosage ?? null,
    review: a.review?.by ?? null,
    supersededBy: a.supersededBy ?? null,
    source: { ref: a.source.ref, date: a.source.date },
  }
}

/**
 * ⚠️ **签名密钥对应的公钥，必须跟 App 里烧的那把一致**。
 *
 *    不一致的后果是**静默的**：worker 签名成功、写进发布记录、接口 200，
 *    而**每一台手机都拒收**（端上只报一句 `bad_signature`，看不出是密钥配错了）。
 *    所以在这里当场比 —— 让"发不出去"在发布这一步就失败，而不是等农户发现没更新。
 *
 *    对不上的典型原因：换了新密钥但没重新构建 App（公钥是编译进去的）。
 */
/**
 * 签名前先核对"这把私钥对应的公钥 == App 里烧的那把"。
 *
 * @param privateKeyB64 待用的 ed25519 私钥（PKCS#8 DER 的 base64），来自 `KB_SIGNING_KEY`
 * @param expectedPublicKey 端上认的公钥（raw ed25519 base64），默认 `KB_PUBLIC_KEY`
 * @returns 无；对不上抛 503 SERVICE_UNAVAILABLE，错误里带两把公钥的值
 */
export function assertKeyMatchesApp(privateKeyB64: string, expectedPublicKey: string = KB_PUBLIC_KEY): void {
  const spki = createPublicKey(loadSigningKey(privateKeyB64)).export({ type: 'spki', format: 'der' })
  // raw ed25519 公钥 = SPKI 去掉 12 字节头
  const raw = Buffer.from(spki).subarray(12).toString('base64')
  if (raw !== expectedPublicKey) {
    throw new ApiError('SERVICE_UNAVAILABLE', {
      message: '签名密钥跟 App 里那把对不上',
      hint: `密钥的公钥是 ${raw}，App 里烧的是 ${expectedPublicKey}。这样发出去的包所有手机都会拒收 —— 要么换成对应的私钥，要么重新构建 App（公钥是编译进去的）`,
    })
  }
}

/** 读私钥。**只用 PKCS#8 DER 的 base64**（跟 `scripts/build-kb.mjs` 同一个约定） */
/**
 * @param b64 ed25519 私钥（PKCS#8 DER 的 base64），来自 worker 的 `KB_SIGNING_KEY`
 * @returns Node 的 KeyObject，交给 `crypto.sign` 用；不是 ed25519 就抛
 */
export function loadSigningKey(b64: string) {
  const key = createPrivateKey({ key: Buffer.from(b64.trim(), 'base64'), format: 'der', type: 'pkcs8' })
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`签名密钥是 ${key.asymmetricKeyType}，要 ed25519`)
  }
  return key
}

/** 打包 + 签名。**签的是 `stableJson` 出来的原始字节**，端上验的也是它 */
/**
 * 把内容拼成包并签名。
 *
 * @param content 四段内容：`entries`（建议，必给）、`notices`、`market`、`observations`
 * @param version 目标版本号，来自 `content_publish_jobs.target_version`
 * @param privateKeyB64 worker 的 ed25519 私钥
 * @param now 生成时刻，写进 `generatedAt`
 * @returns `{payload, sig, version}`：payload 是 `stableJson` 的 base64，sig 是 ed25519 签名
 */
export function signPackage(
  content: {
    entries: Advice[]
    notices?: Notice[] | undefined
    market?: MarketSnapshot | undefined
    observations?: RegionObservation[] | undefined
  },
  version: number,
  privateKeyB64: string,
  now: Date
): KbEnvelope & { version: number } {
  /**
   * ⚠️ **可选的段没内容就不写这个键**（不是写 `null`/`[]`）。
   *    `stableJson` 会照原样序列化，多一个 `"market":null` 就多一段字节，
   *    而端上"没有这一节"和"这一节是空的"要用同一个分支处理才简单。
   */
  const pkg: KbPackage = { version, generatedAt: now.toISOString(), entries: content.entries }
  if (content.notices !== undefined && content.notices.length > 0) pkg.notices = content.notices
  if (content.market !== undefined && content.market.items.length > 0) pkg.market = content.market
  if (content.observations !== undefined && content.observations.length > 0) pkg.observations = content.observations
  const bytes = Buffer.from(stableJson(pkg), 'utf8')
  const sig = sign(null, bytes, loadSigningKey(privateKeyB64))
  return { payload: bytes.toString('base64'), sig: sig.toString('base64'), version }
}

/**
 * 能发布的那些行。**`draft` 不发** —— 还没提交审定。
 * ⚠️ `unreviewed` **要**发：只发已审定的，专家一发布，手机上没审定的那些就没了。
 * ⚠️ `deprecated` **也要**发：端上 `isVisible` 本来就不展示它，效果跟删掉一样；
 *    而发出去才能让守门规则④（废弃必须指路）在发布这一关继续咬人。
 * ⚠️ 带 `c.` 前缀写死，不做字符串替换 —— 那种技巧在加一个带 status 字样的列时会悄悄改错。
 */
const PUBLISHABLE = `c.status IN ('unreviewed', 'expert_approved', 'deprecated')`

/**
 * 发布服务。app.ts 里 `new PublishService(pool)` 建一份，给三处用：
 * `/api/v1/kb`（读最新包）、发布路由（排任务/看记录）、kb-seed 之外的 worker（`run`）。
 *
 * @sideEffect 写 `content_publish_jobs`（排任务）与 `content_releases`（签名包落库）
 */
export class PublishService {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  /**
   * 传了事务就用事务，没传就用池子。
   * ⚠️ 发布是"读一堆 + 写一处"：读的时候要是没跟写在同一事务里，
   *    读到一半有人改了内容，签出来的包和记录就对不上。
   */
  private q(db?: Db): Db {
    return db ?? this.pool
  }

  /**
   * 待发布的条目。
   * ⚠️ 按 `kb_id` 排序：数组顺序会进签名（`stableJson` 只排对象键、不排数组），
   *    所以顺序必须**稳定且跟机器无关** —— 按随机 UUID 排的话，两台机器
   *    对同一份内容会算出不同的字节。
   */
  private async publishableEntries(db?: Db): Promise<Advice[]> {
    const r = await this.q(db).query<PublishableRow>(
      `SELECT ${COLUMNS}
         FROM content_items c
         -- ⚠️ 作废条目要指到**替代条目的 kb_id**，而库里 superseded_by 存的是主键
         --    （SQL 里不要用反引号包列名 —— 这个模板字符串会被它截断，实测踩到）
         LEFT JOIN content_items sup ON sup.id = c.superseded_by
        WHERE c.kind = 'advice' AND ${PUBLISHABLE}
        ORDER BY c.kb_id`
    )
    return r.rows.map(toAdvice)
  }

  /**
   * 把这一版要发的**全部内容**拼出来。
   *
   * ⚠️ 四段各有各的取舍，逐条写在下面 —— 它们不是随手选的：
   *    · 建议：`unreviewed` **也发**。整包替换，只发已审定的会把手机上没审定的那些抹掉
   *    · 政策/资讯：**只发已审定的**（+ 已作废的，端上不展示）。
   *      它们是官方口吻的东西，没签字不该出现在农户手机上 —— 跟内置那 17 条的性质不同
   *    · 行情：每个"品种+等级+单位"只发**最新一条**，`change` 跟上一个报价算
   *    · 区域观测：只发 `published` 的（站里明确要发的那几条）
   */
  private async buildPackage(db?: Db): Promise<{
    entries: Advice[]
    notices: Notice[]
    market: MarketSnapshot | undefined
    observations: RegionObservation[]
    total: number
  }> {
    const [entries, notices, market, observations] = await Promise.all([
      this.publishableEntries(db),
      this.buildNotices(db),
      this.buildMarket(db),
      this.buildObservations(db),
    ])
    return {
      entries,
      notices,
      market,
      observations,
      total: entries.length + notices.length + (market?.items.length ?? 0) + observations.length,
    }
  }

  /** 政策 / 资讯。⚠️ 只发已审定的（+ 已作废的，端上不展示），未审定的不发 */
  private async buildNotices(db?: Db): Promise<Notice[]> {
    const r = await this.q(db).query<{
      kb_id: string
      kind: 'policy' | 'article'
      title: string
      body: string
      summary: string | null
      tag: string | null
      published_on: string | null
      source_ref: string
      source_date: string
      source_type: string | null
      status: string
      review: string | null
      review_org: string | null
      reviewed_at: Date | null
      superseded_kb_id: string | null
    }>(
      `SELECT c.kb_id, c.kind, c.title, c.body, c.summary, c.tag, c.published_on,
              c.source_ref, c.source_date, c.source_type, c.status,
              c.review, c.review_org, c.reviewed_at, sup.kb_id AS superseded_kb_id
         FROM content_items c
         LEFT JOIN content_items sup ON sup.id = c.superseded_by
        WHERE c.kind IN ('policy', 'article') AND c.status IN ('expert_approved', 'deprecated')
        ORDER BY c.kb_id`
    )
    return r.rows.map((row) => {
      /**
       * ⚠️ 缺字段是**抛**，不是填默认值 —— 兜底成"manual"等于替专家说他参考的是手册。
       * ⚠️ 三个判空写在**同一个 if** 里，这样 TS 才会把后面的 `row.xxx` 收窄成非空；
       *    分开写成"往数组里 push"的话收窄不成立，只能到处加 `!`。
       */
      if (row.summary === null || row.published_on === null || row.source_type === null) {
        const missing = [
          row.summary === null ? 'summary' : '',
          row.published_on === null ? 'published_on' : '',
          row.source_type === null ? 'source_type' : '',
        ].filter((x) => x !== '')
        throw new Error(`政策/资讯 ${row.kb_id} 缺 ${missing.join('/')}（迁移 027 应该挡住了，说明库被绕过改了）`)
      }
      const notice: Notice = {
        id: row.kb_id,
        kind: row.kind,
        title: row.title,
        summary: row.summary,
        /**
         * ⚠️ 段落**在后端切好再发**：端上不用管"怎么分段"这件事，
         *    而且换行符的差异（CRLF / LF / 空行）只在一个地方处理。
         */
        body: splitParas(row.body),
        tag: row.tag,
        publishedOn: row.published_on,
        source: {
          type: row.source_type as Notice['source']['type'],
          ref: row.source_ref,
          date: row.source_date,
        },
        reviewed: row.status === 'deprecated' ? 'deprecated' : 'expert-approved',
        minutes: readingMinutes(row.body),
      }
      if (row.review !== null && row.review_org !== null) {
        notice.review = { by: row.review, org: row.review_org, date: dayOf(row.reviewed_at) }
      }
      return notice
    })
  }

  /**
   * 行情：每个"品种+等级+单位"只发**最新一条**。
   *
   * ⚠️ **历史上的每一次报价也发**是没意义的（端上只显示当前价），
   *    而且包会一直长。要查历史是后台的事。
   * ⚠️ `change` 是**算出来的**（跟同一把钥匙的上一条比）。
   *    只有一条报价时是 `null` —— **不许填 0**："没有上一次可比"和"没涨没跌"不是一回事。
   */
  private async buildMarket(db?: Db): Promise<MarketSnapshot | undefined> {
    const r = await this.q(db).query<{
      variety: string
      grade: string | null
      unit: string
      price: string
      quoted_on: string
      source_ref: string
      prev_price: string | null
    }>(
      `SELECT variety, grade, unit, price, quoted_on, source_ref, prev_price
         FROM (
           SELECT variety, grade, unit, price, quoted_on, source_ref,
                  /**
                   * ⚠️ 同一天、同一把钥匙、不同来源的两条报价都算候选"最新"，
                   *    排序**必须有稳定次键**（id），否则取哪条是不确定的、change 会配错。
                   */
                  lag(price) OVER (PARTITION BY variety, grade, unit ORDER BY quoted_on, id) AS prev_price,
                  row_number() OVER (PARTITION BY variety, grade, unit ORDER BY quoted_on DESC, id DESC) AS rn
             FROM market_prices
         ) t
        WHERE rn = 1
        ORDER BY variety, grade NULLS FIRST, unit`
    )
    if (r.rows.length === 0) return undefined
    const items: MarketItem[] = r.rows.map((row) => ({
      variety: row.variety,
      grade: row.grade,
      price: row.price,
      unit: row.unit,
      quotedOn: row.quoted_on,
      change: changeOf(row.price, row.prev_price),
      sourceRef: row.source_ref,
    }))
    // ⚠️ `asOf` 是**这批报价里最新的一天**，不是"今天" —— 今天没报价就说今天，
    //    农户会以为那是今天的价
    const latest = items.reduce((a, b) => (a.quotedOn > b.quotedOn ? a : b)).quotedOn
    return { asOf: latest, items }
  }

  /** 区域观测：只发站里明确标了 `published` 的 */
  private async buildObservations(db?: Db): Promise<RegionObservation[]> {
    const r = await this.q(db).query<{
      id: string
      region: string
      kind: RegionObservation['kind']
      subject: string
      level: RegionObservation['level']
      observed_on: string
      stages: string[] | null
      detail: string
      source_ref: string
    }>(
      `SELECT id, region, kind, subject, level, observed_on, stages, detail, source_ref
         FROM region_observations WHERE status = 'published' ORDER BY observed_on DESC LIMIT 50`
    )
    return r.rows.map((row) => ({
      id: row.id,
      region: row.region,
      kind: row.kind,
      subject: row.subject,
      level: row.level,
      observedOn: row.observed_on,
      stages: (row.stages ?? []) as RegionObservation['stages'],
      detail: row.detail,
      sourceRef: row.source_ref,
    }))
  }

  /**
   * 目标版本号。
   *
   * ⚠️ 下限是 `KB_BUNDLED_VERSION`（端上自带那份的版本）——
   *    端上只收**严格大于当前版本**的包。库里一个版本都没有时从 1 开始的话，
   *    第一个包是 v1，而手机自带的是 v2 → **端上直接拒收**，
   *    症状是"后台说发布成功了，手机上什么都没变"。
   */
  /**
   * @param kind 目前只有 `kb`
   * @param db 可选事务；排任务时跟 job 行插入同事务
   * @returns 下一个版本号 = max(库里最大版本, 端上自带 `KB_BUNDLED_VERSION`) + 1
   */
  async nextVersion(kind: PublishKind, db?: Db): Promise<number> {
    const r = await this.q(db).query<{ max: number | null }>(
      `SELECT max(version) AS max FROM content_releases WHERE kind = $1`,
      [kind]
    )
    return Math.max(r.rows[0]?.max ?? 0, KB_BUNDLED_VERSION) + 1
  }

  /** 排一次发布：写请求行。**签名不在这里做**（见文件头） */
  /**
   * @param kind `kb`
   * @param adminId 发起人 id，写进 `content_publish_jobs.requested_by`
   * @param note 发布备注（路由 trim 后为空就给 null）
   * @param db 事务；路由在同一个事务里再写一条审计
   * @returns `{jobId, targetVersion}`，路由回 202 并把它投进队列
   * @sideEffect 插 `content_publish_jobs`（status=pending）；空包直接 400，不排任务
   */
  async enqueue(
    kind: PublishKind,
    adminId: string,
    note: string | null,
    db?: Db
  ): Promise<{ jobId: string; targetVersion: number }> {
    /**
     * ⚠️ 一条都没得发就**别排**。
     *    排了的话会发出去一个空包 —— 端上会把手机上那 17 条全换掉，
     *    也就是"点一下发布，农户手机上的建议全没了"。
     */
    const probe = await this.buildPackage(db)
    if (probe.total === 0) {
      throw new ApiError('BUSINESS_RULE_VIOLATION', {
        message: '一条可发布的内容都没有',
        hint: `先录内容并提交审定；空包发出去会把农户手机上现有的建议清空。当时各段：建议 ${probe.entries.length}、政策资讯 ${probe.notices.length}、行情 ${probe.market?.items.length ?? 0}、观测 ${probe.observations.length}`,
      })
    }
    const targetVersion = await this.nextVersion(kind, db)
    const r = await this.q(db).query<{ id: string }>(
      `INSERT INTO content_publish_jobs (id, kind, status, target_version, note, requested_by)
       VALUES (gen_random_uuid(), $1, 'pending', $2, $3, $4) RETURNING id`,
      [kind, targetVersion, note, adminId]
    )
    return { jobId: r.rows[0]!.id, targetVersion }
  }

  /**
   * worker 侧：真的做发布。
   *
   * ⚠️ 失败要**先写进 job 行**再抛。只抛的话队列里看得到，但后台界面上是
   *    "点了没反应" —— 那是最难查的一种状态（运维不会想到去翻队列）。
   */
  /**
   * worker 侧真正发布一次：读库 → 守门 → 打包 → 签名 → 写 `content_releases`。
   *
   * @param jobId 队列消息 `job.data.jobId`，对应 `content_publish_jobs.id`
   * @param privateKeyB64 ed25519 私钥（PKCS#8 DER 的 base64），来自 worker 环境变量 `KB_SIGNING_KEY`
   * @param expectedPublicKey 端上烧的公钥，默认 `KB_BUNDLED_VERSION` 同源的 `KB_PUBLIC_KEY`
   * @returns `{version, entries}`；entries=-1 表示任务已被处理过（幂等重投）
   * @sideEffect 写 `content_releases` 一行并把 job 置 `ok`；失败单独一个事务置 `failed` + error
   */
  async run(
    jobId: string,
    privateKeyB64: string | null,
    /**
     * 端上认的公钥。**默认就是 App 里烧的那把** —— 参数化只为测试能自造一对密钥；
     * 生产路径永远走默认值（比错了就会"发出去但所有手机拒收"）。
     */
    expectedPublicKey: string = KB_PUBLIC_KEY
  ): Promise<{ version: number; entries: number }> {
    const job = (
      await this.pool.query<{ kind: PublishKind; target_version: number; note: string | null; requested_by: string; status: string }>(
        `SELECT kind, target_version, note, requested_by, status FROM content_publish_jobs WHERE id = $1`,
        [jobId]
      )
    ).rows[0]
    if (job === undefined) throw new Error(`发布任务不存在：${jobId}`)
    /**
     * ⚠️ **幂等**：队列会重投（worker 崩了、超时被收回）。
     *    不判状态的话同一版会被签两次 —— 第二次撞 `(kind, version)` 唯一键报错，
     *    或者更糟：重投时版本号已经前进，于是签出一个跟第一次**内容不同、版本也不同**
     *    的包，而 job 行指向的是第一次的版本。
     */
    if (job.status !== 'pending') {
      return { version: job.target_version, entries: -1 }
    }

    try {
      if (privateKeyB64 === null) {
        throw new ApiError('SERVICE_UNAVAILABLE', {
          message: '这台 worker 没配签名密钥，发不了',
          hint: '把 KB_SIGNING_KEY 配给 worker（**不是 api**），或换一台有密钥的机器跑',
        })
      }
      // ⚠️ 先确认这把密钥签出来的包手机肯收（对不上就当场失败，不留到手机上）
      assertKeyMatchesApp(privateKeyB64, expectedPublicKey)

      /**
       * ⚠️ **读库 + 写发布记录必须在同一个事务里**：
       *    分开的话，"读内容"和"写包"之间有人改了内容，签出来的包和
       *    `content_releases` 记的那一版就对不上 —— 而出事时要靠这张表复现"当时发了什么"。
       */
      return await withTx(this.pool, async (tx) => {
        const built = await this.buildPackage(tx)
        if (built.total === 0) {
          throw new ApiError('BUSINESS_RULE_VIOLATION', {
            message: '一条可发布的内容都没有',
            /**
             * ⚠️ **要报出四段各有多少**：只写"没有可发布的内容"的话，
             *    看到一个"明明库里有 17 条"却失败的任务完全查不下去
             *    （实测踩到过：全库都被别的进程临时改成草稿，而报错只有一句话）。
             */
            hint: `空包会把农户手机上的建议清空，已拒绝。当时各段：建议 ${built.entries.length}、政策资讯 ${built.notices.length}、行情 ${built.market?.items.length ?? 0}、观测 ${built.observations.length}`,
          })
        }
        /**
         * ⚠️ 守门**第三道**（表单 / 服务端写入 / 这里）。三者调的是同一份 `lintAdvice`。
         *    ⚠️ 只量**建议**那一段：政策/资讯没有期别和剂量，用建议那套规则量会误报。
         */
        const errors = lintAdvice(built.entries.map(toLintable))
        if (errors.length > 0) {
          throw new ApiError('BUSINESS_RULE_VIOLATION', { message: '守门没过，拒绝发布', hint: errors[0] ?? '' })
        }
        const env = signPackage(built, job.target_version, privateKeyB64, new Date())
        await tx.query(
          `INSERT INTO content_releases (id, kind, version, payload, sig, released_by, note)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)`,
          [job.kind, env.version, env.payload, env.sig, job.requested_by, job.note]
        )
        await tx.query(`UPDATE content_publish_jobs SET status = 'ok', finished_at = now() WHERE id = $1`, [jobId])
        return { version: env.version, entries: built.total }
      })
    } catch (e) {
      const msg = e instanceof ApiError ? `${e.message_}（${e.hint}）` : e instanceof Error ? e.message : String(e)
      /**
       * ⚠️ 失败原因**单独一个事务**写：上面那个事务已经回滚了，
       *    在它里面写的话这条记录也一起没了 —— 那就又回到"点了没反应"。
       */
      await this.pool.query(
        // ⚠️ 必须带 `AND status = 'pending'`：pg-boss 重投时若另一路已把任务置 ok，
        //    这里不带守卫会把成功翻回失败（幂等窗口）
        `UPDATE content_publish_jobs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1 AND status = 'pending'`,
        [jobId, msg]
      )
      throw e
    }
  }

  /** 发布记录。后台要能看到"谁、何时、哪一版、几条" */
  /**
   * 当前库的内容是否与**最新已发布的包**一致。
   *
   * ⚠️ 为什么要这个：录完内容 ≠ 农户能看到。必须在后台点「发布」，
   *    端上只读最新那份签名包。而页面上没有任何地方提示这件事 ——
   *    实测用户上传了两条内容，以为"保存了就是发出去了"，App 里当然看不到。
   *
   * 比的是**内容本身**（`entries / notices / market / observations`），
   * 不是签名字节：包里带 `version` 与 `generatedAt`，逐字节比每次都不一样。
   */
  async hasUnpublishedChanges(
    kind: PublishKind,
    db?: Db
  ): Promise<{
    changed: boolean
    latestVersion: number | null
    current: { entries: number; notices: number; market: number; observations: number }
  }> {
    const built = await this.buildPackage(db)
    const counts = {
      entries: built.entries.length,
      notices: built.notices.length,
      market: built.market?.items.length ?? 0,
      observations: built.observations.length,
    }
    /**
     * ⚠️ 段取舍必须跟 `signPackage` 一致：没内容的段**不写键**，
     *    否则"库里没观测"和"包里有空观测"会被判成不一样，天天误报。
     */
    const shape = (x: {
      entries: unknown
      notices: unknown[]
      market?: { asOf?: string; items: unknown[] } | undefined
      observations: unknown[]
    }): Record<string, unknown> => {
      const out: Record<string, unknown> = { entries: x.entries }
      if (x.notices.length > 0) out.notices = x.notices
      if (x.market !== undefined && x.market.items.length > 0) out.market = x.market
      if (x.observations.length > 0) out.observations = x.observations
      return out
    }

    const row = await this.q(db).query<{ version: number; payload: string }>(
      `SELECT version, payload FROM content_releases WHERE kind = $1 ORDER BY version DESC LIMIT 1`,
      [kind]
    )
    const head = row.rows[0]
    if (head === undefined) return { changed: counts.entries + counts.notices + counts.market + counts.observations > 0, latestVersion: null, current: counts }

    const published = JSON.parse(Buffer.from(head.payload, 'base64').toString('utf8')) as {
      version?: number
      generatedAt?: string
      entries: unknown
      notices?: unknown[]
      market?: { items: unknown[] }
      observations?: unknown[]
    }
    const publishedShape = shape({
      entries: published.entries,
      notices: published.notices ?? [],
      // ⚠️ 整段用原样（含 `asOf`）—— 只取 `items` 会把 `asOf` 丢掉，
      //    于是"内容完全没变"也被判成 changed（实测误报）
      market: published.market,
      observations: published.observations ?? [],
    })
    return {
      changed: stableJson(shape(built)) !== stableJson(publishedShape),
      latestVersion: head.version,
      current: counts,
    }
  }

  /** 最近一次发布（含条数） */
  /**
   * @param kind `kb`
   * @param limit 条数，默认 20（后台发布记录列表用）
   * @returns 每版一行：`version`、`note`、`released_at`、`released_by_email`，
   *   `entry_count` 是从 payload 里数出来的四段合计
   */
  async listReleases(kind: PublishKind, limit = 20): Promise<ReleaseRow[]> {
    const r = await this.pool.query<{ version: number; kind: PublishKind; note: string | null; released_at: Date; released_by_email: string; payload: string }>(
      `SELECT r.version, r.kind, r.note, r.released_at, r.payload, a.email AS released_by_email
         FROM content_releases r JOIN admin_users a ON a.id = r.released_by
        WHERE r.kind = $1 ORDER BY r.version DESC LIMIT $2`,
      [kind, limit]
    )
    return r.rows.map(({ payload, ...row }) => ({ ...row, entry_count: countEntries(payload) }))
  }

  /** 最近的发布请求（含失败原因）。⚠️ 界面要能看出"点了但没成" */
  /**
   * @param kind `kb`
   * @param limit 条数，默认 10
   * @returns 最近的发布请求，带 `status`（pending/ok/failed）与 `error` 文本，
   *   后台发布页据此显示"点点但没成"和失败原因
   */
  async listJobs(kind: PublishKind, limit = 10): Promise<PublishJob[]> {
    const r = await this.pool.query<PublishJob>(
      `SELECT j.id, j.kind, j.status, j.target_version, j.error, j.note,
              j.requested_by, a.email AS requested_by_email, j.requested_at, j.finished_at
         FROM content_publish_jobs j JOIN admin_users a ON a.id = j.requested_by
        WHERE j.kind = $1 ORDER BY j.requested_at DESC LIMIT $2`,
      [kind, limit]
    )
    return r.rows
  }

  /** 最新一版签名包。`/api/v1/kb` 用它；没发布过就 null（调用方回退到磁盘上的文件） */
  /**
   * @param kind `kb`
   * @returns 最新一版的 `{payload, sig, version}`；从没发布过返回 null，
   *   `GET /api/v1/kb` 拿到 null 时回退去读磁盘上的内置包
   */
  async latestEnvelope(kind: PublishKind): Promise<(KbEnvelope & { version: number }) | null> {
    const r = await this.pool.query<{ payload: string; sig: string; version: number }>(
      `SELECT payload, sig, version FROM content_releases WHERE kind = $1 ORDER BY version DESC LIMIT 1`,
      [kind]
    )
    const row = r.rows[0]
    return row === undefined ? null : { payload: row.payload, sig: row.sig, version: row.version }
  }
}

/** 从 base64 的包里数条目。⚠️ 数不出来回 0 是**错的** —— 那会让界面上显示"0 条"，看着像空包 */
/**
 * 这一版发出去**几条**。
 *
 * ⚠️ 数的是**四段合计**（建议 + 政策资讯 + 行情 + 观测）——
 *    只数建议的话，一个"只发了 3 条行情和 1 条政策"的版本会显示成 0 条，
 *    而运维看到"发出去 0 条"会以为发了个空包。
 */
function countEntries(payloadB64: string): number {
  const pkg = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8')) as KbPackage
  return pkg.entries.length + (pkg.notices?.length ?? 0) + (pkg.market?.items.length ?? 0) + (pkg.observations?.length ?? 0)
}
