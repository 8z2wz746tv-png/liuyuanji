// 只验证本目录的交接规格，不冒充后端功能验收。
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const spec = JSON.parse(fs.readFileSync(path.join(dir, 'openapi.json'), 'utf8'))
const toolRoot = process.argv[2]
if (!toolRoot) throw new Error('传入含 ajv 与 ajv-formats 的 node_modules 绝对路径；不安装到业务依赖')
const require = createRequire(path.join(path.resolve(toolRoot), 'package.json'))
const Ajv = require('ajv/dist/2020').default
const addFormats = require('ajv-formats')
const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: true })
addFormats(ajv)
ajv.addSchema({ $id: 'backend-spec', components: { schemas: spec.components.schemas } })
const validators = Object.fromEntries(Object.keys(spec.components.schemas).map(name => [
  name, ajv.compile({ $ref: `backend-spec#/components/schemas/${name}` }),
]))

let assertions = 0
function check(name, value, expected) {
  const actual = validators[name](value)
  assert.equal(actual, expected, `${name}: ${JSON.stringify(validators[name].errors)}`)
  assertions++
}

const ids = [1, 2, 3, 4, 5].map(n => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`)
const operation = {
  scopeId: ids[1], kind: 'fertilize', customLabel: null,
  occurredOn: '2026-10-14', occurredTime: null, note: '测试备注',
  workedAreaMu: '3.000', irrigationVolumeM3: null, durationMinutes: null,
  materials: [{ productName: '有机肥', registrationNo: null, quantity: '25.000', unit: 'kg',
    waterVolumeL: null, labelPreHarvestIntervalDays: null, labelReference: null }], mediaIds: [],
}
const command = { operationId: ids[3], entityType: 'operation', entityId: ids[2],
  action: 'create', expectedVersion: null, data: operation }
check('Command', command, true)
check('MutationBatch', { commands: [command] }, true)
check('Command', { ...command, action: 'replace', expectedVersion: 1 }, true)
check('Command', { ...command, action: 'delete', expectedVersion: 1, data: null }, true)
check('Command', { ...command, expectedVersion: 1 }, false)
check('Command', { ...command, action: 'replace' }, false)
check('Command', { ...command, action: 'delete', expectedVersion: 1 }, false)
check('Command', { ...command, entityType: 'harvest' }, false)
check('Command', { ...command, data: { ...operation, serverAdmin: true } }, false)
check('OperationData', { ...operation, occurredOn: '2026-02-30' }, false)
check('Money', '0.10', true)
check('Money', '999999999.99', true)
check('Money', '0.00', false)
check('Money', '-1.00', false)
check('Money', 0.1, false)
check('Money', '1.001', false)
check('Quantity', '25.000', true)
check('Quantity', '0.000', false)
check('MutationBatch', { commands: Array(51).fill(command) }, false)

const task = { scopeId: ids[1], title: '复查', dueOn: '2026-10-16', status: 'open',
  relatedOperationId: null, note: null, mediaIds: [] }
check('TaskData', task, true)
check('TaskData', { ...task, completedAt: null }, false)
const taskEntity = { id: ids[2], farmId: ids[0], entityType: 'task', version: 1,
  createdAt: '2026-10-14T00:00:00Z', updatedAt: '2026-10-14T00:00:00Z', deletedAt: null,
  data: { ...task, completedAt: null } }
check('Entity', taskEntity, true)
check('Entity', { ...taskEntity, data: task }, false)
check('Entity', { ...taskEntity, entityType: 'operation' }, false)
check('SummaryResponse', { ok: true, requestId: 'test', data: {
  from: '2026-10-01', to: '2026-10-31', expenseTotal: '1000000000.00', incomeTotal: '0.00',
  netRecordedCashFlow: '-1000000000.00', harvestWeightKg: '0.000', operationCount: 0,
  basis: 'recorded_only', warnings: [],
} }, true)

const operations = []
for (const [route, item] of Object.entries(spec.paths)) {
  for (const verb of ['get', 'post', 'put', 'delete', 'patch']) {
    const op = item[verb]
    if (!op) continue
    operations.push(op.operationId)
    const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map(p =>
      p.$ref ? spec.components.parameters[p.$ref.split('/').at(-1)] : p)
    for (const [, name] of route.matchAll(/\{([^}]+)\}/g)) {
      assert(params.some(p => p.in === 'path' && p.name === name && p.required))
    }
  }
}
assert.equal(new Set(operations).size, operations.length)
function checkRefs(value) {
  if (!value || typeof value !== 'object') return
  if (value.$ref) {
    assert(value.$ref.startsWith('#/'))
    const target = value.$ref.slice(2).split('/').reduce((o, key) =>
      o?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], spec)
    assert(target, `缺失引用 ${value.$ref}`)
  }
  for (const v of Object.values(value)) checkRefs(v)
}
checkRefs(spec)
for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.md'))) {
  const text = fs.readFileSync(path.join(dir, file), 'utf8')
  for (const [, link] of text.matchAll(/\]\(([^)]+)\)/g)) {
    if (!link.startsWith('http')) assert(fs.existsSync(path.resolve(dir, link.split('#')[0])), `${file}: ${link}`)
  }
}
const ac = fs.readFileSync(path.join(dir, '06-acceptance.md'), 'utf8')
const acIds = [...ac.matchAll(/^\| (AC\d{2}) \|/gm)].map(m => m[1])
assert.equal(acIds.length, 52)
assert.equal(new Set(acIds).size, 52)
console.log(JSON.stringify({ status: 'passed', paths: Object.keys(spec.paths).length,
  operations: operations.length, schemasCompiled: Object.keys(validators).length,
  schemaCaseAssertions: assertions, acceptanceCasesDefined: acIds.length,
  note: '只通过规格静态/样例校验，52项业务验收尚未执行' }, null, 2))
