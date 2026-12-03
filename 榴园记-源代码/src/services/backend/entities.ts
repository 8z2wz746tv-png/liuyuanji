/**
 * 台账实体：农事 / 收支 / 采收 / 任务 / 果园片区树。
 *
 * ⚠️ **写操作都返回 `duplicate` 标记** —— 后端用 `Idempotency-Key` 做幂等，
 *    重放时它会把上次的结果原样还回来。界面要据此显示
 *    「已保存」而不是「又存了一条」。
 *
 * ⚠️ **冲突（409）要带出服务器的最新版本**：后端的 `details.currentVersion` 是
 *    界面做"保留哪一份"那个选择框的依据。丢了它就只剩一句"冲突了"，
 *    农户不知道该点哪个。
 */
import { newIdempotencyKey, request, type ApiResult } from './client'

/* ── 形状。**跟后端返回的字段对齐**，不自己起名 ── */

export interface OperationDto {
  id: string
  scopeId: string
  kind: string
  customLabel: string | null
  /** `YYYY-MM-DD`。⚠️ **真实作业日**，不是创建时间 */
  occurredOn: string
  occurredTime: string | null
  note: string | null
  version: number
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

export interface LedgerEntryDto {
  id: string
  scopeId: string
  direction: 'expense' | 'income'
  category: string
  /** ⚠️ **字符串**（十进制），不是 number —— 后端为了不丢精度 */
  amount: string
  occurredOn: string
  version: number
}

export interface ScopeDto {
  id: string
  kind: string
  parentId: string | null
  label: string
  cultivar: string | null
  lat: number | null
  lon: number | null
  areaMu: string | null
  /** 备注。⚠️ 建园引导里用户填的「备注」存这里 */
  note: string | null
  plantedOn: string | null
  plantingPrecision: 'day' | 'month' | null
  traits: string[]
  reportedHealth: string | null
  archived: boolean
  version: number
}

export interface TaskDto {
  id: string
  scopeId: string
  title: string
  dueOn: string
  status: 'open' | 'done' | 'cancelled'
  completedAt: string | null
  version: number
}

export interface LedgerSummaryDto {
  scopeId: string
  expense: string
  income: string
  netRecordedCashFlow: string
  /**
   * 卖了多少公斤、卖了多少钱、**平均每公斤多少钱**。
   * ⚠️ 三个都可能是 `null` —— **"没记过成交"和"成交价是 0"是两回事**。
   *    只有"收入流水挂了对应的采收批次"才进这个计算。
   */
  soldWeightKg: string | null
  soldAmount: string | null
  avgPricePerKg: string | null
  entryCount: number
  note: string
}

/** 写操作的结果。⚠️ `duplicate` 是重放，不是新写入 */
export interface WriteResult<T> {
  entity: T
  duplicate: boolean
}

/** 冲突信息。界面拿它显示"保留哪一份" */
export interface ConflictInfo {
  entityId: string
  currentVersion: number
  expectedVersion: number
}

/** 从错误里抠冲突信息。抠不出来返回 null，**不编** */
/**
 * 从失败结果里抠出冲突信息（界面"保留哪一份"的依据）。
 *
 * @param r 任意带 details 的失败结果，来自 request 的返回
 * @returns { entityId, currentVersion, expectedVersion }；抠不出来返回 null，**不编**
 */
export function conflictOf(r: { details?: unknown }): ConflictInfo | null {
  const d = r.details as ConflictInfo | undefined
  if (!d || typeof d.entityId !== 'string' || typeof d.currentVersion !== 'number') return null
  return d
}

/**
 * 当前登录者 + 他的园子。
 *
 * ⚠️ **刷新页面后靠它拿回 farmId** —— refresh 只换 token，
 *    响应里没有 farmId。没有它，前端知道"登录有效"却不知道该读哪个园子。
 */
/**
 * @returns 当前登录者 + 他的 farmId + hasPassword + 展示信息。
 *   store/session.ts 启动时调它拿 farmId，pages/v2-mine 与 init/password 也各取一次
 */
export async function me(): Promise<
  ApiResult<{
    userId: string
    sessionId: string
    farmId: string | null
    /**
     * 这个账号**设过密码没有**。
     *
     * ⚠️ 界面靠它分两种说法：
     *    · `true`  → 「修改密码」（要填旧密码）
     *    · `false` → 「设置密码」（不用旧密码，因为刚用验证码登进来）
     *    不返回它的话，验证码登录进来的老账号会被要求填一个**不存在的旧密码**，卡死。
     */
    hasPassword: boolean
    /**
     * 展示信息。⚠️ **两项都可能为 null**（老账号没填过）——
     *    昵称缺就显示手机号兜底、头像缺就显示叶子图标，**不是报错**。
     */
    profile: { nickname: string | null; avatarMediaId: string | null }
  }>
> {
  return request<{
    userId: string
    sessionId: string
    farmId: string | null
    hasPassword: boolean
    profile: { nickname: string | null; avatarMediaId: string | null }
  }>('/me')
}

/**
 * 改昵称 / 绑头像。⚠️ **传哪个改哪个** —— 只改名字不用把头像也发一遍。
 * ⚠️ `nickname: null` 是**清空**，不是"不改"；要表达"不改"就别传这个键。
 */
/**
 * @param input 只传要改的键：nickname 为 null 是清空；avatarMediaId 来自上传后的 mediaId
 * @returns 改完的 profile；pages/v2-mine 拿它刷新界面
 */
export async function updateProfile(input: {
  nickname?: string | null
  avatarMediaId?: string
}): Promise<ApiResult<{ profile: { nickname: string | null; avatarMediaId: string | null } }>> {
  return request<{ profile: { nickname: string | null; avatarMediaId: string | null } }>('/me/profile', {
    method: 'PUT',
    body: input,
  })
}

/**
 * 改密码 / 设密码。
 *
 * ⚠️ **`currentPassword` 传 `null` 表示"忘了旧密码"** —— 后端允许，
 *    因为身份已经由验证码登录证明过了。
 *    ⚠️ 但那条路**必须先登录**（接口挂了鉴权），没登录态调不到。
 */
/**
 * @param input newPassword 新密码；currentPassword 记得旧密码就传，忘了传 null
 * @returns { changed, revokedOtherSessions }；pages/init/password 据 revoked 数提示"其他设备已退出"
 */
export async function changePassword(input: {
  newPassword: string
  /** 记得旧密码就传；忘了就传 null */
  currentPassword: string | null
}): Promise<ApiResult<{ changed: boolean; revokedOtherSessions: number }>> {
  return request<{ changed: boolean; revokedOtherSessions: number }>('/me/password', {
    method: 'PUT',
    body: { newPassword: input.newPassword, currentPassword: input.currentPassword },
  })
}

/* ── 拍照识别记录（observations） ── */

/**
 * 记一次识别。
 *
 * ⚠️ **`scopeId` 只能是 block/tree** —— 后端会校验。
 *    果实是这次识别的**产物**，不能当它的上级。
 * ⚠️ `capturedAt` 是**拍摄时间**不是上传时间（农户晚上整理白天的照片很常见）。
 * ⚠️ `status='abstained'` 时**必须给 `reason`**（库里有约束）——
 *    模型答不上来要说清为什么，空着的话界面只能显示"没结果"。
 */
export async function createObservation(input: {
  scopeId: string
  capturedAt: string
  mediaId?: string | null
  task: 'phenology_detection' | 'disease_classification' | 'manual_stage'
  source: 'device_model' | 'manual'
  modelId?: string | null
  modelVersion?: string | null
  status: 'accepted' | 'abstained'
  stage?: string | null
  confidence?: number | null
  diseaseClass?: string | null
  reason?: string | null
  supersedesObservationId?: string | null
  /**
   * 这次识别检出的果实。
   * ⚠️ **不传 = 没检出果**（整树模式常见），不是"没这个功能"。
   * ⚠️ `defects` 的 `null` 和 `[]` 是两件事（不判缺陷 / 判过没问题）——
   *    传之前别用 `?? []` 把 null 抹平。
   */
  fruits?: {
    stage?: string | null
    sizeGrade?: string | null
    diameterMm?: number | null
    defects?: string[] | null
    box: { x: number; y: number; w: number; h: number }
    confidence: number
  }[]
}): Promise<ApiResult<{ id: string; version: number; duplicate: boolean }>> {
  return request('/observations', {
    method: 'POST',
    body: input as unknown as Record<string, unknown>,
    idempotencyKey: newIdempotencyKey(),
  })
}

/**
 * 一条识别记录（后端 `observations` 的一行）。
 *
 * ⚠️ **用具名类型而不是内联对象**——
 *    映射器（`to-store-shape.ts`）也要引它，内联写两遍必然漂开。
 */
export interface ObservationDto {
  id: string
  scopeId: string
  capturedAt: string
  /**
   * ⚠️ **缩略图靠它**。没这个字段就只能显示占位图 ——
   *    后端 `list` 本来就返回了它，是这里原来漏了。
   */
  mediaId: string | null
  task: string
  source: string
  status: string
  stage: string | null
  /** ⚠️ 后端给的是字符串（NUMERIC 直传会丢精度），用之前要 Number() */
  confidence: string | null
  diseaseClass: string | null
  /**
   * 检出的果实。⚠️ **空数组 = 一颗都没检出**，不是"没查"。
   * ⚠️ `defects` 为 `null` 表示**这个识别器不判缺陷**（现在的 YOLO11n 就是这样），
   *    `[]` 才是"判过了、没看出问题"—— 两者不能混。
   */
  fruits: {
    idx: number
    stage: string | null
    sizeGrade: string | null
    diameterMm: number | null
    defects: string[] | null
    box: { x: number; y: number; w: number; h: number }
    confidence: number
  }[]
}

/** 列识别记录。⚠️ `scopeId` 不传就返回整个园子的 */
/**
 * @param scopeId 只看某个地块；不传返回整个园子的
 * @returns 识别记录数组；store/backend.ts 启动时用它回填照片列表
 */
export async function listObservations(scopeId?: string): Promise<ApiResult<ObservationDto[]>> {
  const q = scopeId === undefined ? '' : `?scopeId=${encodeURIComponent(scopeId)}`
  return request<ObservationDto[]>(`/observations${q}`)
}

/* ── 媒体上传（头像用） ── */

/**
 * 建上传会话。
 *
 * ⚠️ **字段名是 `mediaId` 不是 `id`**——
 *    后端 `createUpload` 返回 `{ mediaId, uploadUrl, expiresInSeconds }`，
 *    而调用方原来读的是 `.id` → **永远是 undefined**，
 *    表现是"点了上传没反应"（拿 undefined 去拼 URL）。
 *    ⚠️ 这类"字段名对不上"TS 是抓不到的（`as` 断言绕过了），只能靠实测。
 *
 * ⚠️ 本地模式 `uploadMode='server-relay'`（要自己 PUT 原始字节），
 *    S3 模式是 `'presigned-put'`（往 uploadUrl 直传）。
 */
export async function createUpload(input: {
  originalName: string
  mimeType: string
  byteSize: number
}): Promise<ApiResult<{ mediaId: string; uploadUrl: string; expiresInSeconds: number; uploadMode: string }>> {
  return request<{ mediaId: string; uploadUrl: string; expiresInSeconds: number; uploadMode: string }>(
    '/media/uploads',
    { method: 'POST', body: input }
  )
}

/** 上传完成后确认。服务端在这一步剥 EXIF、算哈希、落 processed */
/**
 * @param id 上传时拿到的 mediaId
 * @returns { state }；pages/v2-mine 在直传模式下不调它（PUT content 内部已调过）
 */
export async function completeMedia(id: string): Promise<ApiResult<{ state: string }>> {
  return request<{ state: string }>(`/media/${id}/complete`, { method: 'POST' })
}

/* ── 农事 ── */

export interface OperationInput {
  scopeId: string
  kind: string
  customLabel?: string | null
  occurredOn: string
  occurredTime?: string | null
  note?: string | null
  durationMinutes?: number | null
}

/**
 * @param input 农事内容（地块、类别、作业日、备注等）
 * @returns { entity, duplicate }；duplicate=true 表示这是幂等重放，界面该说"已保存"
 * @sideEffect 每次新建生成一个新的 Idempotency-Key
 */
export async function createOperation(
  input: OperationInput
): Promise<ApiResult<WriteResult<OperationDto>>> {
  const r = await request<OperationDto & { duplicate?: boolean }>('/operations', {
    method: 'POST',
    body: input as unknown as Record<string, unknown>,
    // ⚠️ 每次**新建**用一个新键。重试要用**同一个** —— 所以调用方要能传进来
    idempotencyKey: newIdempotencyKey(),
  })
  if (!r.ok) return r
  const { duplicate, ...entity } = r.data
  return { ok: true, data: { entity: entity as OperationDto, duplicate: duplicate === true } }
}

/**
 * @param params scopeId / 起止日期 / 条数上限，全可选
 * @returns { items }；store/backend.ts 启动时回填农事列表
 */
export async function listOperations(params: {
  scopeId?: string
  from?: string
  to?: string
  limit?: number
} = {}): Promise<ApiResult<{ items: OperationDto[] }>> {
  return request<{ items: OperationDto[] }>('/operations', {
    query: { scopeId: params.scopeId, from: params.from, to: params.to, limit: params.limit },
  })
}

/**
 * @param id 农事记录 id
 * @returns 单条记录；当前仓库内暂无调用点
 */
export async function getOperation(id: string): Promise<ApiResult<OperationDto>> {
  return request<OperationDto>(`/operations/${id}`)
}

/**
 * @param id 要改的记录 id
 * @param expectedVersion 客户端持有的版本号，后端据此判乐观锁冲突
 * @param input 新的农事内容
 * @returns { entity, duplicate }；冲突时返回 ok:false + ConflictInfo。当前仓库内暂无调用点
 */
export async function replaceOperation(
  id: string,
  expectedVersion: number,
  input: OperationInput
): Promise<ApiResult<WriteResult<OperationDto>>> {
  const r = await request<OperationDto & { duplicate?: boolean }>(`/operations/${id}`, {
    method: 'PUT',
    body: { ...(input as unknown as Record<string, unknown>), expectedVersion },
    idempotencyKey: newIdempotencyKey(),
  })
  if (!r.ok) return r
  const { duplicate, ...entity } = r.data
  return { ok: true, data: { entity: entity as OperationDto, duplicate: duplicate === true } }
}

/**
 * @param id 要删的记录 id
 * @param expectedVersion 乐观锁版本号
 * @returns { id, version, duplicate }；删的是软删（进回收站）。当前仓库内暂无调用点
 */
export async function deleteOperation(
  id: string,
  expectedVersion: number
): Promise<ApiResult<{ id: string; version: number; duplicate: boolean }>> {
  return request(`/operations/${id}`, {
    method: 'DELETE',
    body: { expectedVersion },
    idempotencyKey: newIdempotencyKey(),
  })
}

/**
 * @param id 回收站里那条记录的 id
 * @param expectedVersion 乐观锁版本号
 * @returns { id, version, duplicate }。当前仓库内暂无调用点
 */
export async function restoreOperation(
  id: string,
  expectedVersion: number
): Promise<ApiResult<{ id: string; version: number; duplicate: boolean }>> {
  return request(`/operations/${id}/restore`, {
    method: 'POST',
    body: { expectedVersion },
    idempotencyKey: newIdempotencyKey(),
  })
}

/* ── 收支 ── */

export interface LedgerInput {
  scopeId: string
  direction: 'expense' | 'income'
  category: string
  /** ⚠️ 十进制字符串，两位小数。**不是 number** */
  amount: string
  occurredOn: string
  note?: string | null
}

/**
 * @param input 收支内容：direction、category、amount（十进制字符串）、occurredOn
 * @returns { id, version, duplicate }。当前仓库内暂无调用点
 */
export async function createLedgerEntry(
  input: LedgerInput
): Promise<ApiResult<{ id: string; version: number; duplicate: boolean }>> {
  return request('/ledger-entries', {
    method: 'POST',
    body: input as unknown as Record<string, unknown>,
    idempotencyKey: newIdempotencyKey(),
  })
}

/**
 * @param scopeId 只看某个地块；不传是整园
 * @returns { items }。当前仓库内暂无调用点
 */
export async function listLedgerEntries(scopeId?: string): Promise<ApiResult<{ items: LedgerEntryDto[] }>> {
  return request<{ items: LedgerEntryDto[] }>('/ledger-entries', { query: { scopeId } })
}

/** 汇总。⚠️ 字段叫 `netRecordedCashFlow` **不是 profit** —— 后端算不出利润，也不冒充 */
/**
 * @param scopeId 只汇某个地块；不传是整园
 * @returns 支出/收入/净现金流与成交均价等。当前仓库内暂无调用点
 */
export async function ledgerSummary(scopeId?: string): Promise<ApiResult<LedgerSummaryDto>> {
  return request<LedgerSummaryDto>('/ledger-summary', { query: { scopeId } })
}

/* ── 果园 / 片区 / 树 ── */

/**
 * @param params kind 筛层级（block/tree），parentId 筛下级
 * @returns { items }；store/backend.ts 启动时用它拉园区/片区/树
 */
export async function listScopes(params: { kind?: string; parentId?: string } = {}): Promise<ApiResult<{ items: ScopeDto[] }>> {
  return request<{ items: ScopeDto[] }>('/scopes', { query: { kind: params.kind, parentId: params.parentId } })
}

/**
 * @param input kind 只能是 block/tree，parentId 指上级，其余名字/品种/坐标/词条可选
 *   ⚠️ 上级必须是 block（后端校验），来自 pages/v2-tree-create 与 v2-orchard 的建树/建片区
 * @returns { id, version, duplicate }；store/tree-actions.ts 拿 id 补进本地树列表
 */
export async function createScope(input: {
  kind: 'block' | 'tree'
  parentId: string
  label: string
  cultivar?: string | null
  lat?: number | null
  lon?: number | null
  areaMu?: string | null
  plantedOn?: string | null
  plantingPrecision?: 'day' | 'month' | null
  traits?: string[]
  reportedHealth?: 'normal' | 'needs_attention' | 'unknown' | null
}): Promise<ApiResult<{ id: string; version: number; duplicate: boolean }>> {
  return request('/scopes', {
    method: 'POST',
    body: input as unknown as Record<string, unknown>,
    idempotencyKey: newIdempotencyKey(),
  })
}

/**
 * 改一个地块。
 *
 * ⚠️ **建园引导用它** —— 用户在新手引导里填的名字/备注/坐标，
 *    写回那个自动建好的根 plot。
 * ⚠️ **不传的字段不会被改**（后端只改传了的）——
 *    所以"只改名字"不会把坐标抹掉。
 */
export async function updateScope(
  id: string,
  expectedVersion: number,
  input: {
    label?: string
    cultivar?: string | null
    note?: string | null
    lat?: number | null
    lon?: number | null
    areaMu?: string | null
    /** 树的描述词条（≤12 条、每条 ≤40 字）。⚠️ 只有树能写（后端 DB 有 CHECK） */
    traits?: string[]
    /** 树的健康状态。⚠️ 后端词表：normal / needs_attention / unknown */
    reportedHealth?: 'normal' | 'needs_attention' | 'unknown' | null
  }
): Promise<ApiResult<{ id: string; version: number; duplicate: boolean }>> {
  return request(`/scopes/${id}`, {
    method: 'PUT',
    body: { ...(input as unknown as Record<string, unknown>), expectedVersion },
    idempotencyKey: newIdempotencyKey(),
  })
}

/* ── 任务 ── */

/**
 * @param status 按状态筛（open/done/cancelled），不传是全部
 * @returns { items }。当前仓库内暂无调用点
 */
export async function listTasks(status?: string): Promise<ApiResult<{ items: TaskDto[] }>> {
  return request<{ items: TaskDto[] }>('/tasks', { query: { status } })
}

/**
 * @param input scopeId、标题、截止日、备注
 * @returns { id, version, duplicate }。当前仓库内暂无调用点
 */
export async function createTask(input: {
  scopeId: string
  title: string
  dueOn: string
  note?: string | null
}): Promise<ApiResult<{ id: string; version: number; duplicate: boolean }>> {
  return request('/tasks', {
    method: 'POST',
    body: input as unknown as Record<string, unknown>,
    idempotencyKey: newIdempotencyKey(),
  })
}

/** ⚠️ 改状态**只能走这个**（后端 Schema 里没有 completedAt，客户端传会被拒） */
/**
 * @param id 任务 id
 * @param expectedVersion 乐观锁版本号
 * @param status 目标状态（open/done/cancelled）；后端不接受客户端直接写 completedAt
 * @returns { id, version, duplicate }。当前仓库内暂无调用点
 */
export async function setTaskStatus(
  id: string,
  expectedVersion: number,
  status: 'open' | 'done' | 'cancelled'
): Promise<ApiResult<{ id: string; version: number; duplicate: boolean }>> {
  return request(`/tasks/${id}/status`, {
    method: 'POST',
    body: { expectedVersion, status },
    idempotencyKey: newIdempotencyKey(),
  })
}

/* ── 回收站 ── */

export interface TrashItemDto {
  entity: string
  id: string
  label: string
  deletedAt: string
  version: number
  daysLeft: number
}

/**
 * @returns { items }，每条带 daysLeft（还剩几天可恢复）。当前仓库内暂无调用点
 */
export async function listTrash(): Promise<ApiResult<{ items: TrashItemDto[] }>> {
  return request<{ items: TrashItemDto[] }>('/trash')
}

/* ── 识别（服务端推理） ── */

/** 后端的识别结论。**失败也是正常返回**（`ok:false` + 错误码），不是接口错误 */
export type VisionOutcomeDto =
  | {
      ok: true
      /** 整树模式的期别；近景（病害）模式是 `null` —— 分类器不知道期别 */
      stage: string | null
      confidence: number
      /** 检测框数（NMS 后）。近景模式恒 0 */
      boxes: number
      /**
       * 逐框位置（**原图归一化 0~1**，服务端已把 letterbox 的灰边和缩放折算掉）。
       *
       * ⚠️ 老后端不返回这个字段 → 这里声明成可选，取用方一律 `?? []`。
       * ⚠️ 它只用来画框，**不是果子明细**：别拿它造 `fruits`。
       */
      detections?: {
        box: { x: number; y: number; w: number; h: number }
        score: number
        stage: string | null
      }[]
      /** 近景的病害结论：`[]` 判过没病；非空 = 具体病害 */
      defects: string[]
      /** 出这条结论的模型（由服务端报，不是前端猜的） */
      model: { id: string; version: string }
    }
  | { ok: false; code: string }

/**
 * 跑一次识别。
 *
 * ⚠️ 传的是 **mediaId**，不是图片字节：照片已经在 `media` 表里了，
 *    再传一遍既浪费流量、又可能出现"识别的图跟存的图不是一张"。
 * ⚠️ 模型在**服务端**跑（不是端上）—— 没网就不能识别，这是有意的取舍。
 */
/**
 * 服务端跑一次识别（模型在后端，不在端上）。
 *
 * @param input mediaId（照片已在 media 表里，不重传字节）+ mode（tree/close）
 * @returns 成功 { ok:true, stage, confidence, boxes, defects, model }；
 *   识别失败也是正常返回 { ok:false, code }。vision/server.ts 调它当兜底
 */
export async function identifyImage(input: {
  mediaId: string
  mode: 'tree' | 'close'
}): Promise<ApiResult<VisionOutcomeDto>> {
  return request<VisionOutcomeDto>('/vision/identify', { method: 'POST', body: input })
}
