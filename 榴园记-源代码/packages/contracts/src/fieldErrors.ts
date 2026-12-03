/**
 * Ajv 校验错误 → 中文人话。**唯一出处**。
 *
 * ⚠️ 为什么要有这个文件（实测）：schema 校验失败时 Ajv 报的是
 *    `must NOT have fewer than 1 characters`，而且路径是 JSON 指针
 *    `/title` —— 跟 `FieldError` 文档里写的 `materials[0].quantity`
 *    不是一个形状。后台界面直接显示这句英文，等于没说清是哪一格。
 *
 * ⚠️ 字段中文名取**中性说法**：同一个 `kind` 在作业接口是"作业类型"、
 *    在内容接口是"内容类型"，一张表里放不下两种，就用"类型"。
 */
import type { FieldError } from './errors.ts'

/** 字段名 → 界面文案。找不到的原样回显路径，不猜 */
const FIELD_LABELS: Record<string, string> = {
  id: '标识',
  kind: '类型',
  title: '标题',
  body: '正文',
  stage: '期别',
  region: '产区',
  dosage: '剂量',
  sourceRef: '来源',
  sourceDate: '来源日期',
  reviewer: '审定人',
  supersededBy: '替代条目',
  email: '邮箱',
  phone: '手机号',
  code: '验证码',
  password: '密码',
  newPassword: '新密码',
  currentPassword: '当前密码',
  termsVersion: '条款版本',
  privacyVersion: '隐私政策版本',
  deviceLabel: '设备名',
  scopeId: '地块',
  customLabel: '自定义名称',
  occurredDate: '日期',
  occurredTime: '时间',
  note: '备注',
  workedAreaMu: '作业面积',
  irrigationVolumeM3: '灌溉量',
  durationMinutes: '时长',
  lat: '纬度',
  lon: '经度',
  expectedVersion: '版本号',
  commands: '指令列表',
  operationId: '作业标识',
  type: '类型',
  entityId: '对象标识',
  data: '数据',
}

const JSON_TYPE_NAMES: Record<string, string> = {
  string: '文本',
  number: '数字',
  integer: '整数',
  boolean: '是/否',
  object: '对象',
  array: '列表',
  null: '空值',
}

type Params = Record<string, unknown>

function limit(p: Params): unknown {
  return p.limit
}

const KEYWORD_COPY: Record<string, (p: Params) => string> = {
  required: () => '不能留空',
  minLength: (p) => (Number(limit(p)) === 1 ? '不能留空' : `太短了（至少要 ${String(limit(p))} 个字符）`),
  maxLength: (p) => `太长了（最多 ${String(limit(p))} 个字符）`,
  minItems: (p) => `项数太少（至少要 ${String(limit(p))} 项）`,
  maxItems: (p) => `项数太多（最多 ${String(limit(p))} 项）`,
  minimum: (p) => `不能小于 ${String(p.limit)}`,
  maximum: (p) => `不能大于 ${String(p.limit)}`,
  pattern: () => '格式不对',
  format: (p) => (p.format === 'uuid' ? '要是合法的标识' : '格式不对'),
  type: (p) => {
    const t = Array.isArray(p.type) ? (p.type as string[]) : [String(p.type)]
    const names = t.map((x) => JSON_TYPE_NAMES[x] ?? x)
    return `要是${names.join('或')}`
  },
  enum: (p) =>
    Array.isArray(p.allowedValues) ? `只能是 ${(p.allowedValues as unknown[]).join('、')} 之一` : '取值不在允许范围内',
  const: (p) => `只能是 ${String(p.allowedValue)}`,
  additionalProperties: (p) => `多了不认识的字段「${String(p.additionalProperty)}」`,
  oneOf: () => '格式不对',
  anyOf: () => '格式不对',
}

/** JSON 指针 `/a/0/b` → `a[0].b`（契约文档口径） */
export function normalizeFieldPath(instancePath: string): string {
  const parts = instancePath
    .split('/')
    .slice(1)
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
  if (parts.length === 0) return ''
  let out = /^\d+$/.test(parts[0]!) ? `[${parts[0]}]` : parts[0]!
  for (const p of parts.slice(1)) {
    out += /^\d+$/.test(p) ? `[${p}]` : `.${p}`
  }
  return out
}

/** 字段路径 → 界面文案。空路径是"整个请求体" */
export function fieldLabel(path: string): string {
  if (path === '') return '请求体'
  const seg = path.split('.').pop() ?? path
  const key = seg.replace(/\[\d+\]$/, '')
  return FIELD_LABELS[key] ?? path
}

/**
 * 一个 Ajv 校验错误 → `{ path, message }`。
 *
 * ⚠️ 认不出的规则**不编也不吞**：把规则名写进中文句子，方便排查，
 *    但不再直接把英文原文丢给用户。
 */
export function describeFieldError(instancePath: string, keyword: string, params: Params = {}): FieldError {
  // ⚠️ `required` 报的是"父对象的路径 + 缺哪个键"，
  //    不补上 `missingProperty` 的话会变成"请求体不能留空"，指不到格子
  const base = normalizeFieldPath(instancePath)
  const missing = keyword === 'required' && typeof params.missingProperty === 'string' ? params.missingProperty : ''
  const path = missing === '' ? base : base === '' ? missing : `${base}.${missing}`
  const body = KEYWORD_COPY[keyword]
  const text = body ? body(params) : `格式不对（规则 ${keyword}）`
  return { path, message: `${fieldLabel(path)}${text}` }
}

/** 批量转换。Fastify 那边 `request.validation` 就是一批 Ajv 错误 */
/**
 * 批量把 Ajv 错误转成 `FieldError[]`。
 * @param errors Fastify 的 `request.validation`（每条含 instancePath / keyword / params）
 * @returns 字段级错误数组；塞进 `details.fieldErrors`，前端按 path 标红对应输入框
 */
export function describeFieldErrors(
  errors: readonly { instancePath?: string; keyword?: string; params?: Params }[]
): FieldError[] {
  return errors.map((e) => describeFieldError(e.instancePath ?? '', e.keyword ?? 'unknown', e.params ?? {}))
}
