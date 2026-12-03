#!/usr/bin/env node
/**
 * 生成部署要用的 `infra/.env`。**零依赖**，只用 Node 内置模块。
 *
 * ⚠️ **逻辑放在这里、不放 shell 里**：启动脚本有 Unix（`启动.sh`）和
 *    Windows（`启动.bat`）两份。写成 shell 的话 Windows 那份要么调不到、
 *    要么得抄一遍 —— 而"同一个口径写两处"迟早会漂。
 *
 * ⚠️ **零依赖是硬要求**：这是部署的第一步，目标机器上可能只有 Docker。
 *    没装 node 时由启动脚本借后端镜像里的 node 跑这个文件。
 *
 * ⚠️ **不设默认密钥**。后端 config.ts 的规矩是"缺就是缺，不生成临时的顶上"——
 *    那样重启一次旧数据就解不开了。
 *
 * 用法：node gen-env.mjs <输出文件> [--force]
 */
import { randomBytes, webcrypto } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const out = process.argv[2]
const force = process.argv.includes('--force')
if (!out) {
  console.error('用法：node gen-env.mjs <输出文件> [--force]')
  process.exit(1)
}

if (existsSync(out) && !force) {
  console.error(`  ⚠️ ${out} 已存在，没动它。`)
  console.error('     覆盖会让**旧的加密数据解不开**（手机号是用 PHONE_ENCRYPTION_KEY 加密的）。')
  console.error('     确实要换：加 --force')
  process.exit(2)
}

/** 43 个字符的 base64url 随机串（32 字节熵）。⚠️ 不用 Math.random —— 那是伪随机 */
const rand = () => randomBytes(32).toString('base64url')

/**
 * 知识库签名私钥。
 *
 * ⚠️ **不生成**，只搬：它的公钥是**编译进 App** 的（`src/domain/kbKey.ts`），
 *    每台机器各生成一对的话，端上会把所有包都判成 `bad_signature`。
 *    优先环境变量；其次同目录的 `kb-signing-key.txt`（打包时放进去的）。
 * ⚠️ 读不到就留空并**明确告警**：后台照样能录入/审定，但发布会被拒绝 ——
 *    那种"点了没反应"最难查，所以生成时就把它说出来。
 */
function readKbSigningKey() {
  const fromEnv = (process.env.KB_SIGNING_KEY ?? '').trim()
  if (fromEnv) return fromEnv
  const file = join(dirname(resolve(out)), 'kb-signing-key.txt')
  if (existsSync(file)) return readFileSync(file, 'utf8').trim()
  return ''
}
const kbSigningKey = readKbSigningKey()

/** DER → 单行 PEM。换行是**字面量反斜杠 n**，不是真换行 */
function oneLinePem(der, label) {
  const wrapped = (der.toString('base64').match(/.{1,64}/g) ?? []).join('\\n')
  return `-----BEGIN ${label}-----\\n${wrapped}\\n-----END ${label}-----\\n`
}

/** 单行 PEM → DER（自检用） */
function pemToDer(pem) {
  const body = pem
    .replace(/\\n/g, '\n')
    .split('\n')
    .filter((l) => l && !l.startsWith('-----'))
    .join('')
  return Buffer.from(body, 'base64')
}

// ⚠️ JWT 必须是 **PEM** 不是裸 base64：后端调 jose 的 `importPKCS8(key, 'EdDSA')`，
//    给裸 base64 会报 `"pkcs8" must be PKCS#8 formatted string` 并拒绝启动。
const kp = await webcrypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
const priv = oneLinePem(Buffer.from(await webcrypto.subtle.exportKey('pkcs8', kp.privateKey)), 'PRIVATE KEY')
const pub = oneLinePem(Buffer.from(await webcrypto.subtle.exportKey('spki', kp.publicKey)), 'PUBLIC KEY')

// ⚠️ 写之前自检：导得回来才算生成对了。不查的话错要等到后端启动才暴露，
//    而那时的报错说的是"格式不对"，看不出是生成错了。
await webcrypto.subtle.importKey('pkcs8', pemToDer(priv), { name: 'Ed25519' }, true, ['sign'])
await webcrypto.subtle.importKey('spki', pemToDer(pub), { name: 'Ed25519' }, true, ['verify'])

