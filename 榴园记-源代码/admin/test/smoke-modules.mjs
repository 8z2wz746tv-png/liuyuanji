/**
 * 新模块的**真机**巡检：登录 → 逐个模块走一遍 → 截图。
 *
 * ⚠️ 为什么不全靠 e2e 那套：那是**一条主流程**（建→审→发），跑一遍几十秒。
 *    这里要回答的是更粗但更基本的问题：**十个模块是不是都渲染得出来、
 *    有没有把后端的数据显示出来**。改完界面顺手就能跑。
 * ⚠️ 一屏都不许是空白：接口挂了、字段名对不上、组件没挂上，
 *    表现都是"这一页空的"。所以每个模块都断言页面上有那段内容。
 *
 * 跑法：node test/smoke-modules.mjs
 * 前置：后端 18090 起着，admin dev server 4398 起着。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { clickByText, fillByLabel, open } from './cdp.mjs'

const ADMIN_URL = process.env.ADMIN_URL ?? 'http://localhost:4398/'
const EMAIL = process.env.E2E_EMAIL ?? 'boss@xx.local'
const PASSWORD = process.env.E2E_PASSWORD ?? 'Str0ng-Passw0rd-2026'
const SHOT_DIR = join(process.cwd(), '.shots')

/**
 * 每个模块判定"真的加载出来了"的方式。
 *
 * ⚠️ **不能用「条」「条报价」这类字**：它们在**工具栏计数**里，是 `items.length`
 *    无条件渲染的 —— 接口 500 时页面显示"0 条报价"，标记照样命中
 *    （实测：六个模块都是这么漏过去的，跟 publish 那次是同一个坑）。
 *    现在改为**数表格行**：`table.ct tbody tr` 的行数 > 0 才算有数据。
 *    `rows: false` 的模块（没有表格）用各自独有的"加载后才有"的文字。
 */
const MODULES = [
  { key: 'advice', rows: true },
  { key: 'policy', rows: true },
  { key: 'article', rows: true },
  { key: 'market', rows: true },
  { key: 'observations', rows: true },
  { key: 'sources', rows: true },
  // 发布页没有表格：`当前` 是拿到版本号之后才渲染的徽标（静态小标题里没有）
  { key: 'publish', any: ['当前', '还没发过'] },
  { key: 'audit', rows: true },
  { key: 'admins', rows: true },
  { key: 'farmers', rows: true },
]

// 步骤 0：准备截图目录 → 起 Chrome → 手动 goto（`open()` 不导航，见下）
mkdirSync(SHOT_DIR, { recursive: true })

const b = await open(ADMIN_URL)
/** ⚠️ 要显式给空数组：`answerDialogs()` 不传参数会当场抛（它走的是 `push(...list)`） */
b.answerDialogs([])
/**
 * ⚠️ **`open()` 不导航**：它起 Chrome 时开的是 `about:blank`（参数里的 url 没用上，
 *    实测踩到：不 goto 的话操作的是**上一个会话恢复出来的那个页面** ——
 *    于是"所有模块都点不开"、"已经登录了"，全是假象）。
 *    必须自己 `goto`。
 */
await b.goto(ADMIN_URL)

// ⚠️ `.mjs` 是纯 JS，不能写类型标注（踩过一次：`(): Promise<string>` 直接 SyntaxError）
const textOf = () => b.evaluate('return document.body.innerText')
const has = async (s) => (await textOf()).includes(s)

// 登录（已经登录过就直接进主界面）
await b.waitFor('document.body.innerText.length > 40', '页面渲染出来')
if (!(await has('农事建议'))) {
  await b.evaluate(fillByLabel('邮箱', EMAIL))
  await b.evaluate(fillByLabel('密码', PASSWORD))
  await b.evaluate(clickByText('登录'))
  await b.waitFor('document.body.innerText.includes("农事建议")', '登录后进主界面', 12000)
}

