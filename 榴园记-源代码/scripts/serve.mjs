#!/usr/bin/env node
/**
 * 本机静态服务器（H5 构建产物）。
 *
 * ⚠️ 不用 `python3 -m http.server`：它说的是 HTTP/1.0 且不支持 keep-alive，
 *    分块一多浏览器预加载就时不时失败，表现是 uni-app 弹
 *    「连接服务器超时，点击屏幕重试」—— **是服务器的问题，不是 App 的**。
 *
 * 用法：node scripts/serve.mjs [端口] [目录]
 */
// 什么时候跑：本机/局域网看 H5 产物时（demo-lan.mjs 会带参数调起它）。
// 输入：端口、静态目录、可选的 MOUNT（额外挂载，如后台构建产物）、TLS_CERT/TLS_KEY、API_ORIGIN、HOST。
// 产出：一个 http(s) 服务，/api 前缀反代到后端，其余按文件发；文件不存在回 404 纯文本。
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { readFileSync, existsSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { createReadStream, statSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'

const PORT = Number(process.argv[2] ?? process.env.PORT ?? 4399)
const ROOT = resolve(process.argv[3] ?? 'dist/build/h5')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  /**
   * ⚠️ `.wasm` **必须**是 `application/wasm`：
   *    浏览器只对正确 MIME 走 `WebAssembly.instantiateStreaming`，
   *    给 `application/octet-stream` 会退回"先下载再编译"——
   *    能跑但慢，而且控制台一路报错（实测踩过，本地推理兜底时最明显）。
   */
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
}

/**
 * 额外挂载：`MOUNT=/admin=admin/dist`（多个用逗号分隔）。
 *
 * ⚠️ 现场是"一台电脑跑服务、另一台电脑开浏览器看 H5 和后台"，
 *    所以后台必须能从这里一起发出去 —— 否则对方的 `localhost:4398` 是他自己。
 * ⚠️ 后台构建时 `base` 就是 `/admin/`，这里按前缀剥掉再取文件，路径才对得上。
 */
const MOUNTS = (process.env.MOUNT ?? '')
  .split(',')
  .map((one) => one.trim())
  .filter((one) => one.includes('='))
  .map((one) => {
    const i = one.indexOf('=')
    const prefix = one.slice(0, i).replace(/\/+$/, '')
    return { prefix, dir: resolve(one.slice(i + 1)) }
  })

/**
 * 把 `/api` 反代到后端。
 *
 * ⚠️ **后台管理前端用的是相对路径 `/api/...`**（见 `admin/vite.config.ts`：
 *    开发用 vite proxy、生产用 nginx 反代，前端里一处都不写死地址）。
 *    这里不转发的话，后台的登录请求会打到静态服务上、拿到 404 的 HTML，
 *    界面报「后端返回了读不懂的内容」—— 完全看不出是代理缺失。
 */
const BACKEND = process.env.API_ORIGIN ?? 'http://127.0.0.1:18090'

/**
 * 把 /api/* 原样转给后端。
 * @param req 浏览器请求（带 Authorization 等头，一并透传）
 * @param res 响应；上游连不上时回 502 + 后端那套 { ok:false, code:'UNREACHABLE' } 信封
 * @sideEffect 向后端发一次同样的请求
 */
function proxyApi(req, res) {
  const target = new URL(req.url ?? '/', BACKEND)
  const up = httpRequest(
    {
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: req.method,
      headers: { ...req.headers, host: target.host },
    },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    }
  )
  up.on('error', (e) => {
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, code: 'UNREACHABLE', message: `后端没响应：${e.message}` }))
  })
  req.pipe(up)
}

// 请求分派：/api → 反代；命中某个 MOUNT 前缀 → 发那个目录；其余走 ROOT
const handler = (req, res) => {
  const path0 = (req.url ?? '/').split('?')[0]
  if (path0 === '/api' || path0.startsWith('/api/')) {
    proxyApi(req, res)
    return
  }
  const raw = decodeURIComponent((req.url ?? '/').split('?')[0])
  // 先看是不是挂在子路径下的另一份产物（后台）
  for (const m of MOUNTS) {
    if (raw === m.prefix || raw.startsWith(`${m.prefix}/`)) {
      serveFile(req, res, m.dir, raw.slice(m.prefix.length) || '/')
      return
    }
  }
  serveFile(req, res, ROOT, raw)
}

/**
 * 发一个静态文件。
 * @param ROOT 该挂载点的根目录绝对路径（防穿越的边界）
 * @param rawPath 已解码的请求路径，相对该根目录；以 / 结尾时补 index.html
 * @sideEffect 读磁盘；缓存头一律 no-store（本机调试别缓存）
 */
