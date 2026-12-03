/**
 * AC16：种植精度、缺坐标、半坐标、空品种。
 *
 * 验收原文：
 *   > plant 月份、缺坐标、只有 lat、GCJ 未转换、空品种
 *   > → 月精度保留；缺值 null；半坐标拒绝；**不拿园区默认品种/坐标补用户数据**
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { Pool } from 'pg'

import { normalizePlantedOn, ScopeService } from '../../src/modules/farms/service.ts'
import { ApiError } from '../../src/plugins/errors.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

// 夹具场景：用户 + 园子（根 plot）+ 一个**带品种「净皮甜」**的片区，用来验"不许拿片区品种/坐标顶树"
async function seed(pool: Pool) {
  const userId = randomUUID()
  const farmId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  // ⚠️ 片区**有品种**（"净皮甜"）—— 用它来验证"不许拿片区品种顶树的"
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,label) VALUES ($1,$1,'plot','园')`, [farmId])
  const blockId = randomUUID()
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,parent_id,label,cultivar) VALUES ($1,$2,'block',$3,'东片区','净皮甜')`, [blockId, farmId, farmId])
  return { farmId, userId, blockId }
}

// 守：只写月份时落库补成 1 日但 precision=month；红了 = 界面把"只知道 3 月"显示成"3 月 1 日确切种植"
test('AC16 · 月精度保留：写 2020-03 → 落库 2020-03-01 且 precision=month', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })

  const r = await svc.create({ farmId, userId, operationId: randomUUID() }, {
    kind: 'tree', parentId: blockId, label: '第 01 株',
    planted: { plantedOn: '2020-03' },
  })
  const row = (await svc.get(farmId, r.id))!
  assert.equal(row.plantedOn, '2020-03-01', 'month 精度落库成当月 1 日')
  // ⚠️ 关键：precision 必须保留，界面才知道显示"2020年3月"而不是"3月1日"
  assert.equal(row.plantingPrecision, 'month', '精度必须保留下来')
  await pool.end()
})

// 守：树不传 cultivar 时库里是 NULL（不是空串、不是片区品种）；红了 = 农户以为这株也是净皮甜，混栽数据被抹平
test('AC16 · 树不写品种 → 存 null，**不拿片区的"净皮甜"顶上**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })

  const r = await svc.create({ farmId, userId, operationId: randomUUID() }, {
    kind: 'tree', parentId: blockId, label: '第 02 株',
  })
  const row = (await svc.get(farmId, r.id))!
  assert.equal(row.cultivar, null, '没写品种就该是 null —— 拿片区的顶上会让农户以为这株也是净皮甜')

  // SQL 回读确认库里也是 NULL（不是空串）
  const db = await pool.query<{ cultivar: string | null }>(`SELECT cultivar FROM scopes WHERE id=$1`, [r.id])
  assert.equal(db.rows[0]?.cultivar, null)
  await pool.end()
})

// 守：只给 lat 或只给 lon 都抛 VALIDATION_FAILED（点名缺的那一格），且一条都不落库；红了 = 半坐标进库，地图定位漂到赤道
test('AC16 · 半坐标拒绝（只给纬度不给经度）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })

  await assert.rejects(
    () => svc.create({ farmId, userId, operationId: randomUUID() }, { kind: 'tree', parentId: blockId, label: '半个坐标', lat: 34.37 }),
    (e: unknown) => {
      assert.ok(e instanceof ApiError)
      const fe = (e.details as { fieldErrors: { path: string }[] }).fieldErrors
      return fe.some((f) => f.path === 'lon')
    },
    '只给 lat 必须被拒，并点名 lon'
  )
  await assert.rejects(
    () => svc.create({ farmId, userId, operationId: randomUUID() }, { kind: 'tree', parentId: blockId, label: '半个坐标', lon: 109.21 }),
    (e: unknown) => e instanceof ApiError
  )
  const n = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM scopes WHERE farm_id=$1 AND kind='tree'`, [farmId])
  assert.equal(n.rows[0]?.n, 0, '被拒的不该落库')
  await pool.end()
})

// 守：不给坐标时 lat/lon 都是 null；红了 = 系统编了个位置，用户在地图上看到一棵不存在于那儿的树
test('AC16 · 缺坐标 → null，**不拿园区默认坐标顶上**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })
  const r = await svc.create({ farmId, userId, operationId: randomUUID() }, { kind: 'tree', parentId: blockId, label: '没坐标' })
  const row = (await svc.get(farmId, r.id))!
  assert.equal(row.lat, null)
  assert.equal(row.lon, null)
  await pool.end()
})

// 守：这个纯函数四种输入的返回值，以及 month 精度给非 1 日 / 格式错要抛；红了 = 精度归一化漂了，库里的 CHECK 会挡成 500
test('normalizePlantedOn 的纯逻辑', () => {
  assert.deepEqual(normalizePlantedOn({ plantedOn: '2020-03' }), { date: '2020-03-01', precision: 'month' })
  assert.deepEqual(normalizePlantedOn({ plantedOn: '2020-03-15' }), { date: '2020-03-15', precision: 'day' })
  assert.deepEqual(normalizePlantedOn({ plantedOn: '' }), { date: null, precision: null })
  assert.deepEqual(normalizePlantedOn({}), { date: null, precision: null })
  // ⚠️ month 精度但给了 15 日 → 拒（不能让"只知道月份"变成"确切到日"）
  assert.throws(() => normalizePlantedOn({ plantedOn: '2020-03-15', plantingPrecision: 'month' }), /当月 1 日/)
  assert.throws(() => normalizePlantedOn({ plantedOn: '2020/03/15' }), /格式不对/)
})

// 守：片区写种植时间、树写面积都被拒并点到字段；红了 = 层级错位的字段进库，统计按面积/树龄算出来是错的
test('AC16 · 只有树能写种植时间和特征；面积只有园/片区能填', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })

  // 片区写种植时间 → 拒
  await assert.rejects(
    () => svc.create({ farmId, userId, operationId: randomUUID() }, {
      kind: 'block', parentId: farmId, label: '片区', planted: { plantedOn: '2020-03' },
    }),
    (e: unknown) => e instanceof ApiError && (e.details as { fieldErrors: { path: string }[] }).fieldErrors.some((f) => f.path === 'plantedOn')
  )
  // 树写面积 → 拒
  await assert.rejects(
    () => svc.create({ farmId, userId, operationId: randomUUID() }, { kind: 'tree', parentId: blockId, label: '树', areaMu: '1.500' }),
    (e: unknown) => e instanceof ApiError
  )
  await pool.end()
})

// 守：注入的今天=2026-03-10 时，写 2026-04-01 抛错并点 plantedOn；红了 = 未来日期进库，物候预测从第一天就错
test('AC16 · 种植时间不能是未来', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })
  await assert.rejects(
    () => svc.create({ farmId, userId, operationId: randomUUID() }, {
      kind: 'tree', parentId: blockId, label: '未来树', planted: { plantedOn: '2026-04-01' },
    }),
    (e: unknown) => e instanceof ApiError && (e.details as { fieldErrors: { path: string }[] }).fieldErrors.some((f) => f.path === 'plantedOn')
  )
  await pool.end()
})

// 守：replace 改根 plot 的名字/备注/坐标都落库且 version=2；红了 = 新手引导填的内容"看起来存了"其实没落库
test('改地块（建园引导要用）：改名字 + 备注 + 坐标', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })
  // 根 plot 是 seed 时建的
  const plot = await svc.get(farmId, farmId)
  assert.ok(plot, '前置：根 plot 要在')

  const r = await svc.replace({ farmId, userId, operationId: randomUUID() }, farmId, plot.version, {
    label: '东坡石榴园',
    note: '南坡，土层厚',
    lat: 34.3721,
    lon: 109.2134,
  })
  assert.equal(r.version, 2)

  const after = (await svc.get(farmId, farmId))!
  assert.equal(after.label, '东坡石榴园')
  assert.equal(after.note, '南坡，土层厚')
  assert.equal(after.lat, 34.3721)
  assert.equal(after.lon, 109.2134)
  void blockId
  await pool.end()
})

// 守：先设坐标再只改名字，坐标还在（34.4/109.2）；红了 = 用户改个名字，地图上的点被抹掉
test('改地块：**只改传了的字段**（不全量覆盖）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })
  const plot = (await svc.get(farmId, farmId))!

  // 先设坐标
  await svc.replace({ farmId, userId, operationId: randomUUID() }, farmId, plot.version, { lat: 34.4, lon: 109.2 })
  // 再只改名字
  const cur = (await svc.get(farmId, farmId))!
  await svc.replace({ farmId, userId, operationId: randomUUID() }, farmId, cur.version, { label: '新名字' })

  const after = (await svc.get(farmId, farmId))!
  assert.equal(after.label, '新名字')
  // ⚠️ **坐标不能被抹掉** —— 全量覆盖的话这里会是 null，
  //    而用户只是改了个名字，地图上的点却没了
  assert.equal(after.lat, 34.4, '只改名字不该把坐标抹掉')
  assert.equal(after.lon, 109.2)
  await pool.end()
})

// 守：replace 只给 lat 时同样拒绝并点名 lon；红了 = 建的时候挡了、改的时候漏了，半坐标从改这条路径进库
test('改地块：半坐标拒绝（AC16 同一条规则）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })
  const plot = (await svc.get(farmId, farmId))!
  await assert.rejects(
    () => svc.replace({ farmId, userId, operationId: randomUUID() }, farmId, plot.version, { lat: 34.4 }),
    (e: unknown) => {
      assert.ok(e instanceof ApiError)
      const fe = (e.details as { fieldErrors: { path: string }[] }).fieldErrors
      return fe.some((f) => f.path === 'lon')
    },
    '只给纬度必须被拒并点名 lon'
  )
  await pool.end()
})

// 守：拿旧 version 再改抛 VERSION_CONFLICT，库里保留先写的那次；红了 = 后写的静默覆盖，园名被改回旧值没人知道
test('改地块：版本冲突（两台设备同时改）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })
  const plot = (await svc.get(farmId, farmId))!
  await svc.replace({ farmId, userId, operationId: randomUUID() }, farmId, plot.version, { label: '第一次改' })
  await assert.rejects(
    () => svc.replace({ farmId, userId, operationId: randomUUID() }, farmId, plot.version, { label: '过期的改动' }),
    (e: unknown) => e instanceof ApiError && e.code === 'VERSION_CONFLICT'
  )
  const after = (await svc.get(farmId, farmId))!
  assert.equal(after.label, '第一次改', '过期的改动不能覆盖')
  await pool.end()
})

/**
 * ⚠️ **片区重名不是"服务端出错了"**。
 *
 * 实测路径：新增果园保存一次 → 改个园名再保存 → 区域名没变 →
 * 库里 `scopes_block_label_uq` 挡下 → 抛 `23505` **没人接** → HTTP 500，
 * 界面上写的是「服务端出错了」。
 *
 * ⚠️ 这是**用户自己就能改**的问题（换个名字），报 500 有两个坏处：
 *    ① 农户不知道该干什么；② 运维会去翻日志找一个并不存在的故障。
 */
