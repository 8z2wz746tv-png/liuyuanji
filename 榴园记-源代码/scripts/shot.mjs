#!/usr/bin/env node
/**
 * 用 CDP 驱动 headless Chrome，能点、能等、能逐页来。
 *
 * ⚠️ 不用 iframe 拼图：并排加载多个页面时 uni-app 的异步分块会超时，
 *    页面显示「连接服务器超时」且**挂哪个是随机的**，会被误判成页面 bug；
 *    而且"点开之后长什么样"静态截图根本截不到。
 * 依赖 Node 自带的 `fetch` / `WebSocket`，零新依赖。
 *
 * 用法：`node scripts/shot.mjs '{"steps":[{"go":"/#/x"},{"wait":1200},{"shot":"a.png"},{"click":".li"},{"shot":"b.png"}]}'`
 * 步骤：`go` 导航 / `wait` 等毫秒 / `click` 点选择器 / `eval` 跑 JS / `shot` 截图
 */
// 什么时候跑：要"截图证明界面真的长这样"时（写文档、比对设计稿）。输入：一个 {steps:[...]} 的 JSON。
// 环境变量：BASE_URL / CDP_PORT / VIEW_W / VIEW_H / CHROME_PATH / PROFILE_DIR / TLS_INSECURE。
// 产出：按 shot 步骤把 PNG 写到指定路径（相对当前目录）；步骤一步没跑成会 warn，最终异常时 exit 1。
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const CHROME =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const BASE = process.env.BASE_URL || 'http://127.0.0.1:4399'
const PORT = Number(process.env.CDP_PORT || 9333)
const W = Number(process.env.VIEW_W || 390)
const H = Number(process.env.VIEW_H || 844)

const plan = JSON.parse(process.argv[2] || '{}')
const steps = plan.steps || []
if (!steps.length) {
  console.error('要传一个 {steps:[...]} 的 JSON')
  process.exit(1)
}

// 纯等待，给"动画播完/分块加载完"留时间
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 起 Chrome ── */
const profile = resolve(process.env.PROFILE_DIR || '.scratch/cdp-profile')
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-crash-reporter',
    '--no-first-run',
    '--hide-scrollbars',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
          // ⚠️ 原来是 `Math.max(W, 500)` —— **强制最小 500 宽**，
      //    于是 `VIEW_W=375` 根本不生效，截图一直是 500 宽。
      //    而设计图是 375×812 的比例，**比例不同就永远比不出布局差在哪**。
      //    下限收到 320（比任何手机都窄），让 VIEW_W 真正说了算。
      `--window-size=${Math.max(W, 320)},${H + 60}`,
      /**
       * ⚠️ **自签证书要放行**。
       *    现场为了让手机能用定位/拍照必须上 https，
       *    而自签证书浏览器默认拦下来 → 页面白屏、测不了。
       *    ⚠️ 只在**测试脚本**里放行；真机上用户得手动点"继续访问"。
       */
      ...(process.env.TLS_INSECURE === '1' ? ['--ignore-certificate-errors'] : []),
    'about:blank',
  ],
  { stdio: 'ignore' }
)

let ws
let nextId = 1
const pending = new Map()

/**
 * 往 CDP 发一条命令并等回复。
 * @param method CDP 方法名，如 Page.navigate / Input.dispatchMouseEvent
 * @param params 该方法自己的参数
 * @returns 该命令的 result；30 秒没回就 reject（超时=脚本失败，不是静默跳过）
 */
function send(method, params = {}) {
  const id = nextId++
  ws.send(JSON.stringify({ id, method, params }))
  return new Promise((res, rej) => {
    pending.set(id, { res, rej })
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id)
        rej(new Error(`${method} 超时`))
      }
    }, 30000)
  })
}

/**
 * 在页面里跑一段表达式并取回结果。
 * @param expr 要执行的 JS 源码字符串
 * @returns 序列化后的值；页面里抛异常时往外抛（不让"点了没反应"被当成成功）
 */
const pageEval = async (expr) => {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || '页面里报错')
  return r.result?.value
}

/**
 * 收尾：关 WS、杀掉 Chrome、按给定码退出。
 * @param code 退出码，0 成功 / 1 失败；正常与异常路径都走这里，保证不留孤儿 Chrome
 */
function cleanup(code) {
  try {
    ws?.close()
  } catch {}
  try {
    chrome.kill('SIGKILL')
  } catch {}
  process.exit(code)
}

/**
 * 主流程：等 CDP 起来 → 连上 → 按 steps 逐步执行 → 收尾。
 * 每步只认一种键（go/route/tap/type/click/eval/wait/shot），wait 分支必须最后判。
 */
