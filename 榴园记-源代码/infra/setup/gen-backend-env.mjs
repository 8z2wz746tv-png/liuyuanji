#!/usr/bin/env node
/**
 * 生成**直接部署**要用的 `backend/.env`。
 *
 * ⚠️ 跟 `infra/gen-env.mjs` 不是一回事，别混：
 *    - `infra/gen-env.mjs` 生成的是 **Docker 编排**用的 `infra/.env`
 *      （POSTGRES_SUPER_PASSWORD / APP_DB_PASSWORD / API_PORT 这套），给 compose 消费；
 *    - 这个文件生成的是 **backend 进程**自己读的 `backend/.env`
 *      （DATABASE_URL / JWT_PRIVATE_KEY 这套），由 `backend/src/shared/dotenv.ts` 加载。
 *    两边键名不同，不能互相顶替。
 *
 * ⚠️ **Ed25519 那对密钥不在这里重写**：调 `infra/gen-jwt-keys.mjs` 生成。
 *    那个脚本的自检（导得回来才算生成对）与"单行 PEM + 字面量 \n"的写法是踩过坑的，
 *    抄一份必然漂。这里只负责拼装。
 *
 * ⚠️ **不设默认密钥、不覆盖已有文件**：缺密钥就是缺，生成临时的顶上
 *    会让重启后旧数据解不开（手机号是 PHONE_ENCRYPTION_KEY 加密的）。
 *
 * 用法：
 *   SHILIU_DB_APP_URL=... SHILIU_DB_MIGRATE_URL=... node gen-backend-env.mjs <输出文件> [--force]
 *
 * 读的环境变量（都由调用方给，缺一个就退出，不给默认值）：
 *   SHILIU_DB_APP_URL      应用角色连接串
 *   SHILIU_DB_MIGRATE_URL  迁移角色连接串
 *   SHILIU_APP_ORIGIN      可选，默认 http://localhost:5173
 *   SHILIU_ALLOWED_ORIGINS 可选，默认 5173/4399/127.0.0.1:5173 三条
 *   SHILIU_API_PORT        可选，默认 18090
 *   SHILIU_MEDIA_ROOT      可选，默认 backend/.media（本地存储目录）
 */
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
/** 仓库根：infra/setup/ 往上两级 */
const ROOT = resolve(here, '..', '..')
const GEN_JWT = join(ROOT, 'infra', 'gen-jwt-keys.mjs')

const outArg = process.argv.find((a) => !a.startsWith('--') && a !== process.argv[0] && a !== process.argv[1])
const force = process.argv.includes('--force')
if (!outArg) {
  console.error('用法：node gen-backend-env.mjs <输出文件> [--force]')
  process.exit(1)
}
const out = resolve(outArg)

if (existsSync(out) && !force) {
  console.error(`  ⚠️ ${out} 已存在，没动它。`)
  console.error('     覆盖等于换一套密钥：已加密的手机号解不开、已签发的 token 全失效。')
  console.error('     确实要重建：加 --force')
  process.exit(2)
}

/** 必填的连接串。**缺了就报错退出**，不拿 localhost 兜底 */
function need(name) {
  const v = (process.env[name] ?? '').trim()
  if (v === '') {
    console.error(`缺 ${name}。这个脚本不猜数据库地址 —— 猜错会连到别的库上跑迁移。`)
    process.exit(1)
  }
  return v
}

const dbApp = need('SHILIU_DB_APP_URL')
const dbMigrate = need('SHILIU_DB_MIGRATE_URL')
const appOrigin = (process.env.SHILIU_APP_ORIGIN ?? '').trim() || 'http://localhost:5173'
const allowedOrigins =
  (process.env.SHILIU_ALLOWED_ORIGINS ?? '').trim() ||
  'http://localhost:5173,http://127.0.0.1:5173,http://localhost:4399'
const apiPort = (process.env.SHILIU_API_PORT ?? '').trim() || '18090'
// ⚠️ 显式给绝对路径：config.ts 的默认值是 `/tmp/shiliu-media`，
//    那个路径在 Windows 上会被解析成 `<当前盘>:\tmp\shiliu-media`，
//    照片就散到项目外面去了。
const mediaRoot = (process.env.SHILIU_MEDIA_ROOT ?? '').trim() || join(ROOT, 'backend', '.media')

/** 32 字节熵的 base64url（43 字符，只含 [A-Za-z0-9_-]）。⚠️ 不用 Math.random */
const rand = () => randomBytes(32).toString('base64url')

/* ── 1. 调现成脚本生成 Ed25519 密钥对（单一出处） ── */
const tmp = mkdtempSync(join(tmpdir(), 'shiliu-jwt-'))
const keyFile = join(tmp, 'keys.txt')
const r = spawnSync(process.execPath, [GEN_JWT, keyFile], { stdio: ['ignore', 'inherit', 'inherit'] })
if (r.status !== 0 || !existsSync(keyFile)) {
  rmSync(tmp, { recursive: true, force: true })
  console.error('生成 JWT 密钥对失败（见上面 infra/gen-jwt-keys.mjs 的输出）')
  process.exit(1)
}
const [privKey, pubKey] = readFileSync(keyFile, 'utf8').split('\n').filter((l) => l.trim() !== '')
rmSync(tmp, { recursive: true, force: true })