const now = new Date().toISOString().slice(0, 16).replace('T', ' ')
const env = `# 部署配置。**这个文件不要提交**（infra/.gitignore 已挡）。
# 由 infra/gen-env.mjs 生成于 ${now}
#
# ⚠️ 里面的密钥**只此一份**：丢了就没法解已加密的手机号，也没法验已签发的 token。
#    换机器时把整个文件一起带走（或者从密码管理器里取）。

# ── 数据库 ──
POSTGRES_SUPER_USER=shiliu
POSTGRES_SUPER_PASSWORD=${rand()}
POSTGRES_DB=shiliu
APP_DB_USER=shiliu_app
APP_DB_PASSWORD=${rand()}
DB_MIGRATE_PASSWORD=${rand()}

# ── 后端 ──
NODE_ENV=development
# ⚠️ DEMO_LAN=1 放行局域网来源（现场 IP 每次都变，逐个写白名单不现实）。
#    生产必须关掉：config.ts 显式挡住 production + DEMO_LAN=1 的组合。
DEMO_LAN=1
# ⚠️ 开发短信收件箱：验证码从 /api/v1/dev/otp-inbox 读，不真发短信。
DEV_OTP_INBOX=1
SMS_PROVIDER=dev
SMS_CREDENTIALS=
APP_ORIGIN=http://localhost
# ⚠️ 不能留空：config.ts 要求它非空（"不给 * 兜底"），空着会拒绝启动。
#    局域网来源不靠它 —— demo 模式已经放行所有 RFC1918 来源。
ALLOWED_ORIGINS=http://localhost
BUILD_SHA=local
# 登录凭证有效期（分钟）。现场演示/测试时短了会反复掉线，默认给 30 天。
# ⚠️ 生产环境应改回 15（或几百分钟）—— 越长，token 泄露后的可用窗口越大。
ACCESS_TTL_MINUTES=43200
# 后台管理员 token 有效期（分钟）。录内容/发布是连续操作，短了最打断人。
ADMIN_TTL_MINUTES=43200
API_PORT=18090
WEB_PORT=80

# ── 加密与签名密钥 ──
JWT_ISSUER=shiliu
JWT_AUDIENCE=shiliu-app
JWT_PRIVATE_KEY="${priv}"
JWT_PUBLIC_KEY="${pub}"
OTP_HMAC_KEY=${rand()}
PHONE_ENCRYPTION_KEY=${rand()}
PHONE_INDEX_KEY=${rand()}
REFRESH_REPLAY_KEY=${rand()}
MEDIA_URL_KEY=${rand()}
# 出网代理（只有天气要连外网时用）。形如 http://host.docker.internal:12852
# ⚠️ 容器里的 127.0.0.1 是自己，必须写 host.docker.internal；端口看本机代理设置。
UPSTREAM_PROXY=
CURSOR_HMAC_KEY=${rand()}
# ── 知识库签名密钥（ed25519）──
# ⚠️ **只有 worker 用**（发布在 worker 里签名，见 docs/backend-v1/01-architecture.md）。
# ⚠️ 这一对**不是"每台机器生成一次"**：公钥是**编译进 App** 的
#    （src/domain/kbKey.ts）。所以这里**不生成**，只填别人给的那份 ——
#    否则每台机器一对新密钥，端上一律拒收。
#    留空 = 后台能录入/审定，但**发布会被拒绝**（错误写在发布记录里）。
#    来源：环境变量 KB_SIGNING_KEY，或同目录的 kb-signing-key.txt（打包时放进去的）。
KB_SIGNING_KEY=${kbSigningKey}

# ── 媒体存储 ──
# local-fs = 照片存在容器卷里。用对象存储时改成 s3 并配对应项。
MEDIA_STORAGE_DRIVER=local-fs
`

writeFileSync(out, env, { mode: 0o600 })
console.log(`  ✓ 生成并自检通过：${out}（权限 600）`)
if (kbSigningKey === '') {
  console.log('  ⚠️ 没找到知识库签名密钥（KB_SIGNING_KEY / kb-signing-key.txt）。')
  console.log('     后台照样能录入和审定，但**点发布会失败**（错误写在发布记录里）。')
}
