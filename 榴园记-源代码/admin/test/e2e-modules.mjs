/**
 * 新模块的**端到端**：来源库 → 政策 → 行情 → 区域观测 → 发布 → 操作记录。
 *
 * ⚠️ 跟 `e2e.mjs` 分工：那套走的是**农事建议**那条主线（含守门、本地拦截、服务端字段错误）。
 *    这套走的是**这一轮新加的七块**，验的是"后台能录、能发、能查"，一件一件点真按钮。
 * ⚠️ 单测/接口测绿 ≠ 界面绿：接口全过而界面上保存按钮点不动这种事，
 *    只有真在页面里点一遍才会露出来（这轮就踩到过 4 个这种问题）。
 *
 * 跑法：npm run test:e2e（会连着跑 e2e.mjs 和这一份）
 * 前置：后端 18090 起着，admin dev server 4398 起着。
 */
// 会写：`sources` / `market_prices` / `region_observations`（本次 STAMP 各 1~2 行）+ 一条已审定的 `content_items`（政策）+ 一次发布。
// 会删：跑完调 `cleanup()`，用管理接口 DELETE 掉本次的价格/观测/来源；**政策只能作废不能删**。
//   ⚠️ 作废件仍会进签名包，所以收尾还得手工跑 `purge-test-content.ts` 再在后台点一次发布。
// 退出码：0 = 七步全过；1 = 任一步失败（失败时会把最后看到的页面文字打出来）。
import assert from 'node:assert/strict'

import { clickByText, fillByLabel, open } from './cdp.mjs'

const ADMIN_URL = process.env.ADMIN_URL ?? 'http://localhost:4398/'
const EMAIL = process.env.E2E_EMAIL ?? 'boss@xx.local'
const PASSWORD = process.env.E2E_PASSWORD ?? 'Str0ng-Passw0rd-2026'

const STAMP = Date.now()
const SOURCE_REF = `《端到端测试手册》${STAMP}`
const POLICY_TITLE = `端到端政策${STAMP}`
const VARIETY = `端到端品种${STAMP}`
const OBS_SUBJECT = `端到端病害${STAMP}`

/**
 * 删本轮测试造的数据。
 * ⚠️ 用管理接口删（价格/观测/来源都有 DELETE 接口；内容没有删除接口，只能作废，
 *    但测试内容本来就是"未审定/已作废"，不会进包 —— 这里按标题清掉"未发布"的）。
 */
