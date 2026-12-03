/**
 * 后台 API 客户端。
 *
 * ⚠️ **地址用相对路径 `/api/...`**：
 *    · 开发时 Vite 代理转给后端（见 vite.config.ts）
 *    · 生产时 nginx 反代（跟主应用同一套）
 *    这样**代码里没有一处写死后端地址** —— 换环境不用重新构建。
 *
 * ⚠️ **失败返回 `{ ok: false, ... }`，不抛异常**（跟主应用 `client.ts` 同一口径）：
 *    调用方不需要 try/catch，漏一个 catch 就是一次白屏。
 */
// 后台唯一的网络出口：所有视图/组件都经这里的函数访问后端，没有一处自己 fetch()。

export interface AdminInfo {
  id: string
  email: string
  displayName: string
  role: string
}

export interface ContentRow {
  id: string
  /** 发布包里的条目 id（内置那 17 条是可读的稳定串） */
  kb_id: string
  kind: 'advice' | 'policy' | 'article'
  title: string
  body: string
  /** ⚠️ **数组**：一条建议可以跨期别（端上按 `stages.includes(当前期别)` 取） */
  stages: string[] | null
  region: string | null
  dosage: string | null
  review: string | null
  review_org: string | null
  reviewed_at: string | null
  superseded_by: string | null
  source_ref: string
  source_date: string
  source_type: 'institute' | 'paper' | 'manual' | 'expert' | null
  /** 指向来源库里的哪一条（可空：老数据只有快照三字段） */
  source_id: string | null
  /* ── 政策 / 资讯专用 ── */
  summary: string | null
  tag: string | null
  /** ⚠️ DATE 列按字符串回来（YYYY-MM-DD），不是 ISO 时刻 */
  published_on: string | null
  advice_kind: 'operation' | 'warning' | 'input' | null
  status: 'draft' | 'unreviewed' | 'expert_approved' | 'deprecated'
  /** ⚠️ `null` = **系统导入**（内置那 17 条），不是"不知道谁建的" */
  created_by: string | null
  updated_at: string
}

export interface ReleaseRow {
  version: number
  /** ⚠️ 发布记录只有一种 kind：`'kb'`（整包）。它不是内容类型，别写成 ContentRow['kind'] */
  kind: 'kb'
  note: string | null
  released_at: string
  released_by_email: string
  entry_count: number
}

export interface PublishJob {
  id: string
  /** ⚠️ 发布记录只有一种 kind：`'kb'`（整包）。它不是内容类型，别写成 ContentRow['kind'] */
  kind: 'kb'
  status: 'pending' | 'ok' | 'failed'
  target_version: number
  /** ⚠️ 失败原因。空了的话界面只能说"点了没反应" */
  error: string | null
  note: string | null
  requested_by_email: string
  requested_at: string
  finished_at: string | null
}

export type Failure = { ok: false; code: string; message: string; hint: string; fieldErrors?: string[] }

/** 内容的三种类型。⚠️ 唯一出处是 ContentRow 的 kind（后端同样口径）——别处别再写死 */
export type ContentKind = ContentRow['kind']
export type Result<T> = { ok: true; data: T } | Failure

/**
 * token 存哪儿。
 *
 * ⚠️ 之前只存内存，每刷一次页面就要重新登录（用户反馈）。"内存比 storage 安全"
 *    这个说法站不住：页面里一有 XSS 就能直接用内存里这个 token 发请求。
 *    真正防 XSS 是 httpOnly cookie（要改后端），不是把 token 藏内存。
 * 选 sessionStorage：刷新还在 / 关标签页就没 / 不跨标签页共享。
 * 另记过期时间（2 小时），过期直接当没有，不去撞 401。
 */
const TOKEN_KEY = 'shiliu.admin.token'
const EXP_KEY = 'shiliu.admin.tokenExp'

let token: string | null = null

function readStorage(): { token: string | null; exp: number } {
  try {
    const t = sessionStorage.getItem(TOKEN_KEY)
    const e = Number(sessionStorage.getItem(EXP_KEY) ?? '0')
    return { token: t === '' ? null : t, exp: e }
  } catch {
    // ⚠️ 隐私模式/被禁用时 sessionStorage 会抛 —— 退化成"内存里 2 小时"
    return { token: null, exp: 0 }
  }
}

/**
 * 记下/清掉登录 token。
 * @param t 来自 LoginView（登录成功后的 token）或 App.vue（401、退出登录时传 null）
 * @sideEffect 写 sessionStorage 两个键，并改模块内 token 变量；存不进去时只留在内存
 */
