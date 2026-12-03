/**
 * AC37 的识别面：观测的六条硬规则。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { ObservationService } from '../../src/modules/observations/service.ts'
import { ApiError } from '../../src/plugins/errors.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const ISO = '2026-03-01T09:30:00Z'

// 夹具场景：用户 + 园子 + 片区「东片区」+ 一株树；识别允许挂 block 或 tree，所以两种都备着
async function seed(pool: Pool) {
  const userId = randomUUID(); const farmId = randomUUID(); const blockId = randomUUID(); const treeId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,label) VALUES ($1,$1,'plot','园')`, [farmId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label) VALUES ($1,$2,'block',$3,'东片区')`, [blockId, farmId, farmId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label) VALUES ($1,$2,'tree',$3,'第 01 株')`, [treeId, farmId, blockId])
  return { farmId, userId, blockId, treeId }
}

// 每次写都要新的 operationId（复用会被幂等挡成 duplicate，就测不到校验分支了）
const ctx = (farmId: string, userId: string) => ({ farmId, userId, operationId: randomUUID() })

// 一份"合法的设备识别"请求体，用例只覆盖要测的那一格
const devBase = (scopeId: string, over: Record<string, unknown> = {}) => ({
  scopeId, capturedAt: ISO, task: 'phenology_detection', source: 'device_model',
  modelId: 'yolo11n-phenology', modelVersion: 'int8-2026.03',
  status: 'accepted', stage: 'fruit_growth', confidence: 0.87, ...over,
})

// 断言助手：确认错误里 fieldErrors 有一条 path 命中且 message 匹配（比只比字符串稳）
function expectField(e: unknown, path: string, re: RegExp): boolean {
  if (!(e instanceof ApiError)) return false
  const fe = (e.details as { fieldErrors: { path: string; message: string }[] }).fieldErrors
  return fe.some((f) => f.path === path && re.test(f.message))
}

// 守：合法设备识别能落库，confidence 读回是三位小数字符串 '0.870'；红了 = 写不进去或数值精度被转坏
test('设备识别：正常写入，字段齐全', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })
  const r = await svc.create(ctx(farmId, userId), devBase(treeId))
  assert.equal(r.ok, true)
  const row = (await svc.get(farmId, r.entityId))!
  assert.equal(row.task, 'phenology_detection')
  assert.equal(row.stage, 'fruit_growth')
  assert.equal(row.confidence, '0.870')
  assert.equal(row.source, 'device_model')
  await pool.end()
})

// 守：source=manual 时带 confidence/modelId 或 task≠manual_stage 都被拒；红了 = 人填的数混进模型准确率统计
test('① 人工判断：confidence / model_* **必须为空**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })

  const manual = { scopeId: treeId, capturedAt: ISO, task: 'manual_stage', source: 'manual', status: 'accepted', stage: 'flowering' }
  const ok = await svc.create(ctx(farmId, userId), manual)
  assert.equal(ok.ok, true, '不带 confidence 的人工判断应该通过')

  await assert.rejects(
    () => svc.create(ctx(farmId, userId), { ...manual, confidence: 0.9 }),
    (e) => expectField(e, 'confidence', /没有置信度这一说/),
    '人工判断带置信度必须拒 —— 会让它看起来像模型输出'
  )
  await assert.rejects(
    () => svc.create(ctx(farmId, userId), { ...manual, modelId: 'x' }),
    (e) => expectField(e, 'modelId', /不该带模型信息/)
  )
  await assert.rejects(
    () => svc.create(ctx(farmId, userId), { ...manual, task: 'phenology_detection' }),
    (e) => expectField(e, 'task', /要是 manual_stage/)
  )
  await pool.end()
})

// 守：status=abstained 时 reason 必填、stage/diseaseClass 必须为空；红了 = 把"不知道"记成"没事"，农户按错结论打药
test('② 拒答必须有原因，且**不给结论**（不写 healthy 冒充成功）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })

  await assert.rejects(
    () => svc.create(ctx(farmId, userId), devBase(treeId, { status: 'abstained' })),
    (e) => expectField(e, 'reason', /要说清为什么/)
  )
  await assert.rejects(
    () => svc.create(ctx(farmId, userId), devBase(treeId, { status: 'abstained', reason: '看不清', stage: 'ripe' })),
    (e) => expectField(e, 'stage', /拒答时不该给期别/),
    '拒答还给结论 = 自相矛盾'
  )
  const ok = await svc.create(ctx(farmId, userId), devBase(treeId, { status: 'abstained', reason: '照片太糊，看不清花', stage: null, confidence: null }))
  assert.equal(ok.ok, true)
  await pool.end()
})

// 守：disease_classification 带 stage 被拒、accepted 却没 diseaseClass 也被拒；红了 = 病害结论缺失或混进期别统计
test('③ 病害识别**不得输出期别**，且必须有结论或明确拒答', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })

  await assert.rejects(
    () => svc.create(ctx(farmId, userId), devBase(treeId, { task: 'disease_classification', stage: 'ripe' })),
    (e) => expectField(e, 'stage', /不输出期别/),
    '病害识别只给整图一个标签'
  )
  await assert.rejects(
    () => svc.create(ctx(farmId, userId), devBase(treeId, { task: 'disease_classification', stage: null, diseaseClass: null })),
    (e) => expectField(e, 'diseaseClass', /要有结论/)
  )
  const ok = await svc.create(ctx(farmId, userId), devBase(treeId, {
    task: 'disease_classification', stage: null, diseaseClass: 'anthracnose',
  }))
  assert.equal(ok.ok, true)
  await pool.end()
})

// 守：'有点熟了' 这种自由文本被 VALIDATION_FAILED 拒；红了 = 词表外的期别进库，按物候聚合时静默漏掉
test('④ 期别词表：不在词表里的被拒', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })
  await assert.rejects(
    () => svc.create(ctx(farmId, userId), devBase(treeId, { stage: '有点熟了' })),
    (e) => expectField(e, 'stage', /期别只能是/)
  )
  await pool.end()
})

// 守：device_model 缺 modelVersion 被拒、task=manual_stage 与 device_model 互斥；红了 = 事后分不清结论是哪版模型给的
test('⑤ device_model 必须写清模型和版本', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })
  await assert.rejects(
    () => svc.create(ctx(farmId, userId), devBase(treeId, { modelVersion: null })),
    (e) => expectField(e, 'modelVersion', /分不清是哪一版/),
    '不写版本，事后分不清结论是哪一版给的'
  )
  await assert.rejects(
    () => svc.create(ctx(farmId, userId), devBase(treeId, { task: 'manual_stage' })),
    (e) => expectField(e, 'task', /人填的/),
    'manual_stage 的来源不该是 device_model'
  )
  await pool.end()
})

// 守：挂片区可以，挂园子/挂果实被拒；红了 = 果实（识别的产物）反过来当识别的上级，层级成环
test('⑥ 识别只能挂 block/tree，**不能挂果实**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new ObservationService({ pool })
  // 挂片区 → 可以
  assert.equal((await svc.create(ctx(farmId, userId), devBase(blockId))).ok, true)
  // 挂园子 → 拒
  await assert.rejects(
    () => svc.create(ctx(farmId, userId), devBase(farmId)),
    (e) => e instanceof ApiError && /只能记在片区或单株/.test(e.message)
  )
  // 挂果实 → 拒
  const fruitId = randomUUID()
  await pool.query(
    `INSERT INTO scopes (id,farm_id,kind,parent_id,label,observation_id,fruit_index) VALUES ($1,$2,'fruit',$3,'第 1 个',gen_random_uuid(),1)`,
    [fruitId, farmId, blockId]
  )
  await assert.rejects(
    () => svc.create(ctx(farmId, userId), devBase(fruitId)),
    (e) => e instanceof ApiError && /只能记在片区或单株/.test(e.message),
    '果实是识别的产物，不能当它的上级'
  )
  await pool.end()
})

// 守：replace 永远抛「不能改」且 hint 指向 supersedes，原记录 version 仍是 1；红了 = 事后复盘时看不到当时模型给的结论
test('⑦ **识别记录不能改** —— replace 永远抛并指路', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })
  const c = await svc.create(ctx(farmId, userId), devBase(treeId))
  await assert.rejects(
    () => svc.replace(),
    (e) => e instanceof ApiError && /不能改/.test(e.message) && /supersedes/.test(e.hint),
    '不能改，且提示要说清该用更正'
  )
  // 记录还在、内容没变
  const row = (await svc.get(farmId, c.entityId))!
  assert.equal(row.stage, 'fruit_growth')
  assert.equal(row.version, 1)
  await pool.end()
})

// 守：currentFor 只回更正后那条，list 仍能看到两条；红了 = 界面显示已作废的结论，或更正把原记录覆盖掉
test('⑧ 更正链：新记录 supersedes 旧的，currentFor **只给最新的**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })

  const first = await svc.create(ctx(farmId, userId), devBase(treeId, { stage: 'fruit_growth' }))
  const corrected = await svc.create(ctx(farmId, userId), {
    scopeId: treeId, capturedAt: '2026-03-02T09:00:00Z', task: 'manual_stage', source: 'manual',
    status: 'accepted', stage: 'ripe', supersedesObservationId: first.entityId,
  })
  assert.equal(corrected.ok, true)

  const current = await svc.currentFor(farmId, treeId)
  assert.equal(current.length, 1, `当前生效的应该只有 1 条，实际 ${current.length}`)
  assert.equal(current[0]?.id, corrected.entityId, '应该给更正后的那条')
  assert.equal(current[0]?.stage, 'ripe')

  // 两条都还在（**不可修改 → 只能追加更正**）
  const all = await svc.list(farmId, treeId)
  assert.equal(all.length, 2, '原记录必须留着 —— 事后要能复盘当时模型看到的是什么')
  await pool.end()
})

// 守：SQL 直插自环被数据库拒（CHECK 或触发器，谁先都算过）；红了 = 更正链成环，读当前结论时无限递归/漏数据
test('⑨ 不能自己 supersede 自己（数据库和触发器都挡）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, treeId } = await seed(pool)
  // 直接走 SQL 造自环 —— 验的是数据库层的 CHECK
  const id = randomUUID()
  await assert.rejects(
    () => pool.query(
      `INSERT INTO observations (id,farm_id,scope_id,captured_at,task,source,model_id,model_version,status,stage,supersedes_observation_id)
       VALUES ($1,$2,$3,now(),'phenology_detection','device_model','m','v','accepted','ripe',$1)`,
      [id, farmId, treeId]
    ),
    // ⚠️ **断言行为，不锁死机制**。我原来写的是 `/no_self_supersede/`（CHECK 的名字），
    //    但实测**触发器先拦下了**（`observation 的 supersedes 形成了环`，SQLSTATE 23514）。
    //    CHECK 和触发器都能挡，谁先谁后是实现细节 ——
    //    测试该守的是"自环进不去"，不是"由哪个对象拦的"。
    /形成了环|no_self_supersede/,
    '数据库层要挡住自环（CHECK 或触发器，谁先都行）'
  )
  await pool.end()
})

/* ── 果实明细（migration 017） ──
   ⚠️ **用户报的问题就是这几条没做**：识别存了，但"这张图里有哪几颗果"没存，
   于是果园页的「N 个果」一刷新就变 0。
   ⚠️ 另一个必须锁死的点：`defects` 的 `null` 和 `[]` 是**两件事** ——
   合成一种的话，"这个识别器不判缺陷"会被显示成"健康"，那是替模型编结论。 */