async function cleanup() {
  const origin = new URL(ADMIN_URL).origin
  const API = `${origin}/api/v1/admin`
  // ⚠️ 自己登一次拿 token：不依赖浏览器里的登录态（清理要在任何环境下都能跑）
  const loginRes = await fetch(`${API}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  })
  if (!loginRes.ok) return
  const token = (await loginRes.json()).data.token
  const del = async (path) => {
    const r = await fetch(`${API}${path}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })
    return r.ok
  }
  const get = async (path) => {
    const r = await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${token}` } })
    return r.ok ? (await r.json()).data.items : []
  }
  for (const p of await get('/prices')) {
    if (p.variety === VARIETY) await del(`/prices/${p.id}`)
  }
  for (const o of await get('/observations')) {
    if (o.subject === OBS_SUBJECT) await del(`/observations/${o.id}`)
  }
  for (const s of await get('/sources')) {
    if (s.ref === SOURCE_REF) await del(`/sources/${s.id}`)
  }
  /**
   * ⚠️ 政策/资讯**没有删除接口**（只能作废）。这条测试政策是"已审定"的，
   *    留着就会进签名包 → 手机上出现"端到端政策…"。
   *    作废它：指一条现有的政策/资讯当替代条目，包就不收它了。
   */
  const contents = await get(`/content?kind=policy`)
  const mine = contents.find((c) => c.title === POLICY_TITLE)
  if (mine !== undefined) {
    const other = contents.find((c) => c.id !== mine.id && c.status !== 'deprecated')
    if (other !== undefined) {
      await fetch(`${API}/content/${mine.id}/deprecate`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ supersededBy: other.id }),
      })
    }
  }
}

const b = await open(ADMIN_URL)
b.answerDialogs([])
/** 进度标记：打印 `01. 登录` 这种序号，只是让人看得懂日志，不参与判定 */
let step = 0
const at = (what) => {
  step += 1
  console.log(`  ${String(step).padStart(2, '0')}. ${what}`)
}

/** 点侧栏进某个模块（走真实链接） */
async function goModule(key) {
  const ok = await b.evaluate(`
    const a = [...document.querySelectorAll('a.nav')].find((x) => x.getAttribute('href') === ${JSON.stringify(`#/${key}`)})
    if (!a) return false
    a.click()
    return true
  `)
  assert.equal(ok, true, `侧栏里没有 ${key}`)
  await b.waitFor(`document.body.innerText.includes(${JSON.stringify(MODULE_HEAD[key])})`, `进到 ${key}`)
}

const MODULE_HEAD = {
  sources: '来源库',
  policy: '政策',
  market: '行情',
  observations: '区域观测',
  publish: '发布',
  audit: '操作记录',
}

const text = () => b.evaluate('return document.body.innerText')
const has = async (s) => (await text()).includes(s)

try {
  /* ── ① 登录 ── */
  at('登录')
  await b.goto(ADMIN_URL)
  await b.waitFor('document.body.innerText.length > 30', '页面渲染出来')
  if (!(await b.evaluate('return document.querySelector(".who-n") !== null'))) {
    await b.evaluate(fillByLabel('邮箱', EMAIL))
    await b.evaluate(fillByLabel('密码', PASSWORD))
    await b.evaluate(clickByText('登录'))
    await b.waitFor('document.querySelector(".who-n") !== null', '进主界面', 12000)
  }

  /* ── ② 来源库：加一条 ── */
  at('来源库：加一条来源')
  await goModule('sources')
  await b.evaluate(clickByText('加一条来源'))
  await b.waitFor('document.querySelector(".card") !== null', '来源表单打开')
  await b.evaluate(fillByLabel('资料名', SOURCE_REF))
  await b.evaluate(fillByLabel('资料日期', '2023-06-01'))
  await b.evaluate(fillByLabel('机构', 'xx区农技站'))
  await b.evaluate(clickByText('保存'))
  await b.waitFor(`document.body.innerText.includes(${JSON.stringify(SOURCE_REF)})`, '来源出现在列表里', 12000)
  console.log('     已加进来源库')

  /* ── ③ 政策：新建 → 提交 → 审定 ── */
  at('政策：新建一条（含摘要 / 标签 / 文件日期）')
  await goModule('policy')
  await b.evaluate(clickByText('新建一条'))
  await b.waitFor('document.querySelector(".edit") !== null', '编辑抽屉打开')
  await b.evaluate(fillByLabel('标题', POLICY_TITLE))
  await b.evaluate(fillByLabel('摘要', '一句话说清这条政策讲什么'))
  await b.evaluate(fillByLabel('标签', '政策解读'))
  await b.evaluate(fillByLabel('文件日期', '2026-08-01'))
  await b.evaluate(fillByLabel('正文', '第一段讲背景。\n第二段讲怎么办。'))
  await b.evaluate(fillByLabel('来源（要指得到）', SOURCE_REF))
  await b.evaluate(fillByLabel('来源日期', '2026-08-01'))
  await b.evaluate(fillByLabel('来源类型', 'institute'))
  await b.evaluate(clickByText('保存'))
  await b.waitFor(`document.body.innerText.includes(${JSON.stringify(POLICY_TITLE)})`, '政策出现在列表里', 12000)
  assert.equal(await has('草稿'), true, '新建的政策应当是草稿')

  at('政策：提交审定 → 审定（写谁签的字）')
  const submitOk = await b.evaluate(`
    const tr = [...document.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(POLICY_TITLE)}))
    if (!tr) return 'no-row'
    const btn = [...tr.querySelectorAll('button')].find((x) => x.textContent.includes('提交审定'))
    if (!btn) return 'no-btn'
    btn.click()
    return true
  `)
  assert.equal(submitOk, true, `提交审定点不到：${submitOk}`)
  await b.waitFor(
    `const tr = [...document.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(POLICY_TITLE)}))
return tr !== undefined && tr.innerText.includes('待审定')`,
    '状态变成待审定',
    12000
  )

  /**
   * ⚠️ 审定要答**三个** prompt：审定人 → 单位 → 剂量（没有就留空）。
   *    少答一个就轮不到后面的（第一版答成 [null,null] = 两次取消 → 什么都没发生，
   *    而现象只是"状态没变"，看不出是 prompt 没答完）。
   */
  b.answerDialogs(['李技术员', 'xx区农技站', ''])
  const reviewOk = await b.evaluate(`
    const tr = [...document.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(POLICY_TITLE)}))
    const btn = [...tr.querySelectorAll('button')].find((x) => x.textContent.trim() === '审定')
    if (!btn) return 'no-btn'
    btn.click()
    return true
  `)
  assert.equal(reviewOk, true, `审定点不到：${reviewOk}`)
  await b.waitFor(
    `const tr = [...document.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(POLICY_TITLE)}))
