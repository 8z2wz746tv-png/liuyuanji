/**
 * 后台管理界面的真机（真浏览器）驱动测试。
 *
 * ⚠️ 为什么必须有这个：单测/接口测全绿，**不等于界面绿**。
 *    实测踩过：接口 291 条全过，而界面上保存按钮点了报的是
 *    `must NOT have fewer than 1 characters`（英文、没说哪一格）。
 *    那种问题只有真的在页面里点一遍才会露出来。
 *
 * 跑法：npm run test:e2e（在 admin/ 下）
 * 前置：① 后端 18090 起着  ② admin/ 的 dev server 4398 起着（npm run dev）
 *      ③ 后端 ALLOWED_ORIGINS 里要有 http://localhost:4398，否则登录会被挡
 *        （错误文案是"这个来源不允许访问"，不是"密码不对"）
 */
// 会写：`content_items` 两条（`端到端-xxx` / `替代条目-xxx`），外加一次发布（`content_releases` 多一版，由 worker 真签名）。
//   后台**没有删除接口**，跑完要照脚本末尾那句 SQL 自己清。
// 退出码：0 = 每一步都过；1 = 有任一步失败（或页面出现 500）。
// 步骤：① 登录 → ② 新建(正文带剂量) → ③ 改干净 → ④ 空标题被服务端拦 → ⑤ 提交审定 → ⑥ 审定 →
//   ⑦ 建替代条目 → ⑧ 取消作废 → ⑨ 真作废 → ⑩ 发布并等 worker 签完。
import assert from 'node:assert/strict'

import { clickByText, fillByLabel, open, visibleText } from './cdp.mjs'

/**
 * ⚠️ 地址可以指到别处 —— 这样**同一份用例既验开发服务器、也验打包出来的那份**：
 *    ADMIN_URL=http://localhost:18080/admin/ npm run test:e2e
 *    （18080 = 用 infra 那份镜像起 nginx 时映射的端口）
 */
const ADMIN_URL = process.env.ADMIN_URL ?? 'http://localhost:4398/'
// ⚠️ 账号可覆盖：打包出来那套里的管理员是运维用 CLI 建的，名字跟本机开发那份不一样
const EMAIL = process.env.E2E_EMAIL ?? 'boss@xx.local'
const PASSWORD = process.env.E2E_PASSWORD ?? 'Str0ng-Passw0rd-2026'

/** 每次跑用不同的标题，免得跟上一次的残留混起来 */
const stamp = String(Date.now()).slice(-6)
const TITLE = `端到端-${stamp}`