// 步骤 1：逐模块点侧栏 → 等"读完 + 有内容" → 查错误态/表项断层 → 截图；失败的累加到 `failed`
let failed = 0
for (const m of MODULES) {
  /**
   * ⚠️ **必须顶层 `return`**：驱动把片段包成 `(async () => { … })()` 再求值，
   *    所以里面再套一个 IIFE 的话，那个 IIFE 的值会被丢掉、整体返回 `undefined`
   *    （踩过：十个模块全报"侧栏里没有这个链接"，而链接其实都在）。
   */
  const href = `#/${m.key}`
  const clicked = await b.evaluate(`
    const a = [...document.querySelectorAll('a.nav')].find((x) => x.getAttribute('href') === ${JSON.stringify(href)})
    if (!a) return false
    a.click()
    return true
  `)
  if (clicked !== true) {
    console.error(`✖ ${m.key} 侧栏里没有这个模块的链接`)
    failed += 1
    continue
  }
  try {
    /**
     * ⚠️ 等的是**"读完了"**（`读取中` 那句消失）+ 出现该有的文字。
     *    只等后者的话，那些"不加载也有这句话"的页面会立刻通过，
     *    然后在数据到之前就被断言 —— 那正是第一版误判的原因。
     */
    /**
     * 等「读完」+ **等该模块自己的证据出现**（表格行数或独有文字）。
     * ⚠️ 只等 `读取中` 消失是不够的：那是同步消失的，数据可能还没到。
     */
    const evidence =
      m.rows === true
        ? `document.querySelectorAll('table.ct tbody tr').length > 0`
        : `${JSON.stringify(m.any)}.some((x) => document.body.innerText.includes(x))`
    await b.waitFor(
      `!document.body.innerText.includes('读取中') && (${evidence})`,
      `${m.key} 读完并显示内容`,
      12000
    )
    /**
     * ⚠️ **错误态要先报**：接口挂了时表格是空的，只数行数会报"没有数据"（误导）。
     */
    const errText = await b.evaluate(`
      const t = document.body.innerText
      return /出错了|加载失败|请重试/.test(t) ? t.slice(0, 160) : ''
    `)
    if (errText !== '') {
      console.error(`✖ ${m.key} 页面处于错误态：${errText.replace(/\s+/g, ' ')}`)
      failed += 1
      continue
    }
    /**
     * ⚠️ **表项断层**：同一个 `<tr>` 里所有 `<td>` 的底边必须对齐。
     *    踩过：把 `display: flex` / `-webkit-box` 加在 `<td>` 上，它就不再是
     *    table-cell、不被拉伸到行高 → 那一格的底边框比同行矮一截，
     *    整张表出现台阶状断层（用户截图指出，10 页里 6 页中招）。
     */
    if (m.rows === true) {
      const gaps = await b.evaluate(`
        const out = []
        for (const tr of document.querySelectorAll('table.ct tbody tr')) {
          const tds = [...tr.querySelectorAll('td')]
          if (tds.length < 2) continue
          const bottoms = tds.map((td) => Math.round(td.getBoundingClientRect().bottom))
          const diff = Math.max(...bottoms) - Math.min(...bottoms)
          if (diff > 1) out.push(diff)
        }
        return out.slice(0, 3)
      `)
      if (gaps.length > 0) {
        console.error(`✖ ${m.key} 有表项断层：同一行格子底边相差 ${gaps.join('/')} px（td 的 display 被改过？）`)
        failed += 1
        continue
      }
    }
    const n = (await textOf()).length
    if (n < 120) {
      console.error(`✖ ${m.key} 页面上只有 ${n} 字，基本是空的`)
      failed += 1
    } else {
      console.log(`✔ ${m.key.padEnd(13)} ${n} 字`)
    }
  } catch (e) {
    console.error(`✖ ${m.key}：${e instanceof Error ? e.message : String(e)}`)
    console.error((await textOf()).slice(0, 300))
    failed += 1
  }
  await b.shot(join(SHOT_DIR, `mod-${m.key}.png`))
}

// ⚠️ 控制台报错也要算：接口 500 时页面上只是"空的"，控制台里才看得到
// 步骤 2：把整轮跑下来的控制台报错也算进失败数（页面上看不出来的那种）
const errs = b.logs.filter((l) => l.startsWith('[exception]') || l.startsWith('[error]'))
if (errs.length > 0) {
  failed += 1
  console.error('✖ 控制台有报错：')
  for (const e of errs.slice(0, 6)) console.error('   ', e)
}

// 退出码：0 = 十个模块全过；1 = 有任何一处问题（`npm test` 里据此判红）
console.log(failed === 0 ? '\n十个模块全部渲染正常' : `\n${failed} 处有问题`)
await b.close()
process.exit(failed === 0 ? 0 : 1)