// 守：同园同名片区抛 VALIDATION_FAILED、话术点名重名、fieldErrors 指到 /label，换名字就能建；红了 = 用户看到「服务端出错了」
test('片区重名要给"用户能自己改"的错，不是 500', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })
  const ctx = { farmId, userId, operationId: randomUUID() }

  await svc.create(ctx, { kind: 'block', parentId: farmId, label: '北片区' })

  await assert.rejects(
    () => svc.create({ ...ctx, operationId: randomUUID() }, { kind: 'block', parentId: farmId, label: '北片区' }),
    (e: unknown) => {
      // ⚠️ 必须是"能自己改"的那一类，不是 INTERNAL
      assert.ok(e instanceof ApiError, '应当是 ApiError，不是裸的 DatabaseError')
      assert.equal(e.code, 'VALIDATION_FAILED')
      assert.match(e.message, /北片区/, '话术要点出是哪个名字重了')
      const fe = (e.details as { fieldErrors: { path: string }[] }).fieldErrors
      assert.equal(fe[0]?.path, '/label', '要指到「名字」那一格上')
      return true
    }
  )

  // ⚠️ **同一个园子里换个名字就行** —— 别把整条路堵死
  const ok = await svc.create({ ...ctx, operationId: randomUUID() }, { kind: 'block', parentId: farmId, label: '南片区' })
  assert.ok(ok.id, '换个名字应当能建上')
  await pool.end()
})