if (!privKey?.includes('BEGIN PRIVATE KEY') || !pubKey?.includes('BEGIN PUBLIC KEY')) {
  console.error('infra/gen-jwt-keys.mjs 的输出格式不是预期的两行 PEM，拒绝继续（写进去后端也起不来）')
  process.exit(1)
}

/* ── 2. 拼 .env ── */
const now = new Date().toISOString().slice(0, 16).replace('T', ' ')
const env = `# 后端直接部署配置。**这个文件不要提交**（backend/.gitignore 已挡）。
# 由 infra/setup/gen-backend-env.mjs 生成于 ${now}
#
# ⚠️ 密钥只此一份：PHONE_ENCRYPTION_KEY 丢了 = 已加密的手机号解不开；
#    JWT_PRIVATE_KEY 丢了 = 所有登录态失效。换机器时整份带走。

# ── 运行 ──
NODE_ENV=development
PORT=${apiPort}
BUILD_SHA=dev-local
# 局域网演示放行（现场 IP 每次都变，逐个写白名单不现实）。
# ⚠️ 生产必须删掉这行：config.ts 显式挡住 production + DEMO_LAN=1。
DEMO_LAN=1
# 开发短信收件箱：验证码从 /api/v1/dev/otp-inbox 读，不真发短信
DEV_OTP_INBOX=1

# ── 数据库（两个角色，不是洁癖：应用角色对审计表没有 UPDATE/DELETE）──
DATABASE_URL=${dbApp}
DATABASE_URL_MIGRATE=${dbMigrate}

# ── 来源与 CORS（**不许 \`*\`**，config.ts 会拒）──
APP_ORIGIN=${appOrigin}
ALLOWED_ORIGINS=${allowedOrigins}

# ── 密钥：一个都不给默认值 ──
JWT_ISSUER=shiliu
JWT_AUDIENCE=shiliu-app
JWT_PRIVATE_KEY="${privKey}"
JWT_PUBLIC_KEY="${pubKey}"
REFRESH_REPLAY_KEY=${rand()}
OTP_HMAC_KEY=${rand()}
PHONE_ENCRYPTION_KEY=${rand()}
PHONE_INDEX_KEY=${rand()}
CURSOR_HMAC_KEY=${rand()}
MEDIA_URL_KEY=${rand()}

# ── 媒体存储：本机直接用 local-fs。
#    ⚠️ 不写这行的话默认是 s3，然后会要求 S3_* 五项，本地根本不需要。
MEDIA_STORAGE_DRIVER=local-fs
MEDIA_LOCAL_ROOT=${mediaRoot.replace(/\\/g, '/')}

# ── 短信：dev 只在 development 允许；生产配 dev 直接拒启动 ──
SMS_PROVIDER=dev
SMS_CREDENTIALS=

# ── 知识库签名私钥（只有 worker 用）──
# 留空 = 后台能录入/审定，但**点发布会失败**（错误写在发布记录里）。
# 公钥是编译进 App 的（src/domain/kbKey.ts），所以**不能自己生成一对** ——
# 每台机器一对新密钥，端上一律判 bad_signature。
KB_SIGNING_KEY=
`

writeFileSync(out, env, { mode: 0o600 })

/* ── 3. 写完自检：缺一个都会让后端拒绝启动，别等它来告诉你 ── */
const REQUIRED = [
  'NODE_ENV',
  'PORT',
  'BUILD_SHA',
  'DATABASE_URL',
  'DATABASE_URL_MIGRATE',
  'APP_ORIGIN',
  'ALLOWED_ORIGINS',
  'JWT_ISSUER',
  'JWT_AUDIENCE',
  'JWT_PRIVATE_KEY',
  'JWT_PUBLIC_KEY',
  'REFRESH_REPLAY_KEY',
  'OTP_HMAC_KEY',
  'PHONE_ENCRYPTION_KEY',
  'PHONE_INDEX_KEY',
  'CURSOR_HMAC_KEY',
  'MEDIA_URL_KEY',
  'MEDIA_STORAGE_DRIVER',
  'SMS_PROVIDER',
]
const written = new Set(
  env
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.startsWith('#'))
    .map((l) => l.slice(0, l.indexOf('='))),
)
const missing = REQUIRED.filter((k) => !written.has(k))
if (missing.length > 0) {
  console.error(`自检失败：缺少 ${missing.join(', ')}`)
  process.exit(1)
}

console.log(`  ✓ 生成并自检通过：${out}`)
console.log(`    （${REQUIRED.length} 个必填项齐全，JWT 密钥对来自 infra/gen-jwt-keys.mjs）`)