// 一颗检出果实的合法形状（含归一化到 0~1 的检测框），用例只覆盖要测的那一格
const fruit = (over: Record<string, unknown> = {}) => ({
  stage: 'ripe', sizeGrade: 'large', diameterMm: 82.5, defects: null,
  box: { x: 0.4, y: 0.46, w: 0.08, h: 0.06 }, confidence: 0.87, ...over,
})

// 守：3 颗果 get/list 都读得回、idx 是 1,2,3、数值列（confidence/diameterMm/box）还原准确；红了 = 果园页「N 个果」刷新就变 0
test('果实明细：写进去能原样读回来，顺序按 idx（1 起）', async () => {
  const pool = new Pool({ connectionString: url })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })
  const created = await svc.create(ctx(farmId, userId), {
    ...devBase(treeId),
    fruits: [
      fruit({ stage: 'flowering', confidence: 0.91 }),
      fruit({ stage: 'squaring', confidence: 0.62 }),
      fruit({ stage: 'ripe', confidence: 0.5 }),
    ],
  } as never)
  assert.equal(created.ok, true)
  const fromGet = (await svc.get(farmId, created.entityId))!
  assert.equal(fromGet.fruits.length, 3, 'get 也该带果实（跟 list 一致）')

  const list = await svc.list(farmId)
  const row = list.find((x) => x.id === created.entityId)!
  assert.equal(row.fruits.length, 3)
  assert.deepEqual(row.fruits.map((f) => f.idx), [1, 2, 3])
  // ⚠️ 数值列在库里是 NUMERIC，接口转成 number 之后要还原得准
  assert.equal(row.fruits[0]!.stage, 'flowering')
  assert.equal(row.fruits[0]!.confidence, 0.91)
  assert.equal(row.fruits[0]!.diameterMm, 82.5)
  assert.deepEqual(row.fruits[0]!.box, { x: 0.4, y: 0.46, w: 0.08, h: 0.06 })
  await pool.end()
})

