#!/usr/bin/env node
/**
 * 现场演示一键启动。
 *
 * ⚠️ 现场电脑 IP 每次都可能不同，而原来要在三个地方各改一次
 *    （前端 .env / 后端 ALLOWED_ORIGINS / H5 的 HOST），改漏一个就是整站连不上，
 *    且三处的报错各不相同。这个脚本一次配好三处并打印手机该访问的地址。
 *
 * 用法：node scripts/demo-lan.mjs
 * ⚠️ 只改运行时的环境变量和 H5 监听地址，**不写文件、不改 .env** ——
 *    演示完不用清理，也不会污染生产配置。
 */
// 什么时候跑：现场演示前（一台机器起服务，手机/另一台电脑来看）。输入：本机网卡 + 已构建产物 + backend/.env。
// 产出：先后拉起后端与静态服务，并把手机该访问的三条地址打出来。缺构建产物或缺 backend/.env 时 exit 1。
// ⚠️ 不写任何文件：只改子进程的环境变量，演示完不用清理。
import { spawn } from 'node:child_process'
import { networkInterfaces } from 'node:os'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const H5_PORT = 4399
const API_PORT = 18090

// 后端用 `--experimental-strip-types` 直跑 .ts，Node 22 以下不支持，早点说清楚
if (Number(process.versions.node.split('.')[0]) < 22) {
  console.error(`❌ 当前 Node ${process.versions.node}，后端要 22+（项目标定 24）。换个 node 再跑。`)
  process.exit(1)
}

/**
 * 网卡优先级：0 物理网卡（WiFi/有线），1 不认识，2 虚拟网卡。
 * @param n 网卡名
 * @returns 0/1/2，越小越优先
 */
function score(n) {
  if (/^(en\d|wlan|wifi|eth|以太网|无线)/i.test(n)) return 0
  if (/(virtual|vmware|vmnet|vbox|vethernet|hyper-v|wsl|docker|loopback|tap|tun|bluetooth|蓝牙|本地连接)/i.test(n)) return 2
  return 1
}

/** 私有网段（手机只可能连这些） */
const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)

/**
 * 列出本机的局域网 IPv4（排除回环、虚拟网卡与 169.254 自动地址）。
 * @returns {name, address} 数组，物理网卡优先；调用方取第一个当访问地址
 */
function lanIps() {
  return Object.entries(networkInterfaces())
    .flatMap(([name, addrs]) => (addrs ?? []).map((a) => ({ name, ...a })))
    // ⚠️ 169.254.x 是拿不到 DHCP 时的自动地址，手机永远连不上，先剔掉
    .filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
    // ⚠️ 网卡名要按**不分大小写**匹配：Windows 上叫「WLAN」「以太网」，
    //    写死小写正则会全部落空，最后挑到 VirtualBox 那张 169.254 的
    .sort((a, b) => score(a.name) - score(b.name) || (isPrivate(b.address) ? 1 : 0) - (isPrivate(a.address) ? 1 : 0))
}

const ips = lanIps()
if (ips.length === 0) {
  console.error('❌ 没找到局域网 IP —— 电脑没连 WiFi/网线？手机连不上。')
  process.exit(1)
}
const ip = ips[0].address
const others = ips.slice(1)

/**
 * ⚠️ 有证书就用 https：手机用 http 打开时 `isSecureContext` 为假、
 *    `mediaDevices` 是 undefined、geolocation 直接报错 → 定位和拍照全废；
 *    换 https 后两条都恢复。
 * ⚠️ 证书用 `npm run demo:cert` 生成（SAN 里必须带局域网 IP）。
 *    没证书也能跑，只是定位和拍照用不了。
 */
const tlsCert = join(ROOT, '.scratch/tls/cert.pem')
const tlsKey = join(ROOT, '.scratch/tls/key.pem')
const hasTls = existsSync(tlsCert) && existsSync(tlsKey)
const scheme = hasTls ? 'https' : 'http'
const h5Url = `${scheme}://${ip}:${H5_PORT}/`
// ⚠️ 后端仍是 http：它是给 fetch/XHR 用的，**不受安全上下文限制**
//    （那是"页面能不能调浏览器能力"的限制，不是"能不能发请求"）
const apiUrl = `http://${ip}:${API_PORT}`

console.log('')
console.log('  现场演示模式（局域网）')
console.log('  ─────────────────────────────────────────')
console.log(`  本机网卡  ${ips[0].name}  →  ${ip}`)
if (others.length > 0) {
  // ⚠️ 多网卡时把其它的也列出来 —— 手机连的可能是另一个网段
  console.log(`  其它网卡  ${others.map((o) => `${o.name}=${o.address}`).join('  ')}`)
  console.log('            ⚠️ 手机打不开的话，把上面任意一个 IP 换进地址试试')
}
console.log(`  手机/另一台电脑（农户端）  ${h5Url}`)
console.log(`  另一台电脑（管理后台）      ${h5Url}admin/`)
console.log(`  后端接口                    ${apiUrl}`)
console.log('  ─────────────────────────────────────────')
if (!hasTls) {
  console.log('')
  console.log('  ⚠️ 现在没有证书，走 http —— 手机浏览器会有这些限制（实测）：')
  console.log('     · 使用当前位置 → 失败（Only secure origins are allowed）')
  console.log('     · 拍照识别     → 没有摄像头 API')
  console.log('     要让这两条能用：npm run demo:cert 然后重跑本命令')
}
if (hasTls) {
  console.log('')
  console.log('  ⚠️ 自签证书：手机第一次打开会警告"连接不安全"，')
  console.log('     点「高级 → 继续访问」才能进。微信内置浏览器可能没这个选项。')
}
console.log('')