const serveFile = (req, res, ROOT, rawPath) => {
  let p = rawPath
  if (p === '' || p.endsWith('/')) p += 'index.html'
  // 防目录穿越：必须落在 ROOT 里面
  const file = normalize(join(ROOT, p))
  if (!file.startsWith(ROOT)) {
    res.writeHead(403).end('forbidden')
    return
  }
  let st
  try {
    st = statSync(file)
  } catch {
    // SPA 兜底：找不到的路径回 index.html（hash 路由本来就不该走到这儿，保险）
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
    return
  }
  if (st.isDirectory()) {
    res.writeHead(302, { location: p + '/' }).end()
    return
  }
  res.writeHead(200, {
    'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'content-length': st.size,
    // 构建产物带哈希，可以长缓存；但本机调试时**别缓存**，免得改了看不到
    'cache-control': 'no-store',
    // ⚠️ uni-app 给 CSS/JS 加了 crossorigin，同源其实不需要，
    // 但补上这个头能少一类"预加载失败"的怪毛病
    'access-control-allow-origin': '*',
  })
  createReadStream(file).pipe(res)
}

/**
 * ⚠️ HTTPS 可选，但现场演示必须开：手机用 `http://192.168.x.x:4399` 打开时
 *    `isSecureContext` 为假、`navigator.mediaDevices` 是 undefined、
 *    geolocation 直接报错 → **定位和拍照在现场全废**。
 *    浏览器只认 https 和 localhost 两种安全上下文，而手机连不上 localhost。
 *
 *    用法：TLS_CERT=... TLS_KEY=... node scripts/serve.mjs 4399 dist/build/h5
 *    ⚠️ 证书的 SAN 里必须带局域网 IP（只写 CN 浏览器照样判不安全），
 *       生成用 `npm run demo:cert`。
 */
const TLS_CERT = process.env.TLS_CERT || ''
const TLS_KEY = process.env.TLS_KEY || ''
const useTls = TLS_CERT !== '' && TLS_KEY !== '' && existsSync(TLS_CERT) && existsSync(TLS_KEY)
if ((TLS_CERT !== '' || TLS_KEY !== '') && !useTls) {
  console.error('⚠️ 给了 TLS_CERT/TLS_KEY 但文件读不到，退回 http：', TLS_CERT, TLS_KEY)
}

const server = useTls
  ? createHttpsServer({ cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) }, handler)
  : createHttpServer(handler)

// keep-alive 是重点：Python 那个 HTTP/1.0 服务器没有
server.keepAliveTimeout = 30_000
server.headersTimeout = 35_000

// ⚠️ 默认只绑回环（127.0.0.1）—— 只有本机能访问。
// 手机/平板/另一台机器想看，用 `HOST=0.0.0.0 node scripts/serve.mjs`：
// 那样会**暴露在局域网上**（同网段任何人都能访问），自己权衡。
const HOST = process.env.HOST || '127.0.0.1'
server.listen(PORT, HOST, () => {
  const ip = networkInterfaces()
  // ⚠️ 选「真实网卡 + 私有网段」：只剔 169.254 还不够 —— 这台机器上有 VMware 的
  //    192.168.71.1，按接口顺序它会排在 WLAN 前面，打出来就是手机连不上的地址。
  const score = (n) => (/^(en\d|wlan|wifi|eth|以太网|无线)/i.test(n) ? 0
    : /(virtual|vmware|vmnet|vbox|vethernet|hyper-v|wsl|docker|loopback|tap|tun|bluetooth|蓝牙|本地连接)/i.test(n) ? 2 : 1)
  const lan = Object.entries(ip)
    .flatMap(([n, addrs]) => (addrs ?? []).filter((x) => x && x.family === 'IPv4' && !x.internal && !x.address.startsWith('169.254.')).map((x) => ({ n, a: x.address })))
    .sort((p, q) => score(p.n) - score(q.n))[0]?.a
  const proto = useTls ? 'https' : 'http'
  console.log(`静态服务器（${useTls ? 'HTTPS' : 'HTTP/1.1'} + keep-alive）`)
  console.log(`  本机    ${proto}://127.0.0.1:${PORT}/`)
  if (lan && HOST === '0.0.0.0') console.log(`  局域网  ${proto}://${lan}:${PORT}/`)
  // ⚠️ 手机用 http 打开时**定位和摄像头会被浏览器禁用**（实测），必须提示
  if (!useTls && HOST === '0.0.0.0') {
    console.log('')
    console.log('  ⚠️ 手机用 http 打开时，浏览器的"安全上下文"限制会让：')
    console.log('     · 使用当前位置 → 失败（Only secure origins are allowed）')
    console.log('     · 拍照识别     → 没有摄像头 API（mediaDevices undefined）')
    console.log('     要用这两个功能必须上 https：npm run demo:cert')
  }
  console.log(`  根目录  ${ROOT}`)
})