return tr !== undefined && tr.innerText.includes('已审定')`,
    '状态变成已审定',
    15000
  )
  console.log('     政策已审定')

  /* ── ④ 行情：录两条，看涨跌 ── */
  at('行情：录一条报价')
  await goModule('market')
  await b.evaluate(clickByText('录一条报价'))
  await b.waitFor('document.querySelector(".card") !== null', '行情表单打开')
  await b.evaluate(fillByLabel('品种', VARIETY))
  await b.evaluate(fillByLabel('价格', '3.60'))
  await b.evaluate(fillByLabel('报价日期', '2026-08-01'))
  await b.evaluate(fillByLabel('报价来源', '端到端测试市场'))
  await b.evaluate(clickByText('保存'))
  await b.waitFor(`document.body.innerText.includes(${JSON.stringify(VARIETY)})`, '报价出现在列表里', 12000)

  at('行情：再录一条更晚的，涨跌要算出来')
  await b.evaluate(clickByText('录一条报价'))
  await b.waitFor('document.querySelector(".card") !== null', '行情表单打开')
  await b.evaluate(fillByLabel('品种', VARIETY))
  await b.evaluate(fillByLabel('价格', '3.85'))
  await b.evaluate(fillByLabel('报价日期', '2026-08-05'))
  await b.evaluate(fillByLabel('报价来源', '端到端测试市场'))
  await b.evaluate(clickByText('保存'))
  await b.waitFor(
    `const tr = [...document.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(VARIETY)}) && r.innerText.includes('3.85'))
return tr !== undefined && tr.innerText.includes('+0.25')`,
    '新报价那一行显示 +0.25',
    12000
  )
  console.log('     两条报价，涨跌 +0.25')

  /* ── ⑤ 区域观测：记一条 → 标为已发布 ── */
  at('区域观测：记一条')
  await goModule('observations')
  await b.evaluate(clickByText('记一条观测'))
  await b.waitFor('document.querySelector(".card") !== null', '观测表单打开')
  await b.evaluate(fillByLabel('对象', OBS_SUBJECT))
  await b.evaluate(fillByLabel('观测日期', '2026-08-10'))
  await b.evaluate(fillByLabel('来源', '本站巡查'))
  await b.evaluate(fillByLabel('说明', '园里发现病果，建议及时摘除。'))
  await b.evaluate(clickByText('保存'))
  await b.waitFor(`document.body.innerText.includes(${JSON.stringify(OBS_SUBJECT)})`, '观测出现在列表里', 12000)
  assert.equal(await has('草稿'), true, '刚记的观测应当是草稿')

  at('区域观测：标为已发布（会弹确认）')
  b.answerDialogs(['']) // 确认框：随便给个文本，只要点确定
  const pubOk = await b.evaluate(`
    const tr = [...document.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(OBS_SUBJECT)}))
    const btn = [...tr.querySelectorAll('button')].find((x) => x.textContent.includes('标为已发布'))
    if (!btn) return 'no-btn'
    btn.click()
    return true
  `)
  assert.equal(pubOk, true, `标为已发布点不到：${pubOk}`)
  await b.waitFor(
    `const tr = [...document.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(OBS_SUBJECT)}))
return tr !== undefined && tr.innerText.includes('已发布')`,
    '状态变成已发布',
    12000
  )

  /* ── ⑥ 发布：真的发一次 ── */
  at('发布：点发布（写一句说明）')
  await goModule('publish')
  /**
   * ⚠️ **先等列表读完再读版本号**：第一版直接读页面文字，
   *    接口还没回就把 `beforeVersion` 读成 0 —— 于是"等版本变大"这个条件
   *    被**本来就显示着的旧版本**满足了，发布失败也照样过（实测：一个 failed 任务被漏掉）。
   * ⚠️ 而且断言必须是**恰好 +1**："> 旧版本"挡不住"这次什么都没发出去"。
   */
  await b.waitFor(
    `document.body.innerText.includes('当前') || document.body.innerText.includes('还没发过')`,
    '发布记录读出来',
    15000
  )
  const beforeText = await text()
  const beforeMatch = beforeText.match(/v(\d+)\s*\n?\s*当前/)
  const beforeVersion = beforeMatch === null ? 0 : Number(beforeMatch[1])
  /**
   * ⚠️ 发布现在会弹**两个**对话框：先 `confirm`（整包替换，影响面最大的动作），
   *    再 `prompt`（写说明）。只给一个答案的话，第二个会被当成"取消"。
   *    `answerDialogs` 按顺序消费：先给确认框一个任意文本（= 确定），再给说明。
   */
  b.answerDialogs(['', `端到端跑一次 ${STAMP}`])
  await b.evaluate(clickByText('发布现在这版'))
  // ⚠️ 发布是"排队"，签名在 worker 里做 —— 要等新版本出现在发布记录里
  await b.waitFor(
    `const t = document.body.innerText