// 汇总表：每步记 `{name, ok, detail}`，末尾据此算退出码并打印 n/m 步通过
const results = []
function step(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const b = await open(ADMIN_URL)

try {
  /* ── ① 登录 ── */
  await b.goto(ADMIN_URL)
  await b.waitFor(`document.querySelector('input[type=email]') !== null`, '登录表单')
  await b.evaluate(fillByLabel('邮箱', EMAIL))
  await b.evaluate(fillByLabel('密码', PASSWORD))
  await b.evaluate(clickByText('登录'))
  await b.waitFor(`document.body.innerText.includes('农事建议')`, '进入内容界面')

  const who = await b.evaluate(`return document.querySelector('.who-n')?.textContent ?? ''`)
  step('登录后进入内容界面', who.length > 0, `登录人 ${who}`)

  /* ── ② 新建：填一条**正文带剂量**的 ── */
  await b.evaluate(clickByText('新建一条'))
  await b.waitFor(`document.querySelector('.edit') !== null`, '编辑区')
  await b.evaluate(fillByLabel('标题', TITLE))
  await b.evaluate(fillByLabel('正文', '喷 0.3% 磷酸二氢钾。'))
  await b.evaluate(fillByLabel('来源（要指得到）', '《xx石榴栽培手册》2023 版 p42'))
  await b.evaluate(fillByLabel('来源日期', '2023-06-01'))
  await b.evaluate(fillByLabel('建议类型', 'operation'))
  await b.evaluate(fillByLabel('来源类型', 'manual'))
  // ⚠️ 期别是**多选**（一条建议能跨期）。点两个，验证它真能存两个
  await b.evaluate(clickByText('坐果', '.pick'))
  await b.evaluate(clickByText('膨大', '.pick'))
  const picked = await b.evaluate(`return [...document.querySelectorAll('.pick.on')].map((x) => x.textContent.trim()).join(',')`)
  step('期别可以多选', picked.includes('坐果') && picked.includes('膨大'), `选中：${picked}`)

  // ⚠️ 本地守门必须**当场**报出来（不是等提交后）
  await b.waitFor(`document.querySelector('.gate') !== null`, '本地守门提示')
  const gate = await b.evaluate(`return document.querySelector('.gate')?.innerText ?? ''`)
  step('正文带剂量 → 边填边报（本地守门）', gate.includes('0.3%'), gate.split('\n').slice(0, 2).join(' '))

  // ⚠️ 本地判红时保存按钮必须点不动（服务端一样会拒，省一次往返）
  const saveDisabled = await b.evaluate(`
    return [...document.querySelectorAll('.acts button')].find((x) => x.textContent.trim() === '保存')?.disabled ?? null
  `)
  step('守门判红时保存按钮禁用', saveDisabled === true, `disabled=${saveDisabled}`)

  /* ── ③ 改成合规的 → 提示消失、能存 ── */
  await b.evaluate(fillByLabel('正文', '土表发白了再浇，别大水漫灌。'))
  await b.waitFor(`document.querySelector('.gate') === null`, '本地守门提示消失')
  step('正文改干净 → 提示消失', true)

  await b.evaluate(clickByText('保存'))
  await b.waitFor(`document.querySelector('.edit') === null`, '保存后退出编辑区')
  await b.waitFor(`document.body.innerText.includes(${JSON.stringify(TITLE)})`, '列表里出现新条目')
  const rowText = await b.evaluate(`
    const tr = [...document.querySelectorAll('.ct tbody tr')].find((x) => x.innerText.includes(${JSON.stringify(TITLE)}))
    return tr?.innerText.replace(/\\n/g, ' | ') ?? ''
  `)
  step('保存成功，列表里是「草稿」', rowText.includes('草稿'), rowText)
  // ⚠️ 两个期别都要在列表里显示出来 —— 单值 schema 的话这里只会剩一个
  step('两个期别都存进去了', rowText.includes('坐果') && rowText.includes('膨大'), rowText.split('|')[1]?.trim() ?? '')

  /* ── ④ 服务端形状拦截：把标题清空再存 ── */
  await b.evaluate(`
    const tr = [...document.querySelectorAll('.ct tbody tr')].find((x) => x.innerText.includes(${JSON.stringify(TITLE)}))
    tr.querySelector('button').click()
    return true
  `)
  await b.waitFor(`document.querySelector('.edit') !== null`, '编辑区（改）')
  await b.evaluate(fillByLabel('标题', ''))
  await b.evaluate(clickByText('保存'))
  await b.waitFor(`document.querySelector('.srv') !== null`, '服务端错误块')
  const srv = await b.evaluate(`return document.querySelector('.srv')?.innerText ?? ''`)
  // ⚠️ 这一条正是"英文 + 不说哪一格"那个 bug 的回归断言
  step('空标题 → 服务端点名「标题」且是中文', srv.includes('标题') && !/must |fewer than/.test(srv), srv.split('\n').slice(0, 2).join(' '))

  await b.evaluate(fillByLabel('标题', TITLE))
  await b.evaluate(clickByText('保存'))
  await b.waitFor(`document.querySelector('.edit') === null`, '改回标题后保存成功')
  step('标题填回 → 保存通过', true)

  /* ── ⑤ 提交审定 ── */
  await b.evaluate(`
    const tr = [...document.querySelectorAll('.ct tbody tr')].find((x) => x.innerText.includes(${JSON.stringify(TITLE)}))
    const btn = [...tr.querySelectorAll('button')].find((x) => x.textContent.includes('提交审定'))
    if (!btn) throw new Error('没有「提交审定」按钮：' + tr.innerText)
    btn.click()
    return true
  `)
  await b.waitFor(`
    const tr = [...document.querySelectorAll('.ct tbody tr')].find((x) => x.innerText.includes(${JSON.stringify(TITLE)}))
    return tr !== undefined && tr.innerText.includes('待审定')
  `, '状态变成待审定')
  step('提交审定 → 待审定', true)

  /* ── ⑥ 审定（要填审定人；剂量留空） ── */
  // 两个 prompt：审定人姓名 → 单位 →（可选）剂量
  b.answerDialogs(['李技术员', 'xx区农技站', ''])
  await b.evaluate(`
    const tr = [...document.querySelectorAll('.ct tbody tr')].find((x) => x.innerText.includes(${JSON.stringify(TITLE)}))
    const btn = [...tr.querySelectorAll('button')].find((x) => x.textContent.trim() === '审定')
    if (!btn) throw new Error('没有「审定」按钮：' + tr.innerText)
    btn.click()
    return true
  `)
  await b.waitFor(`
    const tr = [...document.querySelectorAll('.ct tbody tr')].find((x) => x.innerText.includes(${JSON.stringify(TITLE)}))
    return tr !== undefined && tr.innerText.includes('已审定') && tr.innerText.includes('李技术员')
  `, '状态变成已审定且记了审定人')
  step('审定 → 已审定 + 记下审定人', true)
  const 审定列 = await b.evaluate(`
    const tr = [...document.querySelectorAll('.ct tbody tr')].find((x) => x.querySelector('.t')?.textContent.trim() === ${JSON.stringify(TITLE)})
    // 用 fromCharCode(10) 换行，不写正则：模板字符串里的反斜杠 n 是**真换行**，
    // 拼进页面表达式会变成斜杠+换行+斜杠 → "Invalid regular expression"（实测踩到）
    return (tr?.innerText ?? '').split(String.fromCharCode(10)).join(' | ')
  `)
  // ⚠️ 单位要一起记下来 —— 发布包里的 review 是 {by, org, date}，缺 org 发不出去
  step('审定人单位也记下了', 审定列.includes('xx区农技站'), 审定列.split('|').slice(3, 6).join(' | ').trim())

  /* ── ⑦ 先建一条替代的（作废**必须指路**，没有替代条目根本不让作废） ── */
  const TITLE2 = `替代条目-${stamp}`
  await b.evaluate(clickByText('新建一条'))
  await b.waitFor(`document.querySelector('.edit') !== null`, '编辑区')
  await b.evaluate(fillByLabel('标题', TITLE2))
  await b.evaluate(fillByLabel('正文', '新的说法：见干见湿。'))
  await b.evaluate(fillByLabel('来源（要指得到）', '《xx石榴栽培手册》2023 版 p44'))
  await b.evaluate(fillByLabel('来源日期', '2023-06-02'))
  await b.evaluate(fillByLabel('建议类型', 'operation'))
  await b.evaluate(fillByLabel('来源类型', 'manual'))
  await b.evaluate(clickByText('膨大', '.pick'))
  await b.evaluate(clickByText('保存'))
  await b.waitFor(`document.body.innerText.includes(${JSON.stringify(TITLE2)})`, '替代条目出现在列表')

  /**
   * ⚠️ 替代条目**必须也提交审定**，否则发布会被守门规则④挡住：
   *    "作废了却指向一条不在包里的条目" —— 指向草稿的话，端上拿到的是
   *    "废弃 → 指向一个不存在的东西"，等于没指路。
   *    这不是 bug，是设计；所以流程上要先把替代条目交上去。
   */
  await b.evaluate(`
    const tr = [...document.querySelectorAll('.ct tbody tr')].find((x) => x.querySelector('.t')?.textContent.trim() === ${JSON.stringify(TITLE2)})
    const btn = [...tr.querySelectorAll('button')].find((x) => x.textContent.includes('提交审定'))
    if (!btn) throw new Error('替代条目没有「提交审定」按钮：' + tr.innerText)
    btn.click()
    return true
  `)
  await b.waitFor(
    `const tr = [...document.querySelectorAll('.ct tbody tr')].find((x) => x.querySelector('.t')?.textContent.trim() === ${JSON.stringify(TITLE2)}); return (tr?.innerText ?? '').includes('待审定')`,
    '替代条目已提交'
  )

  // ⚠️ 必须**按标题那一格精确匹配**。用 `tr.innerText.includes(标题)` 会踩子串：
  //    `端到端-123` 是 `端到端-替代-123` 的前缀，`.find()` 就选中了错的那一行 ——
  //    实测踩到，结果作废掉的是替代条目本身
  const 找行 = (n) => `[...document.querySelectorAll('.ct tbody tr')].find((x) => x.querySelector('.t')?.textContent.trim() === ${JSON.stringify(n)})`
  const 作废 = (n) => `
    const tr = ${找行(n)}
    if (!tr) throw new Error('列表里没有标题为「${n}」的那一行')
    const btn = [...tr.querySelectorAll('button')].find((x) => x.textContent.includes('作废'))
    if (!btn) throw new Error('没有「作废」按钮：' + tr.innerText)
    btn.click()
    return true
  `
  // ⚠️ 这个是**表达式**（不是"带 return 的语句"）——
  //    要嵌进 `waitFor` 的条件里，语句形式会变成 `return (const tr = …)` 直接语法错
  const 行文字 = (n) => `((${找行(n)})?.innerText ?? '')`

  /* ── ⑧ 作废弹窗点取消 → 什么都不该变 ── */
  b.answerDialogs([null])
  await b.evaluate(作废(TITLE))
  await b.waitFor(`return ${行文字(TITLE)}.includes('已审定')`, '取消作废后状态不变')
  step('作废弹窗点取消 → 状态不变', true)

  /* ── ⑨ 真的作废：必须填替代条目的序号 ── */
  b.answerDialogs(['1'])
  await b.evaluate(作废(TITLE))
  await b.waitFor(`return ${行文字(TITLE)}.includes('已作废')`, '状态变成已作废')
  const dep = await b.evaluate(`return ${行文字(TITLE)}`)
  const dep2 = await b.evaluate(`return ${行文字(TITLE2)}`)
  step(
    '作废 → 旧条「已作废 + 指向替代条目」，替代条目未被误伤',
    // ⚠️ 替代条目现在是「待审定」（构造时就把它交上去了）。
    //    断言"没被误伤"= **它没有变成已作废**
    dep.includes('已作废') && dep.includes('指向替代条目') && !dep2.includes('已作废'),
    `${dep.split('\n').slice(0, 3).join(' | ')} ／ 替代条目：${dep2.split('\n').slice(0, 3).join(' | ')}`
  )

  /* ── ⑩ 发布：点一下 → 排队 → worker 签名 → 记录里出现新版本 ──
     ⚠️ 这一步是整个后台的价值所在：**前面审定得再认真，不发布就到不了农户手机**。
        而且发布不是"点完立刻生效"（签名在 worker 里），所以这里要**等**结果出来。 */
  /**
   * ⚠️ **发布现在是侧栏里的一个独立模块**，不在内容页最下面了 ——
   *    所以先点侧栏过去，再点发布按钮（这一步原来在内容页上，改动后找不到按钮）。
   */
  const wentPublish = await b.evaluate(`
    const a = [...document.querySelectorAll('a.nav')].find((x) => x.getAttribute('href') === '#/publish')
    if (!a) return false
    a.click()
    return true
  `)
  assert.equal(wentPublish, true, '侧栏里没有「发布」')
  await b.waitFor(`document.querySelector('.pub tbody tr') !== null || document.body.innerText.includes('还没发过')`, '发布记录读出来', 15000)
  const beforeReleases = await b.evaluate(`
    return [...document.querySelectorAll('.pub tbody tr')].length
  `)
  b.answerDialogs([`端到端跑一遍 ${stamp}`])
  await b.evaluate(clickByText('发布现在这版', '.pub button'))
  await b.waitFor(`document.body.innerText.includes('已排入发布队列') || document.querySelector('.toast') !== null`, '发布已排队')
  step('点发布 → 排入队列（不是"已发布"）', true)

  // ⚠️ 等 worker 真的签完：发布记录里要多一版，而且**不能是失败**
  await b.waitFor(
    `return [...document.querySelectorAll('.pub tbody tr')].length > ${beforeReleases}`,
    '发布记录里出现新版本',
    20000
  )
  // ⚠️ 按**单元格**读，不要按 innerText 拼串：单元格之间是制表符，
  //    切错位置就会把"19"读成 NaN，然后断言变成一条假失败
  const cells = await b.evaluate(
    `return [...document.querySelectorAll('.pub tbody tr')].slice(0, 1).flatMap((tr) => [...tr.querySelectorAll('td')].map((td) => td.innerText.trim()))`
  )
  const job = await b.evaluate(`return document.querySelector('.pub .jobs li')?.innerText.split(String.fromCharCode(10)).join(' | ') ?? ''`)
  const [relVersion = '', relCount = ''] = cells
  step('worker 签完并出现在发布记录里', relVersion.length > 0 && !job.includes('失败'), `记录：v${relVersion.replace(/\D/g, '')} ${relCount} 条 ／ 请求：${job}`)
  // ⚠️ 条数必须 > 0：空包发出去会把农户手机上现有的建议清空
  const 条数 = Number(relCount)
  step('发出去的包不是空的', Number.isFinite(条数) && 条数 > 0, `这一版 ${条数} 条`)

  await b.shot('test/.last-run.png')
} catch (e) {
  step(`异常：${e.message}`, false)
  // ⚠️ 失败时把页面上的提示也打出来 —— 界面报的话比"等不到某个条件"有用得多
  const toast = await b.evaluate(`return document.querySelector('.toast')?.innerText ?? '(没有提示)'`).catch(() => '?')
  const rows = await b
    .evaluate(`return [...document.querySelectorAll('.ct tbody tr')].map((t) => t.innerText.replace(/\\n/g, ' | ')).join('\\n')`)
    .catch(() => '?')
  const pub = await b.evaluate(`return document.querySelector('.pub')?.innerText ?? '(没有发布面板)'`).catch(() => '?')
  console.log(`页面提示：${toast}`)
  console.log(`发布面板：\n${pub}`)
  console.log(`列表：\n${rows}`)
  await b.shot('test/.last-run-fail.png')
} finally {
  const text = await b.evaluate(visibleText).catch(() => '')
  if (text.includes('服务端出错了')) step('页面上出现了 500', false, text.slice(0, 200))
  if (b.logs.length > 0) console.log('\n浏览器控制台：\n' + b.logs.slice(0, 20).join('\n'))
  await b.close()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 步通过`)
/**
 * ⚠️ **这个脚本会往库里留两条内容**（`端到端-xxxxxx` / `替代条目-xxxxxx`）。
 *    后台**没有删除接口** —— 内容只能"作废并指路"，不能删（那是有意设计的，
 *    发出去过的东西不能凭空消失）。所以这里只能提醒，不能自己收尾。
 *    演示前记得清一下，否则后台列表第一眼就是测试垃圾：
 */
console.log(`
⚠️ 本次留下两条测试内容。演示前清掉：
   psql "$DATABASE_URL_SUPER" -c "DELETE FROM content_items WHERE title LIKE '端到端-%' OR title LIKE '替代条目-%'"
`)
process.exit(failed.length === 0 ? 0 : 1)