export function setToken(t: string | null): void {
  token = t
  try {
    if (t === null) {
      sessionStorage.removeItem(TOKEN_KEY)
      sessionStorage.removeItem(EXP_KEY)
      return
    }
    sessionStorage.setItem(TOKEN_KEY, t)
    // 2 小时有效期（跟后端签发的一致），留 1 分钟余量
    sessionStorage.setItem(EXP_KEY, String(Date.now() + 2 * 60 * 60 * 1000 - 60_000))
  } catch {
    /* 存不进去就只活在这个标签页的内存里 */
  }
}

/**
 * 有没有可用 token。
 * ⚠️ 启动时从 sessionStorage 恢复一次，并丢掉过期的 —— 这样刷新页面不会掉登录态。
 *
 * @returns true = App.vue 才去打 me() 校验并进入模块页；false = 直接渲染登录页
 * @sideEffect 过期时顺手 setToken(null) 清掉本地凭据
 */
export function hasToken(): boolean {
  if (token === null) {
    const s = readStorage()
    if (s.token !== null && s.exp > Date.now()) token = s.token
  }
  if (token !== null) {
    const s = readStorage()
    if (s.exp !== 0 && s.exp <= Date.now()) {
      setToken(null)
      return false
    }
  }
  return token !== null
}

/** ⚠️ 后端返回的信封形状（`{ ok, data }` / `{ ok:false, code, message, hint }`） */
interface Envelope {
  ok?: boolean
  data?: unknown
  code?: string
  message?: string
  hint?: string
  details?: { fieldErrors?: { path: string; message: string }[] }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<Result<T>> {
  let res: Response
  try {
    res = await fetch(path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch {
    // ⚠️ **没连上**跟"后端说不行"要分开。混成一个的话只能显示"出错了"
    return { ok: false, code: 'UNREACHABLE', message: '连不上后端', hint: '确认后端起来了，然后重试' }
  }

  let env: Envelope
  try {
    env = (await res.json()) as Envelope
  } catch {
    // ⚠️ 200 但读不懂 —— 不能当成功（AC 里那条"不许用 HTTP 200 冒充完成"）
    return { ok: false, code: 'BAD_RESPONSE', message: '后端返回了读不懂的内容', hint: '这是程序问题' }
  }

  /**
   * ⚠️ 401 = 登录态没了（token 过期/被停用/服务端重启换了密钥）。
   *    这里统一清掉本地 token：否则界面还以"已登录"渲染，但每个请求都失败，
   *    用户只能看到一个一个"出错了"，不知道该重新登录。
   */
  if (res.status === 401) setToken(null)

  if (env.ok === true) return { ok: true, data: env.data as T }

  // ⚠️ 把 fieldErrors 摊平成数组 —— 守门会一次报好几条，只显示第一条会让人来回改
  const fieldErrors = (env.details?.fieldErrors ?? []).map((f) => f.message)
  return {
    ok: false,
    code: env.code ?? 'INTERNAL',
    message: env.message ?? '出错了',
    hint: env.hint ?? '稍后再试',
    fieldErrors,
  }
}

/* ── 认证 ── */

/**
 * 管理员登录。
 * @param email 来自 LoginView 表单，已 trim
 * @param password 来自 LoginView 表单，原样送后端（不 trim，空格可能是密码的一部分）
 * @returns 成功给 {token, admin}；LoginView 拿 token 调 setToken 再进页面
 */
export async function login(email: string, password: string): Promise<Result<{ token: string; admin: AdminInfo }>> {
  return request('POST', '/api/v1/admin/login', { email, password })
}

/**
 * 校验当前 token 是谁。
 * @returns App.vue 启动时用它确认登录态还在，并拿 displayName 显示在顶栏
 */
export async function me(): Promise<Result<AdminInfo>> {
  return request('GET', '/api/v1/admin/me')
}

/* ── 内容 ── */

/**
 * 读一类内容的全部条目（含草稿）。
 * @param kind 来自 ContentView 的 props.kind（advice/policy/article 三选一）
 * @returns 列表给 ContentView 的表格，每行一个 ContentRow
 */
export async function listContent(kind: ContentRow['kind']): Promise<Result<{ items: ContentRow[] }>> {
  return request('GET', `/api/v1/admin/content?kind=${kind}`)
}

export interface ContentPayload {
  kind: ContentKind
  title: string
  body: string
  stages: string[] | null
  region: string | null
  dosage?: string | null
  sourceRef: string
  sourceDate: string
  sourceType: ContentRow['source_type']
  adviceKind?: ContentRow['advice_kind']
  sourceId?: string | null
  summary?: string | null
  tag?: string | null
  publishedOn?: string | null
}

/* ── 来源库 / 行情 / 区域观测 / 管理员 / 台账 / 操作日志 ──
   ⚠️ 日期字段都是 `YYYY-MM-DD` 字符串（后端把 DATE 按字符串发，见 backend/src/plugins/db.ts） */

export interface SourceRow {
  id: string
  ref: string
  source_type: ContentRow['source_type']
  ref_date: string
  org: string | null
  note: string | null
  created_at: string
  updated_at: string
  /** 有几条内容引用了它。⚠️ 算出来的，不是存的一列 */
  used_by: number
}

export interface PriceRow {
  id: string
  variety: string
  grade: string | null
  /** ⚠️ 十进制字符串（金额不用浮点） */
  price: string
  unit: string
  quoted_on: string
  source_ref: string
  source_date: string
  note: string | null
  created_at: string
  /** 同品种+等级+单位的上一条报价。没有就 null */
  prev_price: string | null
  prev_on: string | null
}

export interface ObservationRow {
  id: string
  region: string
  kind: 'pest' | 'disease' | 'phenology' | 'weather_damage'
  subject: string
  level: 'low' | 'medium' | 'high'
  observed_on: string
  stages: string[] | null
  detail: string
  source_ref: string
  source_date: string
  status: 'draft' | 'published' | 'archived'
  created_at: string
  updated_at: string
}

export interface AdminAccountRow {
  id: string
  email: string
  display_name: string
  role: string
  status: 'active' | 'disabled'
  created_at: string
  password_updated_at: string | null
  /** 这个账号做过多少次写操作（审计里数出来的） */
  actions: number
}

export interface AuditRow {
  id: number
  actor_email: string
  action: string
  entity: string
  entity_id: string | null
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  note: string | null
  at: string
}

export interface FarmerLedgerRow {
  user_id: string
  /** ⚠️ **不是手机号**：HMAC 的前 8 位，不可逆 */
  phone_tag: string
  nickname: string | null
  created_at: string
  operations: number
  harvest_kg: string
  last_activity: string | null
}

export interface FarmLedgerRow {
  farm_id: string
  owner_tag: string
  created_at: string
  blocks: number
  trees: number
  operations: number
  harvests: number
  net_amount: string
  /** 卖出去的平均价（元/公斤）。⚠️ null = 没有任何一笔收入挂过采收批次，不是 0 */
  avg_price_per_kg: string | null
  media: number
}

export interface LedgerSummary {
  farmers: number
  active_last_7d: number
  farms: number
  blocks: number
  trees: number
  operations: number
  harvest_kg: string
}

/**
 * 新建内容，一律落成草稿。
 * @param p 来自 ContentView 的表单（camelCase）；后端负责转成 content 表列
 * @returns 新条目 id，调用方刷新列表
 */
export async function createContent(p: ContentPayload): Promise<Result<{ id: string }>> {
  return request('POST', '/api/v1/admin/content', p)
}

/**
 * 改一条已有内容（改完可能退回草稿，由后端判定）。
 * @param id 来自 ContentView 表格里选中那一行的 row.id
 * @param p 来自 ContentView 表单，字段同 createContent
 * @returns 被改的 id，调用方刷新列表
 */
export async function updateContent(id: string, p: ContentPayload): Promise<Result<{ id: string }>> {
  return request('PUT', `/api/v1/admin/content/${id}`, p)
}

/**
 * 提交待审定（draft → unreviewed）。
 * @param id 来自 ContentView 行上的「提交」按钮
 * @returns 被提交的 id
 */
export async function submitContent(id: string): Promise<Result<{ id: string }>> {
  return request('POST', `/api/v1/admin/content/${id}/submit`, {})
}

/**
 * 审定。⚠️ **剂量在这里给**：数据库约束是"剂量非空 ⇒ 必须已审定"，
 * 而新建/改名一律落成草稿，所以剂量只可能由审定这一步带进来。
 */
/** 审定。⚠️ **审定人和单位都必填** —— 发布包里是 `{by, org, date}`，缺 org 发不出去 */
export async function reviewContent(
  id: string,
  reviewer: string,
  reviewOrg: string,
  dosage?: string
): Promise<Result<{ id: string }>> {
  return request('POST', `/api/v1/admin/content/${id}/review`, dosage ? { reviewer, reviewOrg, dosage } : { reviewer, reviewOrg })
}

/**
 * 作废一条内容并指向替代者。
 * @param id 要作废的行 id，来自 ContentView
 * @param supersededBy 替代者的 content id，来自 ContentView 里选的另一条
 * @returns 被作废的 id；写进 content.superseded_by
 */
export async function deprecateContent(id: string, supersededBy: string): Promise<Result<{ id: string }>> {
  return request('POST', `/api/v1/admin/content/${id}/deprecate`, { supersededBy })
}

/* ── 发布 ──
   ⚠️ `POST /publish` 返回的是「已排队」不是「已发布」：签名在 worker 里做。
   所以这里叫 `publishContent` 而不是 `release()` 之类听起来已经完成的词 */

/**
 * 发布包的类别。⚠️ **只有一种**：一份包装着建议 + 政策资讯 + 行情 + 观测
 *    （后端 `PublishKind = 'kb'`）。留这个参数是给以后真出现"另一份包"的余地。
 */
export type PublishKind = 'kb'

/**
 * 读已发布的历史版本。
 * @param kind PublishPanel 固定传 'kb'
 * @returns 版本行给发布面板的「历史」表
 */
export async function listReleases(kind: PublishKind): Promise<Result<{ items: ReleaseRow[] }>> {
  return request('GET', `/api/v1/admin/releases?kind=${kind}`)
}

/**
 * 读发布任务队列（排队中/成功/失败）。
 * @param kind PublishPanel 固定传 'kb'
 * @returns 任务行给发布面板的「任务」表；失败原因在 error 字段
 */
export async function listPublishJobs(kind: PublishKind): Promise<Result<{ items: PublishJob[] }>> {
  return request('GET', `/api/v1/admin/publish-jobs?kind=${kind}`)
}

/** 「改了但还没发布」的状态。⚠️ 录完≠发出去：端上只读最新那份签名包 */
export interface PublishStatus {
  changed: boolean
  latestVersion: number | null
  current: { entries: number; notices: number; market: number; observations: number }
}

/**
 * 问「有没有改了还没发的」。
 * @returns UnpublishedBar 用它决定是否显示那条提醒条；PublishPanel 用它的 current 显示各类条目数
 */
export async function publishStatus(): Promise<Result<PublishStatus>> {
  return request('GET', '/api/v1/admin/publish-status?kind=kb')
}

/**
 * 触发打一个发布包（排进 worker，不是当场发完）。
 * @param kind PublishPanel 固定传 'kb'
 * @param note 发布备注，来自面板输入框，空串调用方先转成 null
 * @returns jobId + 目标版本号，面板随后轮询 listPublishJobs 看进度
 */
export async function publishContent(
  kind: PublishKind,
  note: string | null
): Promise<Result<{ jobId: string; targetVersion: number }>> {
  return request('POST', '/api/v1/admin/publish', { kind, note })
}

/* ── 来源库 ── */

export interface SourcePayload {
  ref: string
  sourceType: SourceRow['source_type']
  refDate: string
  org?: string | null
  note?: string | null
}

/** @returns 来源库全部条目，给 SourcesView 的表格与 ContentView 里挑来源的候选 */
export async function listSources(): Promise<Result<{ items: SourceRow[] }>> {
  return request('GET', '/api/v1/admin/sources')
}
/** @param p 来自 SourcesView 表单（ref/type/date/org/note），落 source 表
 *  @returns 新来源 id，调用方刷新列表 */
export async function createSource(p: SourcePayload): Promise<Result<{ id: string }>> {
  return request('POST', '/api/v1/admin/sources', p)
}
/** @param id SourcesView 里点「改」那一行的 row.id
 *  @param p 同 createSource；@returns 被改的 id */
export async function updateSource(id: string, p: SourcePayload): Promise<Result<{ id: string }>> {
  return request('PUT', `/api/v1/admin/sources/${id}`, p)
}
/** 删来源。@param id 来自 SourcesView 行上的「删」（被内容引用时后端会拒，hint 里说原因） */
export async function deleteSource(id: string): Promise<Result<{ id: string }>> {
  return request('DELETE', `/api/v1/admin/sources/${id}`)
}

/* ── 行情 ── */

export interface PricePayload {
  variety: string
  grade?: string | null
  price: string
  unit: string
  quotedOn: string
  sourceRef: string
  sourceDate: string
  note?: string | null
}

/** @returns 全部报价，给 MarketView 表格；prev_price/prev_on 是同品种上一条，用来显示涨跌 */
export async function listPrices(): Promise<Result<{ items: PriceRow[] }>> {
  return request('GET', '/api/v1/admin/prices')
}
/** @param p 来自 MarketView 表单（camelCase），落 market_price 表；@returns 新 id */
export async function createPrice(p: PricePayload): Promise<Result<{ id: string }>> {
  return request('POST', '/api/v1/admin/prices', p)
}
/** @param id MarketView 里编辑中的 row.id；@param p 同 createPrice */
export async function updatePrice(id: string, p: PricePayload): Promise<Result<{ id: string }>> {
  return request('PUT', `/api/v1/admin/prices/${id}`, p)
}
/** @param id 来自 MarketView 行上的「删」 */
export async function deletePrice(id: string): Promise<Result<{ id: string }>> {
  return request('DELETE', `/api/v1/admin/prices/${id}`)
}

/* ── 区域观测 ── */

export interface ObservationPayload {
  region: string
  kind: ObservationRow['kind']
  subject: string
  level: ObservationRow['level']
  observedOn: string
  stages?: string[] | null
  detail: string
  sourceRef: string
  sourceDate: string
}

/** @returns 全部区域观测（含草稿），给 ObservationsView 表格 */
export async function listObservations(): Promise<Result<{ items: ObservationRow[] }>> {
  return request('GET', '/api/v1/admin/observations')
}
/** @param p 来自 ObservationsView 的 form；@returns 新观测 id */
export async function createObservation(p: ObservationPayload): Promise<Result<{ id: string }>> {
  return request('POST', '/api/v1/admin/observations', p)
}
/** @param id ObservationsView 里编辑中的 row.id；@param p 同 createObservation */
export async function updateObservation(id: string, p: ObservationPayload): Promise<Result<{ id: string }>> {
  return request('PUT', `/api/v1/admin/observations/${id}`, p)
}
/** 改观测的发布状态。@param id 来自 ObservationsView 行；@param status 只有标成 published 才会进发布包 */
export async function setObservationStatus(id: string, status: ObservationRow['status']): Promise<Result<{ id: string }>> {
  return request('POST', `/api/v1/admin/observations/${id}/status`, { status })
}
/** @param id 来自 ObservationsView 行上的「删」 */
export async function deleteObservation(id: string): Promise<Result<{ id: string }>> {
  return request('DELETE', `/api/v1/admin/observations/${id}`)
}

/* ── 管理员账号 ── */

/** @returns 全部管理员账号，给 AdminsView 表格；actions 是审计里数出来的写操作次数 */
export async function listAdmins(): Promise<Result<{ items: AdminAccountRow[] }>> {
  return request('GET', '/api/v1/admin/admins')
}
/** 停用/启用账号。@param id 来自 AdminsView 行；@param status 目标状态 active / disabled */
export async function setAdminStatus(id: string, status: AdminAccountRow['status']): Promise<Result<{ id: string }>> {
  return request('POST', `/api/v1/admin/admins/${id}/status`, { status })
}
/** 改显示名。@param id AdminsView 行 id；@param displayName 来自行内编辑框，已 trim */
export async function renameAdmin(id: string, displayName: string): Promise<Result<{ id: string }>> {
  return request('PUT', `/api/v1/admin/admins/${id}/name`, { displayName })
}
/** ⚠️ 路径里没有 id：**只能改自己的密码** */
/** 改自己的密码。@param current 当前密码；@param next 新密码，都来自 AdminsView 的改密表单 */
export async function changeOwnPassword(current: string, next: string): Promise<Result<{ id: string }>> {
  return request('POST', '/api/v1/admin/me/password', { current, next })
}

/* ── 农户与园区台账（只读） ── */

/**
 * 读农户与园区台账（只读）。
 * @returns {summary, farmers, farms} 三块：顶部汇总条、农户表、园区表，全给 FarmersView
 */
export async function listLedger(): Promise<
  Result<{ summary: LedgerSummary; farmers: FarmerLedgerRow[]; farms: FarmLedgerRow[] }>
> {
  return request('GET', '/api/v1/admin/farmers')
}

/* ── 操作日志 ── */

/**
 * 读操作日志。
 * @param q 筛选条件，来自 AuditView 的三个输入框；空串会被丢掉不进查询串
 *   entity=表名，entityId=某条记录的 id，actorEmail=谁干的
 * @returns 按时间倒序的改动记录，before/after 是改前改后的整行快照
 */
export async function listAudit(q: { entity?: string; entityId?: string; actorEmail?: string } = {}): Promise<
  Result<{ items: AuditRow[] }>
> {
  const qs = new URLSearchParams()
  if (q.entity !== undefined && q.entity !== '') qs.set('entity', q.entity)
  if (q.entityId !== undefined && q.entityId !== '') qs.set('entityId', q.entityId)
  if (q.actorEmail !== undefined && q.actorEmail !== '') qs.set('actorEmail', q.actorEmail)
  const tail = qs.toString()
  return request('GET', `/api/v1/admin/audit${tail === '' ? '' : `?${tail}`}`)
}

