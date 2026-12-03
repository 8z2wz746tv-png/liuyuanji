/**
 * 发布链路的端到端测试。**这里验的是"发出去的东西手机肯不肯收"**。
 *
 * ⚠️ 为什么不用假数据验签：端上（`src/domain/kbVerify.ts`）验的是
 *    **`stableJson` 出来的原始字节**。测试里若自己 `JSON.stringify` 一遍再验，
 *    验的就是"我重新序列化的那份"——键顺序一变两边结论就不同，
 *    而真实链路上会出现"测试通过、手机拒收"。所以这里**按发布那条路序列化+签名**，
 *    再**用同一串字节**验。
 *
 * ⚠️ 队列那一跳在这里**手动驱动**（直接调 `PublishService.run`）：pg-boss 的消费者
 *    要单独一个进程，测试里起不了。跳过的只是"谁把 jobId 递给 worker"。
 *
 */
import assert from 'node:assert/strict'
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { test } from 'node:test'

import { KB_PUBLIC_KEY, lintAdvice } from '@shiliu/contracts'
import { Pool } from 'pg'

import { buildApp } from '../../src/app.ts'
import { seedKbAdvice } from '../../src/modules/admin/kb-seed.ts'
import { assertKeyMatchesApp, PublishService, signPackage, toAdvice, toLintable } from '../../src/modules/admin/publish.ts'
import { AdminService } from '../../src/modules/admin/service.ts'
import { DevSmsProvider } from '../../src/modules/auth/sms.ts'
import { withTx } from '../../src/shared/tx.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const PASSWORD = 'Str0ng-Passw0rd-2026'

/** 发布集合的口径，跟 `publish.ts` 里那条谓词一致 */
const PUBLISHABLE_SQL = `kind = 'advice' AND status IN ('unreviewed', 'expert_approved', 'deprecated')`

/** @returns 随机假 IP，填 `remoteAddress`，避开每 IP 的限流（不绕过，只是不撞） */
function randIp(): string {
  return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`
}

/** 一对**测试自己造的**密钥。生产用的是 App 里烧的那把（函数默认值） */
function testKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privB64: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' })).toString('base64'),
    pubB64: Buffer.from(publicKey.export({ type: 'spki', format: 'der' })).subarray(12).toString('base64'),
  }
}

/** 用 raw ed25519 公钥验签（端上补 SPKI 头那套，等价实现） */
function verifyRaw(pubRawB64: string, bytes: Buffer, sigB64: string): boolean {
  const SPKI_PREFIX = Buffer.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00])
  const key = createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(pubRawB64, 'base64')]),
    format: 'der',
    type: 'spki',
  })
  return verify(null, bytes, key, Buffer.from(sigB64, 'base64'))
}

interface Ctx {
  pool: Pool
  app: Awaited<ReturnType<typeof buildApp>>
  token: string
  adminId: string
  email: string
}

/**
 * 每个用例的开场：连库 + 建 app + 建管理员换 token，另开一条超级用户连接做收尾。
 * @param t node:test 上下文，没有 DATABASE_URL_TEST 时用它 skip
 * @returns `{ pool, app, token, adminId, email }`，或 null（已 skip）
 */
async function setup(t: { skip: (s: string) => void; after: (fn: () => Promise<void>) => void }): Promise<Ctx | null> {
  if (!url) {
    t.skip('没有 DATABASE_URL_TEST')
    return null
  }
  const pool = new Pool({ connectionString: url, max: 6 })
  const app = await buildApp({ config: testConfig(), pool, sms: new DevSmsProvider(), db: null })
  const email = `p${Date.now()}${Math.floor(Math.random() * 1e6)}@test.local`
  const adminId = await new AdminService({ pool }).create(email, PASSWORD, '测试站长')
  const login = await app.inject({
    method: 'POST', url: '/api/v1/admin/login', remoteAddress: randIp(), payload: { email, password: PASSWORD },
  })
  assert.equal(login.statusCode, 200, login.body)
  const token = (login.json() as { data: { token: string } }).data.token

  /**
   * ⚠️ 收尾要删干净。`content_releases` 对应用角色**只有 SELECT/INSERT**
   *    （那是账，设计如此），所以测试造的用超级用户删 —— 不清的话
   *    下一轮 `nextVersion` 会接着往上走，`/api/v1/kb` 也会发上一轮的包。
   */
  const superPool = new Pool({ connectionString: process.env.DATABASE_URL_SUPER ?? url, max: 1 })
  t.after(async () => {
    await superPool.query(`DELETE FROM content_releases WHERE released_by = $1`, [adminId])
    await superPool.query(`DELETE FROM content_publish_jobs WHERE requested_by = $1`, [adminId])
    await superPool.query(`DELETE FROM content_items WHERE created_by = $1`, [adminId])
    await superPool.query(`UPDATE content_items SET superseded_by = NULL, status = 'unreviewed' WHERE kb_id LIKE 't-%'`)
    await superPool.query(`DELETE FROM content_items WHERE kb_id LIKE 't-%'`)
    /**
     * ⚠️ **整包那个用例会经后台接口录行情和观测** —— 不清的话它们会一直攒在库里，
     *    而且会跟着签名包发到手机上（实测：开发库里留了十几条"整包品种…"）。
     *    按 `created_by` 删，只删自己造的。
     */
    await superPool.query(`DELETE FROM market_prices WHERE created_by = $1`, [adminId])
    await superPool.query(`DELETE FROM region_observations WHERE created_by = $1`, [adminId])
    await superPool.query(`DELETE FROM sources WHERE created_by = $1`, [adminId])
    await superPool.query(`DELETE FROM admin_users WHERE email = $1`, [email])
    await superPool.end()
    await app.close()
    await pool.end()
  })

  return { pool, app, token, adminId, email }
}

/**
 * 全库「可发布」的条目数，口径跟 `publish.ts` 里那条谓词一致。
 * ⚠️ 只能当参考：`content_items` 是所有测试文件共用的，并行时会漂
 * @returns 条数
 */
async function publishableCount(pool: Pool): Promise<number> {
  const r = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM content_items WHERE ${PUBLISHABLE_SQL}`)
  return Number(r.rows[0]!.n)
}