// 检查依赖是否就绪
if (!existsSync(join(ROOT, 'dist/build/h5/index.html'))) {
  console.error('❌ 还没有 H5 构建产物。先跑：npm run build:h5')
  process.exit(1)
}
if (!existsSync(join(ROOT, 'backend/.env'))) {
  console.error('❌ 没有 backend/.env —— 后端起不来。')
  process.exit(1)
}

const children = []
/**
 * 起一个子进程并记账（退出时提示、Ctrl+C 时统一杀）。
 * @param name 打印用的名字（backend / h5）
 * @param cmd 可执行文件
 * @param args 参数数组
 * @param opts 额外 spawn 选项（env 等）；stdio 固定成继承，输出直接进终端
 * @returns 子进程句柄
 */
function start(name, cmd, args, opts) {
  const c = spawn(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], ...opts })
  c.on('exit', (code) => {
    if (code !== 0 && code !== null) console.error(`  ⚠️ ${name} 退出了（code ${code}）`)
  })
  children.push({ name, c })
  return c
}

// ① 后端：DEMO_LAN=1 放行局域网来源 + http
// ⚠️ **绝不用 bash 起**：Windows 上 `bash` 在 PATH 里命中 C:\Windows\System32\bash.exe（WSL 启动器），
//    默认发行版里没有 /bin/bash → `execvpe(/bin/bash) failed`，后端一次都起不来。
// ⚠️ **DATABASE_URL 不在这里写死**：端口由 backend/.env 决定（本机 5432，Mac 那台是 55432）。
//    写死一个数，换台机器就是"后端连不上库"，而报错长在另一处。
start('backend', process.execPath, ['--experimental-strip-types', 'src/main.ts'], {
  cwd: join(ROOT, 'backend'),
  // ⚠️ `KB_SIGNING_KEY: ''` 是故意的：私钥只该给 worker。项目的 dotenv 是
  //    「已有环境变量优先、不覆盖」，给空串等于告诉 API「没配」——否则每次启动都会
  //    打一条「API 进程拿到了 KB_SIGNING_KEY」的架构告警，看着像配置错了。
  env: {
    ...process.env,
    DEMO_LAN: '1',
    NODE_ENV: 'development',
    DEV_OTP_INBOX: '1',
    PORT: String(API_PORT),
    KB_SIGNING_KEY: '',
  },
})

/**
 * ② worker：**签名在它这里做，API 不签名**。
 *
 * ⚠️ 不起它，后台点「发布」只会拿到 202「排上了」，任务永远躺在队列里 ——
 *    界面一直转，谁看都以为卡住了。`KB_SIGNING_KEY` 从 backend/.env 读。
 */
start('worker', process.execPath, ['--experimental-strip-types', 'src/worker.ts'], {
  cwd: join(ROOT, 'backend'),
  env: { ...process.env, DEMO_LAN: '1', NODE_ENV: 'development', DEV_OTP_INBOX: '1' },
})

/**
 * ③ 静态服务：绑 0.0.0.0 另一台电脑才打得开。
 *
 * ⚠️ **后台也一起发**（`/admin/`）。现场是"一台电脑跑服务、另一台电脑开浏览器"，
 *    对方打 `localhost:4399` 只会连到他自己 —— 必须走这台机器的局域网 IP。
 */
const adminDist = join(ROOT, 'admin/dist')
const adminReady = existsSync(join(adminDist, 'index.html'))
if (!adminReady) {
  console.log('')
  console.log('  ⚠️ 没有后台构建产物（admin/dist）。后台会打不开，先跑：npm --prefix admin run build')
}
start('h5', process.execPath, [join(ROOT, 'scripts/serve.mjs'), String(H5_PORT), join(ROOT, 'dist/build/h5')], {
  env: {
    ...process.env,
    HOST: '0.0.0.0',
    ...(adminReady ? { MOUNT: `/admin=${adminDist}` } : {}),
    ...(hasTls ? { TLS_CERT: tlsCert, TLS_KEY: tlsKey } : {}),
  },
})

// ④ 打印验证提示
setTimeout(() => {
  console.log('')
  console.log('  ✅ 都起来了（API / worker / 静态服务）。另一台电脑：农户端开「手机/另一台电脑」那条，后台开「管理后台」那条。')
  console.log('  ⚠️ 手机和电脑要连**同一个 WiFi**。')
  console.log('  ⚠️ 电脑防火墙可能拦 4399/18090 —— 弹窗要点「允许」。')
  console.log('  停止：Ctrl+C')
  console.log('')
}, 3500)

const stop = () => {
  for (const { c } of children) c.kill('SIGTERM')
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
