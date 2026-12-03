/**
 * 极简 CDP 驱动（零依赖，用 Node 24 自带的 WebSocket）。
 *
 * ⚠️ 为什么要自己写：这台机器上没有 playwright/puppeteer。
 *    而"页面里的守门响没响"只能真在浏览器里点一遍才知道 ——
 *    单测绿不等于界面绿。
 *
 * 用法：import { open } from './cdp.mjs'
 */
// 前置条件：macOS 上装着 Google Chrome（路径写死在下面），不需要后端在跑 —— 它只负责开浏览器。
// 会写：用户目录 `/tmp/shiliu-cdp`、以及调用方传进来的 `.png` 截图路径。不碰数据库。
// 失败：Chrome 起不来 / CDP 连不上就抛错；调用方自己决定退出码。
import { spawn } from 'node:child_process'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = 9333

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function json(path) {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`)
  return res.json()
}

/**
 * 起一个 headless Chrome（调试端口 9333，复用 /tmp/shiliu-cdp 用户目录），连上第一个 page 目标。
 * @param url **不会自动导航** —— 参数只是带在返回对象上，调用方必须自己 `goto(url)`
 * @returns 一批页面操作：`evaluate` / `goto` / `waitFor` / `shot` / `close` / `send` / `logs` / `answerDialogs`
 */
export async function open(url) {
  const proc = spawn(
    CHROME,
    [
      '--headless=new',
      `--remote-debugging-port=${PORT}`,
      '--user-data-dir=/tmp/shiliu-cdp',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--window-size=1440,1000',
      'about:blank',
    ],
    { stdio: 'ignore', detached: false }
  )

  let target = null
  for (let i = 0; i < 80; i++) {
    try {
      const list = await json('/json/list')
      target = list.find((t) => t.type === 'page')
      if (target?.webSocketDebuggerUrl) break
    } catch {
      /* 还没起来 */
    }
    await sleep(250)
  }
  if (!target?.webSocketDebuggerUrl) {
    proc.kill()
    throw new Error('Chrome 没起来（CDP 连不上）')
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })

  let id = 0
  const pending = new Map()
  const logs = []
  /**
   * ⚠️ `window.prompt` 会**阻塞整个页面**，headless 下没人应答就永远卡住。
   *    必须接 CDP 的 `Page.javascriptDialogOpening` 并主动应答。
   *    队列里的 `null` = 点取消，字符串 = 填这段文本后点确定。
   */
  const dialogAnswers = []
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id !== undefined && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
      return
    }
    if (m.method === 'Page.javascriptDialogOpening') {
      const answer = dialogAnswers.length > 0 ? dialogAnswers.shift() : null
      logs.push(`[dialog] ${m.params.type}「${String(m.params.message).slice(0, 40)}」→ ${answer === null ? '取消' : `确定(${answer})`}`)
      void send('Page.handleJavaScriptDialog', {
        accept: answer !== null,
        ...(typeof answer === 'string' ? { promptText: answer } : {}),
      }).catch(() => {})
      return
    }
    if (m.method === 'Runtime.consoleAPICalled') {
      logs.push(`[${m.params.type}] ${m.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`)
    }
    if (m.method === 'Runtime.exceptionThrown') {
      logs.push(`[exception] ${m.params.exceptionDetails.text} ${m.params.exceptionDetails.exception?.description ?? ''}`)
    }
  })

  function send(method, params = {}) {
    const mid = ++id
    return new Promise((res, rej) => {
      pending.set(mid, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)))
      ws.send(JSON.stringify({ id: mid, method, params }))
      setTimeout(() => {
        if (pending.has(mid)) {
          pending.delete(mid)
          rej(new Error(`${method} 超时`))
        }
      }, 30000)
    })
  }

  await send('Page.enable')
  await send('Runtime.enable')

  /** 在页面里求值。返回**按值**，所以别返回 DOM 节点 */
  async function evaluate(expression) {
    const r = await send('Runtime.evaluate', {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
    })
    if (r.exceptionDetails) {
      throw new Error(`页面里抛错了：${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
    }
    return r.result.value
  }

  async function goto(u) {
    await send('Page.navigate', { url: u })
    await sleep(1200)
    await waitFor('document.readyState === "complete"', '页面加载')
  }

  /**
   * 轮询一个条件，超时就抛 —— 不用固定 sleep，慢机器也不会假失败。
   *
   * ⚠️ 条件可以写成**表达式**（`x === 1`）或**带 `return` 的多行语句**
   *    （要查好几处、先用 `const` 捞出来那种）。
   *    统一按表达式包 `return (...)` 的话，多行那种会报
   *    `SyntaxError: Unexpected token 'const'` —— 实测踩到。
   */
  async function waitFor(cond, what, timeoutMs = 8000) {
    const body = /\breturn\b/.test(cond) ? cond : `return (${cond})`
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      if (await evaluate(body)) return
      await sleep(120)
    }
    throw new Error(`等不到「${what}」：${cond}`)
  }

  async function shot(path) {
    const r = await send('Page.captureScreenshot', { format: 'png' })
    const { writeFile } = await import('node:fs/promises')
    await writeFile(path, Buffer.from(r.data, 'base64'))
  }

  async function close() {
    try {
      ws.close()
    } catch {
      /* ignore */
    }
    proc.kill()
    await sleep(300)
  }

  return {
    evaluate,
    goto,
    waitFor,
    shot,
    close,
    send,
    logs,
    url,
    /** 依次回答接下来的 prompt（`null` = 取消） */
    answerDialogs: (list) => {
      dialogAnswers.length = 0
      dialogAnswers.push(...list)
    },
  }
}