/** 直接写库造一条条目（绕过服务端是为了把状态设成指定的那个） */
async function mkEntry(
  pool: Pool,
  adminId: string,
  kbId: string,
  over: { body?: string; status?: string; supersededBy?: string | null } = {}
): Promise<string> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO content_items
       (id, kb_id, kind, title, body, stages, region, advice_kind, source_ref, source_date, source_type,
        status, superseded_by, created_by)
     VALUES (gen_random_uuid(), $1, 'advice', '测试条目', $2, ARRAY['ripe'], 'xx', 'operation',
             '《手册》p1', '2023-06-01', 'manual', $3, $4, $5)
     RETURNING id`,
    [kbId, over.body ?? '土表发白了再浇。', over.status ?? 'unreviewed', over.supersededBy ?? null, adminId]
  )
  return r.rows[0]!.id
}

/**
 * 把签名包里的 payload 解出来看条目。
 * @param payloadB64 信封里的 `payload`（base64 的 UTF-8 JSON）
 * @returns 条目数组；`id` 是 `kb_id`，不是数据库主键
 */
function entryIds(payloadB64: string): { id: string; reviewed: string; stages: string[] }[] {
  const pkg = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8')) as { entries: never[] }
  return pkg.entries
}

// 守的是：排任务→worker 签名→`/api/v1/kb` 下发，三处的版本号与签名都对得上。
// 红了 = 手机收到的包验不过签，或发出去的版本不是这次要发的那个
test('发布：排任务 → worker 签 → /api/v1/kb 发出去，签名对得上', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { privB64, pubB64 } = testKeyPair()
  const publish = new PublishService(s.pool)
  const ourKbId = `t-pub-${Date.now()}`
  await mkEntry(s.pool, s.adminId, ourKbId)

  const { jobId, targetVersion } = await publish.enqueue('kb', s.adminId, '测试发布')
  const run = await publish.run(jobId, privB64, pubB64)
  assert.equal(run.version, targetVersion)
  assert.ok(run.entries > 0, '整包合计不该是 0')

  const jobs = await publish.listJobs('kb')
  assert.equal(jobs[0]!.status, 'ok')
  assert.equal(jobs[0]!.error, null)

  const res = await s.app.inject({ method: 'GET', url: '/api/v1/kb', remoteAddress: randIp() })
  assert.equal(res.statusCode, 200, res.body)
  const env = (res.json() as { data: { payload: string; sig: string } }).data
  const bytes = Buffer.from(env.payload, 'base64')
  assert.equal(verifyRaw(pubB64, bytes, env.sig), true, '签名必须能被公钥验过')

  const pkg = JSON.parse(bytes.toString('utf8')) as { version: number; entries: { stages: string[] }[] }
  assert.equal(pkg.version, targetVersion)
  /**
   * ⚠️ **不能断言"包里条数 == 全库可发布条数"**：`content_items` 是**所有测试文件共用**的，
   *    别的文件在并行建/删可发布条目，这个计数必然漂
   *    （实测：单跑绿，全量跑 24 != 25）。
   *    改成按 **id** 断言：我们自己造的那条必须在、且每条都有期别 —— 这两件事不受别人影响。
   */
  assert.ok(entryIds(env.payload).some((e) => e.id === ourKbId), `包里必须有我们造的那条 ${ourKbId}`)
  assert.ok(pkg.entries.every((e) => Array.isArray(e.stages) && e.stages.length > 0), '每条都要有期别')
})

// 守的是：payload 改一个字签名就验不过。红了 = 签名形同虚设，包能被中间人改
test('改一个字节就验不过（签名真的在防篡改）', () => {
  const { privB64, pubB64 } = testKeyPair()
  const env = signPackage(
    {
      entries: [
        {
          id: 'x',
          stages: ['ripe' as const],
          region: 'xx',
          kind: 'operation' as const,
          text: '正常正文',
          source: { type: 'manual' as const, ref: 'r', date: '2024-01-01' },
          reviewed: 'unreviewed' as const,
        },
      ],
    },
    1,
    privB64,
    new Date('2026-01-01T00:00:00Z')
  )
  const bytes = Buffer.from(env.payload, 'base64')
  assert.equal(verifyRaw(pubB64, bytes, env.sig), true)
  const tampered = Buffer.from(bytes.toString('utf8').replace('正常正文', '改过的正文'), 'utf8')
  assert.equal(verifyRaw(pubB64, tampered, env.sig), false, '改一个字节必须验不过')
})

// 守的是：`assertKeyMatchesApp` 会拿真机里烧的那把公钥去比，不一致就抛。
// 红了 = 配错密钥也能发，结果每台手机都拒收
test('签名密钥跟 App 里那把对不上 → 当场拒绝', () => {
  const { privB64, pubB64 } = testKeyPair()
  assert.throws(() => assertKeyMatchesApp(privB64, KB_PUBLIC_KEY), /对不上/)
  assert.doesNotThrow(() => assertKeyMatchesApp(privB64, pubB64))
})

// 守的是：没配密钥时任务落成 failed 且 error 写清原因。
// 红了 = 后台点了发布没反应，运维只能去翻队列
test('worker 没配签名密钥 → 任务记成 failed，而且**写明原因**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const publish = new PublishService(s.pool)
  await mkEntry(s.pool, s.adminId, `t-nokey-${Date.now()}`)
  const { jobId } = await publish.enqueue('kb', s.adminId, null)

  await assert.rejects(() => publish.run(jobId, null), /没配签名密钥/)
  const jobs = await publish.listJobs('kb')
  assert.equal(jobs[0]!.status, 'failed')
  // ⚠️ 界面靠 error 说明"点完为什么没反应"。它空了就只能去翻队列
  assert.match(jobs[0]!.error ?? '', /没配签名密钥/)
})

// 守的是：发布集合包含 unreviewed / expert_approved / deprecated，草稿不进包。
// 红了 = 作废条目留在手机上看不见又删不掉，或草稿提前曝光
test('整包替换：作废的要发、草稿不发', async (t) => {
  const s = await setup(t)
  if (!s) return
  const stamp = Date.now()
  const a = await mkEntry(s.pool, s.adminId, `t-a-${stamp}`)
  await mkEntry(s.pool, s.adminId, `t-b-${stamp}`, { status: 'deprecated', supersededBy: a })
  await mkEntry(s.pool, s.adminId, `t-draft-${stamp}`, { status: 'draft' })
  const expected = await publishableCount(s.pool)

  const { privB64, pubB64 } = testKeyPair()
  const publish = new PublishService(s.pool)
  const { jobId } = await publish.enqueue('kb', s.adminId, null)
  await publish.run(jobId, privB64, pubB64)
  const env = await publish.latestEnvelope('kb')
  const entries = entryIds(env!.payload)
  const mine = entries.filter((e) => e.id.startsWith('t-'))
  // ⚠️ 作废的要发：端上 `isVisible` 不展示它，效果跟删掉一样；
  //    而发出去才能让守门规则④（废弃必须指路）在发布这一关继续咬人
  assert.deepEqual(
    mine.map((e) => `${e.id}:${e.reviewed}`).sort(),
    [`t-a-${stamp}:unreviewed`, `t-b-${stamp}:deprecated`]
  )
})

// 守的是：可发布集合为空时拒绝发布。红了 = 空包发下去把农户手机上的建议清空
test('一条能发的都没有 → 拒绝（空包会把农户手机上的建议清空）', async (t) => {
  const s = await setup(t)
  if (!s) return
  /**
   * ⚠️ **不去动真库**：原来这条用例在事务里 `UPDATE content_items` + `DELETE` 全表
   *    造"空库"，再回滚 —— 但并行跑时它会锁住整张表、让别的用例拿到被改过的数据，
   *    是全量跑时序性假失败的现成来源（实测：同一条在单跑绿、全量跑红过一次）。
   *    改成给 `enqueue` 传一个**只返回空集的 stub**：验的是"空包拒绝"这个判断本身，
   *    跟库里有没有数据无关。
   */
  const emptyDb = {
    query: async () => ({ rows: [], rowCount: 0 }),
  } as unknown as Parameters<PublishService['enqueue']>[3]
  const publish = new PublishService(s.pool)
  await assert.rejects(
    () => publish.enqueue('kb', s.adminId, null, emptyDb),
    /一条可发布的内容都没有/
  )
})

// 守的是：守门在发布这一关也会跑，带剂量的条目挡住整次发布并把原因记进 job。
// 红了 = 违规内容能绕过录入环节、从发布口子溜到手机上
test('发布这一关也跑守门：正文带剂量的条目挡住发布', async (t) => {
  const s = await setup(t)
  if (!s) return
  const kbId = `t-bad-${Date.now()}`
  await mkEntry(s.pool, s.adminId, kbId, { body: '喷 0.3% 磷酸二氢钾。' })

  const rows = (
    await s.pool.query(
      // ⚠️ 查询列必须跟着 `PublishableRow` 走：漏一列（这里漏过 disease_classes）
      //    会在 `toAdvice` 里变成 `undefined.length`，报错完全指不到真因。
      `SELECT kb_id, body, stages, region, dosage, review, review_org, reviewed_at,
              superseded_by, source_ref, source_date, source_type, advice_kind,
              disease_classes, risk_ids, status
         FROM content_items WHERE kb_id = $1`,
      [kbId]
    )
  ).rows
  const errors = lintAdvice(rows.map((r) => toLintable(toAdvice({ ...r, superseded_kb_id: null }))))
  assert.ok(errors.some((e) => e.includes('剂量')), `守门必须判出来：${JSON.stringify(errors)}`)

  const { privB64, pubB64 } = testKeyPair()
  const publish = new PublishService(s.pool)
  const { jobId } = await publish.enqueue('kb', s.adminId, null)
  await assert.rejects(() => publish.run(jobId, privB64, pubB64), /守门没过/)
  assert.match((await publish.listJobs('kb'))[0]!.error ?? '', /守门/)
})

// 守的是：`seedKbAdvice` 重复跑不会再插、也不会覆盖专家改过的行。
// 红了 = 每次部署都把人工审过的内容冲回内置版本
test('种子：幂等，而且**不覆盖已经改过的行**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const first = await seedKbAdvice(s.pool)
  const second = await seedKbAdvice(s.pool)
  assert.equal(second.inserted, 0, '第二次不该再插')
  assert.ok(second.skipped >= first.inserted)

  const kbId = 'xx-dry-rot-jul'
  const orig = await s.pool.query<{ title: string }>(`SELECT title FROM content_items WHERE kb_id = $1`, [kbId])
  assert.equal(orig.rowCount, 1, '内置那 17 条应该在库里')
  await s.pool.query(`UPDATE content_items SET title = '被专家改过' WHERE kb_id = $1`, [kbId])
  await seedKbAdvice(s.pool)
  const after = await s.pool.query<{ title: string }>(`SELECT title FROM content_items WHERE kb_id = $1`, [kbId])
  assert.equal(after.rows[0]!.title, '被专家改过', '种子不许覆盖已存在的行')
  await s.pool.query(`UPDATE content_items SET title = $2 WHERE kb_id = $1`, [kbId, orig.rows[0]!.title])
})

/**
 * ⚠️ **回归：worker 配了一把"跟 App 对不上"的密钥**。
 *
 *    这种配置错的症状最阴：签名成功、发布记录写着成功、接口 200，
 *    而**每一台手机都拒收**（端上只报一句 `bad_signature`）。
 *    所以发布这一步必须自己比一下公钥，比不过就当场失败。
 */
test('密钥跟 App 对不上 → 任务 failed，而且错误说清是密钥的事', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { privB64 } = testKeyPair()
  const publish = new PublishService(s.pool)
  await mkEntry(s.pool, s.adminId, `t-mismatch-${Date.now()}`)
  const { jobId } = await publish.enqueue('kb', s.adminId, null)

  // 故意拿 App 里那把公钥去比（测试密钥跟它必然不同）
  await assert.rejects(() => publish.run(jobId, privB64, KB_PUBLIC_KEY), /对不上/)
  assert.match((await publish.listJobs('kb'))[0]!.error ?? '', /对不上/)
})

/**
 * ⚠️ **一份包里装四段**：建议 + 政策资讯 + 行情 + 区域观测。
 *
 *    这是 A/B/G 三块"内容真的到手机"的唯一证据 ——
 *    后台录完只是存进库，端上拿到的是**签名包**。所以这里造齐四段、发一次，
 *    再按端上的形状逐段验一遍。
 */
test('整包：建议 + 政策资讯 + 行情 + 区域观测 都在同一个签名包里', async (t) => {
  const s = await setup(t)
  if (!s) return
  const stamp = Date.now()
  const H = { authorization: `Bearer ${s.token}` }

  // ① 建议（后台接口建，走到守门那一整套）
  const advice = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: H, remoteAddress: randIp(),
    payload: {
      kind: 'advice', title: `整包建议${stamp}`, body: '土表发白了再浇。', stages: ['fruit_growth'],
      region: 'xx', adviceKind: 'operation', sourceRef: '《手册》p1', sourceDate: '2023-06-01',
      sourceType: 'manual',
    },
  })
  assert.equal(advice.statusCode, 201, advice.body)

  // ② 政策 / 资讯：⚠️ **必须审定了才发**（它们是官方口吻的东西）
  const notice = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/content', headers: H, remoteAddress: randIp(),
    payload: {
      kind: 'policy', title: `整包政策${stamp}`, body: '第一段。\n\n第二段。', summary: '一句话摘要',
      tag: '政策解读', publishedOn: '2026-08-01', sourceRef: 'xx区农业农村局', sourceDate: '2026-08-01',
      sourceType: 'institute',
    },
  })
  assert.equal(notice.statusCode, 201, notice.body)
  const noticeId = (notice.json() as { data: { id: string } }).data.id
  /// 未审定的**不该进包**：先发一次，确认包里没有它
  const before = await s.app.inject({
    method: 'POST', url: `/api/v1/admin/content/${noticeId}/submit`, headers: H, remoteAddress: randIp(), payload: {},
  })
  assert.equal(before.statusCode, 200, before.body)

  // ③ 行情
  const price = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/prices', headers: H, remoteAddress: randIp(),
    payload: {
      /**
       * ⚠️ 报价日要**比库里任何一条都晚**：`asOf` 取的是全表最新一天，
       *    开发库里只要有一条更晚的报价（实测：手工录的 2026-10-17），
       *    这条断言就会红，而原因是环境不是代码。
       */
      variety: `整包品种${stamp}`, price: '3.85', unit: '元/斤', quotedOn: '2099-01-01',
      sourceRef: '测试市场', sourceDate: '2026-08-20',
    },
  })
  assert.equal(price.statusCode, 201, price.body)

  // ④ 区域观测（要 published 才进包）
  const obs = await s.app.inject({
    method: 'POST', url: '/api/v1/admin/observations', headers: H, remoteAddress: randIp(),
    payload: {
      region: 'xx', kind: 'disease', subject: `整包病害${stamp}`, level: 'high', observedOn: '2026-08-21',
      stages: ['fruit_growth'], detail: '园里发现病果。', sourceRef: '本站巡查', sourceDate: '2026-08-21',
    },
  })
  assert.equal(obs.statusCode, 201, obs.body)
  const obsId = (obs.json() as { data: { id: string } }).data.id
  await s.app.inject({
    method: 'POST', url: `/api/v1/admin/observations/${obsId}/status`, headers: H, remoteAddress: randIp(),
    payload: { status: 'published' },
  })

  const { privB64, pubB64 } = testKeyPair()
  const publish = new PublishService(s.pool)
  const { jobId } = await publish.enqueue('kb', s.adminId, '整包用例')
  await publish.run(jobId, privB64, pubB64)

  const env = await publish.latestEnvelope('kb')
  const pkg = JSON.parse(Buffer.from(env!.payload, 'base64').toString('utf8')) as {
    entries: { id: string; stages: string[] }[]
    notices?: { id: string; title: string; kind: string; body: string[]; minutes: number; reviewed: string }[]
    market?: { asOf: string; items: { variety: string; price: string; change: number | null }[] }
    observations?: { subject: string; level: string }[]
  }

  // ① 建议：一直在
  assert.ok(pkg.entries.every((e) => Array.isArray(e.stages) && e.stages.length > 0))
  /**
   * ② 政策/资讯：**我们这条**未审定的不该在。
   *    ⚠️ 不能断言 `pkg.notices === undefined`：库里可能已经有别人（别的用例、
   *    或开发环境里手工录的）审定过的政策 —— 那样断言会红，而原因是环境不是代码。
   */
  // ⚠️ 按**标题**比，不按 id：建接口回的是主键，而包里 `notices[].id` 是 `kb_id`。
  //    拿主键去比永远不命中 —— 那会变成一条"看着在断言、其实恒真"的假测试。
  assert.equal(
    (pkg.notices ?? []).some((n) => n.title === `整包政策${stamp}`),
    false,
    '未审定的政策不该进包'
  )
  // ③ 行情：算出来的 asOf + change（只有一条报价，所以 change 必须是 null，不是 0）
  const item = pkg.market?.items.find((x) => x.variety === `整包品种${stamp}`)
  assert.ok(item, '行情要进包')
  assert.equal(item.price, '3.85')
  assert.equal(item.change, null, '没有上一次可比时必须给 null，不许填 0')
  assert.equal(pkg.market?.asOf, '2099-01-01', 'asOf 是这批报价里最新的一天')
  // ④ 区域观测：published 的才进
  assert.ok(pkg.observations?.some((o) => o.subject === `整包病害${stamp}`), '已发布的观测要进包')

  // 审定了再发一次 → 这时候政策/资讯才该出现
  await s.app.inject({
    method: 'POST', url: `/api/v1/admin/content/${noticeId}/review`, headers: H, remoteAddress: randIp(),
    payload: { reviewer: '李技术员', reviewOrg: 'xx区农技站' },
  })
  const { jobId: job2 } = await publish.enqueue('kb', s.adminId, '审定后再发')
  await publish.run(job2, privB64, pubB64)
  const pkg2 = JSON.parse(Buffer.from((await publish.latestEnvelope('kb'))!.payload, 'base64').toString('utf8')) as {
    notices?: { title: string; body: string[]; minutes: number; reviewed: string }[]
  }
  const n = (pkg2.notices ?? []).find((x) => x.title === `整包政策${stamp}`)
  assert.ok(n, '审定过的政策要进包')
  // ⚠️ 段落是**后端切好的**（端上不用管分段规则）
  assert.deepEqual(n.body, ['第一段。', '第二段。'])
  assert.equal(n.minutes >= 1, true, '阅读时长是估算值，至少 1 分钟')
  assert.equal(n.reviewed, 'expert-approved')
})
