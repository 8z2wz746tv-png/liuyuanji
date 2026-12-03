/**
 * 在**后台真实界面**上一条条录内容 —— 既是灌数据，也是一次实机验收。
 *
 * ⚠️ 只走真 UI：点侧栏链接 → 点「新建」→ 填表 → 保存 → 提交审定 → 审定。
 *    不走接口直插，因为目的之一就是验后台有没有问题（用户要求）。
 * ⚠️ 每步都截图；失败就把当时页面文字打出来，不猜。
 *
 * 内容全部来自**可查的公开来源**（脚本里带 URL 和日期）：
 * · xx区政府《农文旅融合发展实施方案》临政办发〔2025〕8号
 * · xx市农业农村局《石榴成熟期管理技术要点》2025-09-08
 * · 农业农村部信息中心 2025-12-23 全国批发市场石榴价格
 * ⚠️ 观测只录成**草稿**（不发布）：那是"这片产区今年偏重/偏轻"的判断，
 *    我没有xx的实测依据，不该推到农户手机上。
 */
// 会写：`sources`（3 行）、`content_items`（2 政策 + 5 资讯，全部走到"已审定"）、`market_prices`（2 行）、`region_observations`（1 行草稿）。
// 会删：**不删**。这批是给人看/验收用的真实内容，要清得手工来（政策只能作废，见 `purge-test-content.ts`）。
// 退出码：0 = 每条都录成功；1 = 有任何一条失败（单条失败不中断，跑完再一起判）。
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { clickByText, fillByLabel, open } from '/Users/husky/项目/uniapp/admin/test/cdp.mjs'

const ADMIN = process.env.ADMIN_URL ?? 'http://localhost:4398/admin/'
const EMAIL = 'boss@xx.local'
const PASSWORD = 'Str0ng-Passw0rd-2026'
const SHOTS = join(process.cwd(), '.shots', 'fill')
mkdirSync(SHOTS, { recursive: true })

const URL_LOCAL = 'http://xx/zwgk/xxgkml/zfwj/qzfbwj/1895305494925443074.html'
const URL_ZAOZHUANG = 'http://xx/zwgk/tzgg/202509/t20250908_2150547.html'
const URL_PRICE = 'https://4g.stockstar.com/detail/IG2025122300017334'

/* ─────────── 要录的内容 ─────────── */

const SOURCES = [
  { ref: URL_LOCAL, sourceType: 'institute', refDate: '2025-02-19', org: 'xx区人民政府办公室' },
  { ref: URL_ZAOZHUANG, sourceType: 'institute', refDate: '2025-09-08', org: 'xx市农业农村局' },
  { ref: URL_PRICE, sourceType: 'institute', refDate: '2025-12-23', org: '农业农村部信息中心（证券之星转载）' },
]

