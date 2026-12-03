#!/usr/bin/env node
/**
 * 生成局域网自签证书（现场演示用）。
 *
 * ⚠️ 必需：手机用 `http://192.168.x.x:4399` 打开时 geolocation 直接报错、
 *    `mediaDevices` 根本不存在 → 定位和拍照全废。只有 https 能解决。
 * ⚠️ **SAN 里必须带局域网 IP**，只写 CN 浏览器照样判不安全，这是最容易漏的一步
 *    （脚本会自动写进去）。
 * 用法：`npm run demo:cert` → `.scratch/tls/{cert,key}.pem`（已 gitignore）
 * ⚠️ 自签证书手机第一次打开会警告，要在手机上手动信任；
 *    微信内置浏览器**可能不给"继续访问"**，那就只能装 App 或改用 Chrome。
 */
// 什么时候跑：现场演示前，手机要用 https 打开时（npm run demo:cert）。输入：本机网卡列表 + openssl。
// 产出：.scratch/tls/cert.pem 与 key.pem（gitignore），并把启动命令打出来。
// 失败：找不到局域网 IP 或 openssl 报错都 exit 1，并说清缺什么（SAN 少 IP 浏览器会判不安全）。
import { execFileSync } from 'node:child_process'
import { mkdirSync, existsSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DIR = join(ROOT, '.scratch/tls')

/**
 * 列出本机的局域网 IPv4 地址。
 * @returns 地址数组，物理网卡（en/wlan/eth）排在虚拟网卡（utun/bridge/docker）前面
 */
function lanIps() {
  return Object.entries(networkInterfaces())
    .flatMap(([name, addrs]) => (addrs ?? []).map((a) => ({ name, ...a })))
    .filter((a) => a.family === 'IPv4' && !a.internal)
    .sort((a, b) => {
      const score = (n) => (/^(en\d|wlan|eth)/.test(n) ? 0 : /^(utun|bridge|vmnet|vbox|docker)/.test(n) ? 2 : 1)
      return score(a.name) - score(b.name)
    })
    .map((a) => a.address)
}

const ips = lanIps()
if (ips.length === 0) {
  console.error('❌ 没找到局域网 IP —— 证书的 SAN 带不上 IP，浏览器会判不安全。')
  process.exit(1)
}

// ⚠️ SAN 要带**所有**局域网 IP：现场可能有多个网卡，手机连的未必是第一个
const san = [...new Set([...ips, '127.0.0.1'])].map((ip) => `IP:${ip}`).concat('DNS:localhost').join(',')

mkdirSync(DIR, { recursive: true })

const certPath = join(DIR, 'cert.pem')
const keyPath = join(DIR, 'key.pem')

try {
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-days', '365',
    '-subj', '/CN=shiliu-demo',
    '-addext', `subjectAltName=${san}`,
  ], { stdio: 'pipe' })
} catch (e) {
  console.error('❌ openssl 生成失败：', String(e).slice(0, 300))
  process.exit(1)
}

if (!existsSync(certPath) || !existsSync(keyPath)) {
  console.error('❌ 证书没生成出来')
  process.exit(1)
}

console.log('')
console.log('  ✅ 证书生成好了（.scratch/tls/，不进仓库）')
console.log(`  SAN 含：${san}`)
console.log('')
console.log('  启动带 https 的服务：')
console.log(`    TLS_CERT=${certPath} TLS_KEY=${keyPath} HOST=0.0.0.0 npm run serve`)
console.log('')
console.log('  ⚠️ 手机第一次打开会警告"连接不安全"，点「高级 → 继续访问」才能进。')
console.log('  ⚠️ 微信内置浏览器**可能不给"继续访问"** —— 那种情况用 Chrome，或装安卓 App。')
console.log('')