async function main() {
  // 等 CDP 起来
  let target
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      target = list.find((t) => t.type === 'page')
      if (target?.webSocketDebuggerUrl) break
    } catch {}
    await sleep(250)
  }
  if (!target) throw new Error('CDP 没起来')

  ws = new WebSocket(target.webSocketDebuggerUrl)
  const pageErrors = []
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data)
    // ⚠️ 页面里的 JS 异常必须抓出来。不抓的话，入口一抛错就是
    // 所有页面一起显示 uni-app 的"连接服务器超时"浮层，
    // 看起来像网络问题，实际是代码炸了——我在这上面绕过一大圈。
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params?.exceptionDetails
      const txt = d?.exception?.description || d?.text || '未知异常'
      pageErrors.push(txt)
      console.error(`  ‼️ 页面异常: ${String(txt).split('\n')[0]}`)
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
      if (txt) console.error(`  ‼️ console.error: ${txt.split('\n')[0]}`)
    }
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(JSON.stringify(msg.error)))
      else res(msg.result)
    }
  })
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Log.enable')
  // 固定视口，别受窗口大小影响
  // ⚠️ **完全不要用 Emulation.setDeviceMetricsOverride**。
  // 加了它之后 Input.dispatchMouseEvent 就点不动了——原生 <button> 都点不动，
  // 页面上监听器的探针计数全是 0。我在这上面绕了好几轮才定位到。
  // 视口大小靠 --window-size 定，截图够用。

  let shots = 0
  for (const s of steps) {
    if (s.go) {
      // 整页刷新。**每次都刷新会让 uni-app 重新拉分块，偶尔来不及就弹"连接服务器超时"**
      // （那是加载超时，不是页面 bug）。所以能用 route 就别用 go。
      await send('Page.navigate', { url: BASE + s.go })
      await sleep(s.wait ?? 2500)
    } else if (s.route) {
      // 走前端路由，不刷新页面 —— 分块早就在了，稳得多，也更接近真实使用
      await pageEval(`location.hash = ${JSON.stringify('#' + s.route)}`)
      await sleep(s.wait ?? 1500)
    } else if (s.tap) {
      // ⚠️ 必须用**真实鼠标事件**：对 uni-app 的 <uni-view @click>，
      // `el.click()` 触发不了它的处理器（实测点了没反应），
      // 直接改 input.value + dispatchEvent 也不认。Input.* 跟真人操作不可区分。
      const spec = typeof s.tap === 'string' ? { sel: s.tap } : s.tap
      const box = await pageEval(`(() => {
        let els = [...document.querySelectorAll(${JSON.stringify(spec.sel)})]
        ${spec.hasText ? `els = els.filter(e => (e.textContent || '').includes(${JSON.stringify(spec.hasText)}))` : ''}
        const el = els[0]
        if (!el) return null
        // ⚠️ **必须先滚进视口**：headless 的视口比 window-size 小
        //（最小宽度被卡在 500，高度也少一截），屏幕外的元素点了等于点空气。
        // 我在这上面绕了很久：按钮在 y=738 而视口只有 701 高。
        el.scrollIntoView({ block: 'center', inline: 'center' })
        const r = el.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return null
        const x = r.x + r.width / 2
        const y = r.y + r.height / 2
        if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return null
        return { x, y }
      })()`)
      if (!box) {
        console.warn(`  ⚠️ 点不到：${JSON.stringify(spec)}`)
      } else {
        // ⚠️ 用**触摸**事件，不是鼠标：页面是按移动端渲染的（setDeviceMetricsOverride
        // mobile:true），uni-app 在移动模式下听 touchstart/touchend。
        // 只发鼠标事件的话，点了完全没反应——我在这上面绕了好几轮。
        // 三段式真鼠标事件。踩过的坑：
        //   ① **别开 Emulation.setTouchEmulationEnabled** —— 开了之后鼠标事件到不了 DOM
        //      （我用探针验过：页面上所有监听器计数都是 0，连原生 <button> 都点不动）
        //   ② `buttons` 必须设对：mousePressed 时是 1，移动/松开时是 0
        //   ③ 必须先 mouseMoved 把指针挪上去
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, buttons: 0 })
        await send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: box.x,
          y: box.y,
          button: 'left',
          buttons: 1,
          clickCount: 1,
        })
        await sleep(40)
        await send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: box.x,
          y: box.y,
          button: 'left',
          buttons: 0,
          clickCount: 1,
        })
      }
      await sleep(s.wait ?? 900)
    } else if (s.type) {
      // 真键盘输入。先 tap 到输入框上再调它
      await send('Input.insertText', { text: s.type })
      await sleep(s.wait ?? 900)
    } else if (s.click) {
      const ok = await pageEval(`(() => {
        const el = document.querySelector(${JSON.stringify(s.click)})
        if (!el) return false
        el.click()
        return true
      })()`)
      if (!ok) console.warn(`  ⚠️ 点不到：${s.click}`)
      await sleep(s.wait ?? 900)
    } else if (s.eval) {
      const v = await pageEval(s.eval)
      if (v !== undefined && v !== null) console.log(`  eval → ${JSON.stringify(v)}`)
      await sleep(s.wait ?? 300)
    } else if (s.wait) {
      // ⚠️ 这个分支**必须放在最后**。放前面的话，`{"tap":…, "wait":…}` 这种
      // 同时带两个键的步骤会被它吃掉——动作根本不执行，只剩睡一觉。
      // 我之前所有"点了没反应"都是栽在这上面。
      await sleep(s.wait)
    } else if (s.shot) {
      const out = resolve(s.shot)
      mkdirSync(dirname(out), { recursive: true })
      const r = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(out, Buffer.from(r.data, 'base64'))
      shots++
      console.log(`  📷 ${s.shot}`)
    }
  }
  console.log(`完成，${shots} 张`)
  cleanup(0)
}

main().catch((e) => {
  console.error('失败：', e.message)
  cleanup(1)
})