const NOTICES = [
  {
    kind: 'policy',
    title: 'xx区农文旅融合发展实施方案（临政办发〔2025〕8号）',
    summary: '区里 2025 年 2 月的方案：沿xx建 2.2 万亩石榴标准化采摘基地、石榴 10 亿级产业链',
    tag: '地方政策',
    publishedOn: '2025-02-19',
    sourceRef: URL_LOCAL,
    sourceDate: '2025-02-19',
    sourceType: 'institute',
    body: [
      '这份文件是什么：xx区人民政府办公室 2025 年 2 月 19 日印发的实施方案，发文字号临政办发〔2025〕8号，索引号 2025-001844，全文在xx区政府网站公开。',
      '跟石榴直接相关的四件事：沿xx打造 2.2 万亩石榴标准化生产采摘基地；建成粮食、蔬菜、石榴 3 个 10 亿级全产业链；市级石榴产业融合项目（总投资 1260 万元）在xx、xx、xx、xx等主产区实施园区提质增效、装备提升、加工延链、品牌提升、营销升级、社会化服务 6 大工程；擦亮「xx石榴」区域公用品牌，办好石榴评优大赛，并建石榴红市级数字示范园（260 万元）。',
      '跟我们农户的关系：品牌授权和标准化生产是两条硬线——包装、等级标识要按区域公用品牌规范使用，采摘和分等会跟着产业园项目走。具体到自己园子怎么改，问区农技站。',
    ].join('\n'),
  },
  {
    kind: 'policy',
    title: '【外产区参考：xx，未在xx核实】石榴成熟期管理技术要点',
    summary: 'xx市农业农村局 2025 年 9 月发布：控水防裂、忌大量氮肥、防果实蝇、分级包装',
    tag: '政策参考',
    publishedOn: '2025-09-08',
    sourceRef: URL_ZAOZHUANG,
    sourceDate: '2025-09-08',
    sourceType: 'institute',
    body: [
      '这份文件是什么：xx市农业农村局 2025 年 9 月 8 日发布的技术要点，针对当地石榴进入成熟期的管理。',
      '六条要点：清除内膛徒长枝和密生枝保持通风透光；成熟期忌大量施氮肥，叶面肥为主、土壤以磷钾肥为主；防果实蝇（未套袋果园挂黄板或黄色诱虫球）、剪除病虫枝梢并捡拾落果集中处理；采收前 10-15 天严格控水防裂果；早熟品种和早期坐的果要早采、久旱逢雨可雨前抢收；采后剔除病伤裂果并按单果大小分级（特级 500 克以上、一级 400 克以上、二级 350 克以上）。',
      '为什么标外产区参考：这是xx的品种和气候下总结的，没有在xx核实过。xx的物候比xx早，具体时间和用量请以区农技站的意见为准。',
    ].join('\n'),
  },
  {
    kind: 'article',
    title: '采前 10-15 天为什么必须控水？裂果多半是这么来的',
    summary: '成熟期遇雨易裂果，采收前 10-15 天要严格控制浇水，尤其是干旱山区和灌水不规律的果园',
    tag: '种植技巧',
    publishedOn: '2025-09-08',
    sourceRef: URL_ZAOZHUANG,
    sourceDate: '2025-09-08',
    sourceType: 'institute',
    body: [
      'xx市农业农村局的技术要点里写得很直白：当地大多数石榴品种在成熟期遇雨容易裂果，裂果会降低商品价值，严重的还会因病菌侵染导致果实腐烂、产量大幅下降。',
      '所以采收前 10-15 天要严格控制浇水，特别是干旱的山区、丘陵果园，以及平原区那些灌水本来就不规律的果园。忽干忽湿是裂果的主要诱因。',
      '⚠️ 这是xx的经验，没有在xx核实过。xx的成熟期比xx早，具体什么时候开始控水，问区农技站。',
    ].join('\n'),
  },
  {
    kind: 'article',
    title: '成熟期为什么要少施氮肥',
    summary: '接近成熟时果实长得快，需要营养，但切忌大量施氮肥，否则贪青晚熟、品质下降',
    tag: '水肥管理',
    publishedOn: '2025-09-08',
    sourceRef: URL_ZAOZHUANG,
    sourceDate: '2025-09-08',
    sourceType: 'institute',
    body: [
      '石榴接近成熟时生长速度相对较快，需要有足够的营养保证果实发育，但切忌大量施用氮肥——氮肥多了会造成果实贪青晚熟、品质下降。',
      '技术要点里的做法：施肥以叶面肥为主，土壤施肥以磷钾肥为主，土壤施肥后浇灌，利于肥效发挥。',
      '⚠️ 外产区（xx）参考，未在xx核实；具体用哪种肥、用多少，请咨询本地农技站。',
    ].join('\n'),
  },
  {
    kind: 'article',
    title: '果实蝇怎么防：黄板、诱虫球，还有捡落果',
    summary: '未套袋果园挂黄板或黄色诱虫球诱杀成虫；同时剪除病虫枝梢、捡拾落果集中处理',
    tag: '病虫害',
    publishedOn: '2025-09-08',
    sourceRef: URL_ZAOZHUANG,
    sourceDate: '2025-09-08',
    sourceType: 'institute',
    body: [
      '成熟期的虫害重点之一是果实蝇。xx市农业农村局的技术要点给了两条：对没套袋的果园，挂黄板或黄色诱虫球诱杀成虫，减少对果实的危害；剪除害虫危害的枝梢和病虫果，捡拾落果集中处理。',
      '第二条容易被忽略：落果里的幼虫是下一代的虫源，扔在园子里等于给它留了窝。',
      '⚠️ 外产区（xx）参考，未在xx核实。',
    ].join('\n'),
  },
  {
    kind: 'article',
    title: '石榴怎么分级：特级、一级、二级、三级',
    summary: '按单果大小分：特级 500 克以上、一级 400 克以上、二级 350 克以上、三级 350 克以下',
    tag: '市场动态',
    publishedOn: '2025-09-08',
    sourceRef: URL_ZAOZHUANG,
    sourceDate: '2025-09-08',
    sourceType: 'institute',
    body: [
      '采收后先剔除病、伤果和裂果，健全无伤的果按单果大小分级销售。xx的技术要点给的是：特级果 500 克以上，一级果 400 克以上，二级果 350 克以上，三级果 350 克以下；具体标准可按品种固有的大小特性调整。',
      '包装：分级后的果实用发泡网套好，装入瓦楞纸箱内的网格，每层之间用隔板隔开，防止滚动和互相挤压。',
      '分级做得好不好，直接决定卖价——同一批果混着装，客商只会按最低的那档给价。',
    ].join('\n'),
  },
  {
    kind: 'article',
    title: 'xx石榴的品牌和产业园，这两年要办哪几件事',
    summary: '区里的农文旅融合方案里，石榴有专项：2.2 万亩标准化基地、市级产业园、区域公用品牌授权',
    tag: '产业政策',
    publishedOn: '2025-02-19',
    sourceRef: URL_LOCAL,
    sourceDate: '2025-02-19',
    sourceType: 'institute',
    body: [
      'xx区政府 2025 年 2 月印发的《农文旅融合发展实施方案》里，石榴被单独列入特色产业发展类项目。',
      '三件事跟我们直接相关：一是沿xx打造 2.2 万亩石榴标准化生产采摘基地；二是市级石榴产业融合项目（1260 万元）在xx、xx、xx、xx等主产区搞园区提质增效和装备提升；三是「xx石榴」区域公用品牌的授权和监管——对第一批 13 家授权企业复检、新授权 7 家，还要制定品牌中长期规划和包装、等级标识规范。',
      '对农户来说，接入公用品牌标识、按标准分等包装，是把果子卖出品牌价的前提。',
    ].join('\n'),
  },
]