/**
 * 树的描述词条与健康状态。
 *
 * ⚠️ 这条是**用户报的 bug**：建树页那 8 个词条一直标着"还没存"，
 *    而后端 `scopes.traits` 列其实一直都在。只补前端不验后端等于没做 ——
 *    要证明"真的落库了、且读得回来"。
 */
// 守：traits 落库并读得回，存前做去重去空白（' 需施肥 '→'需施肥'、重复的只留一个），健康状态同存；红了 = 建树页那 8 个词条永远显示"还没存"
test('树的描述词条 + 健康状态：能落库、读得回、去重去空白', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })

  const made = await svc.create({ farmId, userId, operationId: randomUUID() }, {
    kind: 'tree', parentId: blockId, label: 'DP-2026-001', cultivar: null,
  })
  const before = (await svc.get(farmId, made.id))!
  assert.deepEqual(before.traits, [], '新建时 traits 是空数组（不是 null）')
  assert.equal(before.reportedHealth, null)

  await svc.replace({ farmId, userId, operationId: randomUUID() }, made.id, before.version, {
    traits: ['生长良好', ' 需施肥 ', '果实饱满', '生长良好'],
    reportedHealth: 'normal',
  })

  const after = (await svc.get(farmId, made.id))!
  // ⚠️ 去重 + 去空白：`' 需施肥 '` 要变成 `'需施肥'`，重复的「生长良好」只留一个
  assert.deepEqual(after.traits, ['生长良好', '需施肥', '果实饱满'])
  assert.equal(after.reportedHealth, 'normal')
  await pool.end()
})

// 守：'健康' 这种词表外取值抛 VALIDATION_FAILED；红了 = 数据库 CHECK 把它变成 500，农户看到「服务端出错了」
test('树的健康状态：不在词表里就拒（中文话术，不是 500）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId, blockId } = await seed(pool)
  const svc = new ScopeService({ pool, today: () => '2026-03-10' })
  const made = await svc.create({ farmId, userId, operationId: randomUUID() }, {
    kind: 'tree', parentId: blockId, label: 'DP-2026-002', cultivar: null,
  })
  const cur = (await svc.get(farmId, made.id))!

  await assert.rejects(
    () => svc.replace({ farmId, userId, operationId: randomUUID() }, made.id, cur.version, {
      reportedHealth: '健康' as unknown as string,
    }),
    (e: unknown) => e instanceof ApiError && e.code === 'VALIDATION_FAILED'
  )
  await pool.end()
})