const m = t.match(/v(\\d+)\\s*\\n?\\s*当前/)
return m !== null && Number(m[1]) === ${beforeVersion + 1}`,
    `新版本 v${beforeVersion + 1} 出现在发布记录里`,
    40000
  )
  /**
   * ⚠️ 看的是**最新那一条**任务，不是"整页有没有失败"：
   *    这一页是历史列表，以前失败过的任务会一直留着（那是应该的）。
   *    列表按时间倒序，所以第一条就是刚发的这次。
   */
  const newestJob = await b.evaluate(`
    const t = document.body.innerText
    const i = t.indexOf('最近的发布请求')
    return i < 0 ? '' : t.slice(i, i + 120)
  `)
  assert.match(newestJob, /成功/, `最新那条发布任务不是成功：${newestJob}`)
  console.log(`     已发布，版本从 v${beforeVersion} 前进到 v${beforeVersion + 1}`)

  /* ── ⑦ 操作记录：刚才做的每一步都能查到 ── */
  at('操作记录：刚才每一步都留了痕')
  await goModule('audit')
  // ⚠️ 等表格真的渲染出来再断言：这一步原来不等，直接读 innerText —— 空页面也能"匹配"到
  await b.waitFor(
    `document.querySelectorAll('table.ct tbody tr').length > 0`,
    '操作记录列表渲染出来',
    15000
  )
  for (const [action, what] of [
    ['加来源', '来源'],
    ['新建内容', '政策'],
    ['审定', '政策'],
    ['录行情', '行情'],
    ['记观测', '观测'],
    ['排了一次发布', '发布'],
  ]) {
    /**
     * ⚠️ **必须在同一行里同时命中**：原来查的是整页文本里的两个 `includes`，
     *    它们可以来自**两条不同的记录**（比如页面上任何一条邮箱记录 + 任意一处
     *    "审定"字样）—— "这条动作的记录存在"其实没被验证。
     *    审计表一行一条，所以按行匹配。
     */
    const found = await b.evaluate(`
      const rows = [...document.querySelectorAll('table.ct tbody tr')]
      const want = ${JSON.stringify(action)}
      const mail = ${JSON.stringify(EMAIL)}
      return rows.some((tr) => tr.innerText.includes(want) && tr.innerText.includes(mail))
    `)
    assert.equal(found, true, `操作记录里找不到「${action}」（${what}）`)
  }
  console.log('     6 类动作都在记录里')

  /**
   * ⚠️ **必须自己清理**：以前只打印几行 DELETE SQL 让人'可选'去跑 ——
   *    实测跑了几轮之后，测试政策/观测/行情全进了**签名包**，
   *    农户手机上会看到"端到端政策1792…"这种测试数据。
   *    现在跑完就地删掉（它们都带着本次 STAMP，不会误删别的东西）。
   */
  console.log('\n新模块端到端：全过')
  await cleanup()
  /**
   * ⚠️ 作废**不足以**让它离开签名包：`buildNotices` 对 `deprecated` 也照发
   *    （端上靠 `isVisible` 隐藏）。所以内容那一条要另外删 —— 见清理脚本。
   */
  console.log('测试数据已清理（价格/观测/来源已删）')
  console.log('⚠️ 测试政策已作废，但作废的内容仍会进包 —— 跑完这轮请执行：')
  console.log('   cd backend && node --experimental-strip-types scripts/purge-test-content.ts')
  console.log('   然后在后台点一次「发布」')
} catch (e) {
  console.error('\n✖ 失败：', e instanceof Error ? e.message : String(e))
  console.error('最后看到的页面文字：\n', (await text()).slice(0, 800))
  await b.close()
  process.exit(1)
}

await b.close()
