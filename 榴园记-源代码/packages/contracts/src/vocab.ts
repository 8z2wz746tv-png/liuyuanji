/**
 * 业务词表。**唯一出处**（规格 02 表头 + 07 §不可变规则 7）。
 *
 * ⚠️ **为什么单独一个文件**：这些枚举同时出现在
 *    ① 数据库 CHECK 约束 ② TypeBox 运行时 Schema ③ 生成的 OpenAPI ④ 客户端类型。
 *    抄成四份的后果是**漂移** —— 加了新枚举值，某一层不认，
 *    表现是"接口说参数合法、数据库拒绝"这种最难查的错。
 *
 * ⚠️ 每个词表都是 `as const` 数组，**派生类型从数组来**，不反向写两遍。
 *    `typeof X[number]` 保证"数组加一个值，类型自动跟着加"。
 */

/* ── 作用域层级（规格 02 §2.1） ── */
export const SCOPE_KINDS = ['plot', 'block', 'tree', 'fruit'] as const
export type ScopeKind = (typeof SCOPE_KINDS)[number]

/** 可以挂业务记录的层级。**fruit 不在内** —— 果实只由 observation 事务创建 */
export const RECORDABLE_SCOPE_KINDS = ['plot', 'block', 'tree'] as const

/* ── 农事类型（规格 02 §2.2） ── */
/**
 * 农事类型。落到 `operations.kind` 列（库里有 CHECK 白名单）。
 * 前端记录页的选项卡、后端 schema 的 enum 都从这里取。
 */
export const OPERATION_KINDS = [
  'irrigation',
  'fertilize',
  'spray',
  'prune',
  'thin_fruit',
  'bag',
  'weed',
  'harvest_prep',
  'other',
] as const
export type OperationKind = (typeof OPERATION_KINDS)[number]

/** 只有 `other` 允许带自定义名。其余必须 customLabel 为空（AC14 验） */
export const OPERATION_KIND_WITH_CUSTOM: OperationKind = 'other'

/** 自定义农事名长度上限（规格 02：custom_label ≤ 12） */
export const CUSTOM_LABEL_MAX = 12

/* ── 收支（规格 02 §2.2） ── */
/** 收支方向。落到 `ledger_entries.direction`；金额正负不由符号表达，由它表达 */
export const LEDGER_DIRECTIONS = ['expense', 'income'] as const
export type LedgerDirection = (typeof LEDGER_DIRECTIONS)[number]

/** 收支分类。落到 `ledger_entries.category`。前端"记一笔"的分类选择器直接用这个数组 */
export const LEDGER_CATEGORIES = [
  'material',
  'labor',
  'machine',
  'irrigation',
  'transport',
  'sales',
  'subsidy',
  'other',
] as const
export type LedgerCategory = (typeof LEDGER_CATEGORIES)[number]

/* ── 任务状态 ── */
/** 任务状态。落到 `tasks.status`；改状态只能走 `POST /api/v1/tasks/:id/status` */
export const TASK_STATUSES = ['open', 'done', 'cancelled'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

/* ── 树况（用户自报，**不是模型结论**） ── */
export const REPORTED_HEALTH = ['normal', 'needs_attention', 'unknown'] as const
export type ReportedHealth = (typeof REPORTED_HEALTH)[number]

/* ── 种植精度。month = 只知道哪个月，不许展示成"1 日确切种植"（AC16） ── */
/** 种植精度。落到 `scopes.planting_precision`，与 `planted_on` 一起决定界面怎么措辞 */
export const PLANTING_PRECISIONS = ['day', 'month'] as const
export type PlantingPrecision = (typeof PLANTING_PRECISIONS)[number]

/* ── 媒体状态机 ── */
/**
 * 媒体状态。
 *
 * ⚠️ **原来只有 3 个值，少了 `rejected` 和 `deleted`** ——
 *    而数据库的 CHECK 是 5 个。少的那两个正是"上传失败"和"已删除"，
 *    客户端的类型里没有它们，就写不出"这张照片没传成，原因是…"的界面。
 *
 *    词表跟数据库 CHECK 必须一致，这是**同一件事的两处表述**，
 *    不一致就是静默的类型谎言。
 */
export const MEDIA_STATES = ['awaiting_upload', 'processing', 'ready', 'rejected', 'deleted'] as const
export type MediaState = (typeof MEDIA_STATES)[number]

/** 可以挂媒体的实体（规格 02 §2.2 record_media） */
export const RECORD_MEDIA_ENTITY_TYPES = [
  'operation',
  'ledger_entry',
  'harvest',
  'task',
  'observation',
] as const
export type RecordMediaEntityType = (typeof RECORD_MEDIA_ENTITY_TYPES)[number]

/* ── 识别来源。**端侧推理，没有云端** ── */
export const OBSERVATION_TASKS = [
  'phenology_detection',
  'disease_classification',
  'manual_stage',
] as const
export type ObservationTask = (typeof OBSERVATION_TASKS)[number]

/* ── 观测（识别/人工判断）。
   ⚠️ 阶段词表**唯一出处在这里**。前端 `src/domain/models.ts` 另有一份
      `PHENOLOGY_CLASSES` —— 那份是**模型输出顺序**（张量下标），
      这里的顺序**也保持一致**，但语义不同：这里说的是"允许写入的值"。 ── */
export const PHENOLOGY_STAGES = ['squaring', 'flowering', 'fruit_set', 'fruit_growth', 'ripe'] as const
export type PhenologyStage = (typeof PHENOLOGY_STAGES)[number]

export const OBSERVATION_STATUSES = ['accepted', 'abstained'] as const
export type ObservationStatus = (typeof OBSERVATION_STATUSES)[number]

/** ⚠️ `device_model` 是**设备自报**的结果，不是服务器验证过的模型准确率 */
export const OBSERVATION_SOURCES = ['device_model', 'manual'] as const
export type ObservationSource = (typeof OBSERVATION_SOURCES)[number]

/* ── 账号状态 ── */
export const USER_STATUSES = ['active', 'deletion_pending'] as const
export type UserStatus = (typeof USER_STATUSES)[number]

/* ── 客户端平台。**不是授权依据**，只影响 refresh 的传递方式（cookie vs body） ── */
export const CLIENT_PLATFORMS = ['h5', 'app'] as const
export type ClientPlatform = (typeof CLIENT_PLATFORMS)[number]

/* ── 删除/归档 ── */
export const KB_RELEASE_STATUSES = ['published', 'retracted'] as const
export const ARTICLE_KINDS = ['article', 'policy'] as const