// 守：null 读回仍是 null、[] 读回仍是 []；红了 = "没判"被显示成"健康"，等于替模型编结论
test('⚠️ defects 的 null 与 [] 必须分开：前者是"不判缺陷"，后者是"判过没问题"', async () => {
  const pool = new Pool({ connectionString: url })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })
  const created = await svc.create(ctx(farmId, userId), {
    ...devBase(treeId),
    fruits: [
      // 现在的 YOLO11n 不判缺陷 → null
      fruit({ stage: 'ripe', defects: null }),
      // 假想一个会判缺陷的模型：判过了，没看出问题 → 空数组
      fruit({ stage: 'ripe', defects: [] }),
      // 判出来了 → 非空
      fruit({ stage: 'ripe', defects: ['anthracnose'] }),
    ],
  } as never)
  const list = await svc.list(farmId)
  const row = list.find((x) => x.id === created.entityId)!
  assert.equal(row.fruits.length, 3, '三颗都要在')
  assert.equal(row.fruits[0]!.defects, null, '不判缺陷要是 null')
  assert.deepEqual(row.fruits[1]!.defects, [], '判过没问题要是空数组，不能被 null 吃掉')
  assert.deepEqual(row.fruits[2]!.defects, ['anthracnose'])
  await pool.end()
})