/* ── 页面里用的小工具（当字符串注入） ── */

/**
 * 按 label 文字找输入框并填值。⚠️ 用真实的 input 事件，v-model 才认。
 *
 * ⚠️ **前缀匹配到多处就报错，不许挑第一个**。
 *    实测踩到：加了「来源类型」这一格之后，`fillByLabel('来源', …)` 命中了
 *    **来源类型那个下拉框**，于是"来源"一直是空的、本地守门一直说
 *    「没有 source.ref」，而看现象像是守门坏了。挑第一个 = 静默填错格子。
 */
export const fillByLabel = (label, value) => `
  const clean = (x) => (x ?? '').replace(/必填|可以多选/g, '').trim()
  const labs = [...document.querySelectorAll('label')]
  const 全部 = labs.map((l) => ({ l, t: clean(l.querySelector('span')?.textContent) }))
  let hits = 全部.filter((x) => x.t === ${JSON.stringify(label)})
  if (hits.length === 0) hits = 全部.filter((x) => x.t.startsWith(${JSON.stringify(label)}))
  if (hits.length === 0) throw new Error('找不到标着「${label}」的输入框。现有：' + 全部.map((x) => x.t).join(' / '))
  if (hits.length > 1) {
    throw new Error('标着「${label}」的有 ' + hits.length + ' 处（' + hits.map((x) => x.t).join(' / ') + '），写全一点')
  }
  const lab = hits[0].l
  const el = lab.querySelector('input,textarea,select')
  if (!el) throw new Error('「${label}」这一格没有输入控件')
  const setter = Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set
  setter.call(el, ${JSON.stringify(value)})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return el.value
`

/** 按文字点按钮 */
/** ⚠️ 默认只找 `button`（可用 `sel` 换标签）；按钮是禁用态就直接抛，别让"点了没反应"混过去 */
export const clickByText = (text, sel = 'button') => `
  const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.textContent.trim().includes(${JSON.stringify(text)}))
  if (!b) throw new Error('找不到按钮「${text}」。现有：' + [...document.querySelectorAll(${JSON.stringify(sel)})].map((x)=>x.textContent.trim()).join(' / '))
  if (b.disabled) throw new Error('按钮「${text}」是禁用的')
  b.click()
  return true
`

/** 页面上的可见文字（按值返回，方便断言） */
/** 取的是 `document.body.innerText`，不返回 HTML 结构 */
export const visibleText = `return document.body.innerText`