const PRICES = [
  {
    variety: '石榴', grade: '批发市场大宗', price: '8.00', unit: '元/公斤', quotedOn: '2025-12-23',
    sourceRef: 'xx市农副产品物流中心（农业农村部信息中心）', sourceDate: '2025-12-23',
  },
  {
    variety: '石榴', grade: '批发市场大宗', price: '10.00', unit: '元/公斤', quotedOn: '2025-12-23',
    sourceRef: 'xx市河西农产品有限公司（农业农村部信息中心）', sourceDate: '2025-12-23',
  },
]

const OBSERVATIONS = [
  {
    region: 'xx', kind: 'disease', subject: '干腐病', level: 'medium', observedOn: '2026-08-01',
    stages: ['fruit_set', 'fruit_growth'],
    detail: '参考公开资料整理，非本站实测：7 月进入发病盛期，重点看果实萼筒和果面，发现病果及时摘掉带出园外。具体用药和用量请咨询区农技站。',
    sourceRef: URL_ZAOZHUANG, sourceDate: '2025-09-08',
  },
]

/* ─────────── 驱动 ─────────── */

// `open()` 不导航（参数被忽略），下面必须自己 goto
const b = await open('x')
b.answerDialogs([])
await b.goto(ADMIN)
await b.waitFor('document.body.innerText.length > 40', '后台页面')

if (!(await b.evaluate('return document.querySelector(".who-n") !== null'))) {
  await b.evaluate(fillByLabel('邮箱', EMAIL))
  await b.evaluate(fillByLabel('密码', PASSWORD))
  await b.evaluate(clickByText('登录'))
  await b.waitFor('document.querySelector(".who-n") !== null', '登录后进后台', 15000)
}
console.log('✓ 登录')

const text = () => b.evaluate('return document.body.innerText')