// 守：fruits: [] 时 get/list 都回空数组（不是 null）；红了 = "这次一颗都没检出"和"没查"混成一种，界面显示错
test('没检出果 → 空数组（不是 null，也不建空批次）', async () => {
  const pool = new Pool({ connectionString: url })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })
  const created = await svc.create(ctx(farmId, userId), {
    ...devBase(treeId),
    fruits: [],
  } as never)
  const got = (await svc.get(farmId, created.entityId))!
  assert.deepEqual(got.fruits, [], '没检出果要是空数组（不是 null）')
  const list = await svc.list(farmId)
  assert.deepEqual(list.find((x) => x.id === created.entityId)!.fruits, [])
  await pool.end()
})

// 守：硬删 observation 后 observation_fruits 归零（外键级联生效）；红了 = 库里堆着指不到任何识别的孤儿果实行
test('⚠️ 果实跟着识别一起删（级联），不留孤儿行', async () => {
  const pool = new Pool({ connectionString: url })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })
  const created = await svc.create(ctx(farmId, userId), {
    ...devBase(treeId),
    fruits: [fruit(), fruit()],
  } as never)
  const before = await pool.query(`SELECT count(*)::int AS n FROM observation_fruits WHERE observation_id=$1`, [created.entityId])
  assert.equal(before.rows[0]!.n, 2)

  /**
   * ⚠️ 这里**硬删**（不走软删）来验证级联 —— 软删只改 `deleted_at`，
   *    对 `ON DELETE CASCADE` 是空操作，验不出外键到底有没有生效。
   *
   * ⚠️ 硬删必须用**超级用户**：应用角色 `shiliu_app` 对 observations
   *    **没有 DELETE 权限**（设计如此，应用只走软删）——
   *    用应用角色跑会拿到 `permission denied`，那不是"级联没生效"，
   *    是根本没删成（一开始就踩了这个，误判成级联坏了）。
   */
  const superUrl = process.env.DATABASE_URL_SUPER ?? ''
  if (superUrl === '') {
    await pool.end()
    return
  }
  const su = new Pool({ connectionString: superUrl })
  await su.query(`DELETE FROM observations WHERE farm_id=$1 AND id=$2`, [farmId, created.entityId])
  const after = await pool.query(`SELECT count(*)::int AS n FROM observation_fruits WHERE observation_id=$1`, [created.entityId])
  assert.equal(after.rows[0]!.n, 0, '识别删了果实要跟着走')
  await su.end()
  await pool.end()
})

// 守：x+w>1 的框被库 CHECK 拒（不静默截断到 1）；红了 = 模型换算写错时框会画到画面外，或越界值悄悄进库
test('⚠️ 检测框越界进不去（库约束，不是静默截断）', async () => {
  const pool = new Pool({ connectionString: url })
  const { farmId, userId, treeId } = await seed(pool)
  const svc = new ObservationService({ pool })
  await assert.rejects(
    () =>
      svc.create(ctx(farmId, userId), {
        ...devBase(treeId),
        // x + w = 1.5，越界。模型输出换算写错时会出现这种值，
        // 存进去的话界面上框会画到画面外
        fruits: [fruit({ box: { x: 0.9, y: 0.4, w: 0.6, h: 0.06 } })],
      } as never),
    /observation_fruits_box_ck|check/i,
    '越界的框要被数据库挡住'
  )
  await pool.end()
})