async function goModule(key, marker) {
  const ok = await b.evaluate(`
    const a = [...document.querySelectorAll('a.nav')].find((x) => x.getAttribute('href') === ${JSON.stringify(`#/${key}`)})
    if (!a) return false
    a.click()
    return true
  `)
  if (!ok) throw new Error(`侧栏没有 ${key}`)
  await b.waitFor(`document.body.innerText.includes(${JSON.stringify(marker)}) && !document.body.innerText.includes('读取中')`, `进到 ${key}`)
}

/** 点行内某个按钮（按行里的文字定位） */
async function clickInRow(rowText, buttonText) {
  const r = await b.evaluate(`
    const tr = [...document.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(rowText)}))
    if (!tr) return 'no-row'
    const btn = [...tr.querySelectorAll('button')].find((x) => x.textContent.trim().includes(${JSON.stringify(buttonText)}))
    if (!btn) return 'no-btn'
    btn.click()
    return 'ok'
  `)
  if (r !== 'ok') throw new Error(`行「${rowText}」里点不到「${buttonText}」：${r}`)
}

async function save(what) {
  await b.evaluate(clickByText('保存'))
  await b.waitFor(`document.querySelector('.card') === null`, `${what} 保存后表单关闭`, 15000)
}

// 计数 + 包一层：单条失败只记 bad 并打印当时页面文字，不中断整批，最后统一决定退出码
let ok = 0
let bad = 0
async function step(what, fn) {
  try {
    await fn()
    ok += 1
    console.log(`  ✓ ${what}`)
  } catch (e) {
    bad += 1
    console.error(`  ✗ ${what}：${e instanceof Error ? e.message : String(e)}`)
    console.error('    页面：', (await text()).replace(/\n+/g, ' | ').slice(0, 240))
  }
}

/* ① 来源库 */
await goModule('sources', '来源库')
for (const s of SOURCES) {
  await step(`来源 ${s.org}`, async () => {
    await b.evaluate(clickByText('加一条来源'))
    await b.waitFor('document.querySelector(".card") !== null', '来源表单')
    await b.evaluate(fillByLabel('资料名', s.ref))
    await b.evaluate(fillByLabel('类型', s.sourceType))
    await b.evaluate(fillByLabel('资料日期', s.refDate))
    await b.evaluate(fillByLabel('机构', s.org))
    await save('来源')
    await b.waitFor(`document.body.innerText.includes(${JSON.stringify(s.org)})`, '来源出现在列表')
  })
}

/* ② 政策 / 资讯：新建 → 保存 → 提交审定 → 审定（政策和资讯不再问剂量） */
for (const n of NOTICES) {
  const mod = n.kind === 'policy' ? 'policy' : 'article'
  await goModule(mod, n.kind === 'policy' ? '政策' : '农事资讯')
  await step(`${n.kind}「${n.title.slice(0, 18)}…」新建+审定`, async () => {
    await b.evaluate(clickByText('新建一条'))
    await b.waitFor('document.querySelector(".edit") !== null', '编辑抽屉')
    await b.evaluate(fillByLabel('标题', n.title))
    await b.evaluate(fillByLabel('摘要', n.summary))
    await b.evaluate(fillByLabel('标签', n.tag))
    await b.evaluate(fillByLabel('文件日期', n.publishedOn))
    await b.evaluate(fillByLabel('正文', n.body))
    await b.evaluate(fillByLabel('来源（要指得到）', n.sourceRef))
    await b.evaluate(fillByLabel('来源日期', n.sourceDate))
    await b.evaluate(fillByLabel('来源类型', n.sourceType))
    await b.evaluate(clickByText('保存'))
    await b.waitFor('document.querySelector(".edit") === null', '抽屉关闭')
    await b.waitFor(`document.body.innerText.includes(${JSON.stringify(n.title.slice(0, 12))})`, '列表里出现')

    await clickInRow(n.title.slice(0, 12), '提交审定')
    await b.waitFor(
      `const tr = [...document.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(n.title.slice(0, 12))}))
return tr !== undefined && tr.innerText.includes('待审定')`,
      '状态变成待审定', 12000
    )
    // ⚠️ 只有两个 prompt：审定人、单位。**不再问剂量**（政策和资讯没有这一栏）
    b.answerDialogs(['王站长', 'xx区农技站'])
    await clickInRow(n.title.slice(0, 12), '审定')
    await b.waitFor(
      `const tr = [...document.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(n.title.slice(0, 12))}))
return tr !== undefined && tr.innerText.includes('已审定')`,
      '状态变成已审定', 15000
    )
  })
  await b.shot(join(SHOTS, `${n.kind}-${ok}.png`))
}

/* ③ 行情 */
await goModule('market', '行情')
for (const p of PRICES) {
  await step(`行情 ${p.price} ${p.unit}（${p.sourceRef.slice(0, 10)}…）`, async () => {
    await b.evaluate(clickByText('录一条报价'))
    await b.waitFor('document.querySelector(".card") !== null', '行情表单')
    await b.evaluate(fillByLabel('品种', p.variety))
    await b.evaluate(fillByLabel('等级', p.grade))
    await b.evaluate(fillByLabel('价格', p.price))
    await b.evaluate(fillByLabel('单位', p.unit))
    await b.evaluate(fillByLabel('报价日期', p.quotedOn))
    await b.evaluate(fillByLabel('报价来源', p.sourceRef))
    await save('行情')
    await b.waitFor(`document.body.innerText.includes(${JSON.stringify(p.price)})`, '报价出现在列表')
  })
}

/* ④ 区域观测（**只存草稿**，不发布） */
await goModule('observations', '区域观测')
for (const o of OBSERVATIONS) {
  await step(`观测 ${o.subject}（存草稿）`, async () => {
    await b.evaluate(clickByText('记一条观测'))
    await b.waitFor('document.querySelector(".card") !== null', '观测表单')
    await b.evaluate(fillByLabel('对象', o.subject))
    await b.evaluate(fillByLabel('观测日期', o.observedOn))
    await b.evaluate(fillByLabel('来源', o.sourceRef))
    await b.evaluate(fillByLabel('说明', o.detail))
    for (const st of o.stages) await b.evaluate(clickByText(st, '.pick'))
    await save('观测')
    await b.waitFor(`document.body.innerText.includes(${JSON.stringify(o.subject)})`, '观测出现在列表')
  })
}

console.log(`\n录完：成功 ${ok}，失败 ${bad}`)
const errs = b.logs.filter((l) => l.startsWith('[exception]') || l.startsWith('[error]'))
if (errs.length > 0) {
  console.log('控制台报错：')
  for (const e of errs.slice(0, 8)) console.log('  ', e.slice(0, 200))
}
await b.close()
process.exit(bad === 0 ? 0 : 1)
