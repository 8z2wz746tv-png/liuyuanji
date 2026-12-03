/**
 * 【演示功能③ · 一键发布与签名】只做取密钥 → 调 `signPackage()` → 打印 + 验签。
 *
 * ⚠️ **不再自带 `stableJson`、也不自己 `sign()`**：序列化在 `@shiliu/contracts` 的
 *    `stable.ts`，打包与签名在 `backend/src/modules/admin/publish.ts`。演示抄一份，
 *    就会出现"demo 签得过、真发布签不过"这种最难查的差异。
 * ⚠️ "与 App 是否一致"也不在这里比对：调 `assertKeyMatchesApp()`，
 *    它 throw 就是不一致，hint 里带着两边公钥的值。
 * ⚠️ 后面的三条验签是**对演示的检查**（用 node:crypto 的 `verify`），不是业务逻辑。
 *
 * 跑法（在 `backend/` 目录下，不需要联网、不需要数据库）：
 *   node --experimental-strip-types demo/03-publish-sign.mjs
 *   node --experimental-strip-types demo/03-publish-sign.mjs --key-file ../infra/kb-signing-key.txt
 *   KB_SIGNING_KEY=... node --experimental-strip-types demo/03-publish-sign.mjs
 */
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { assertKeyMatchesApp, loadSigningKey, signPackage } from '../src/modules/admin/publish.ts'

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

/* ── 私钥：环境变量 > --key-file > 临时生成（演示用） ── */
let privB64 = process.env.KB_SIGNING_KEY ?? ''
let generated = false
const keyFile = arg('key-file')
if (!privB64 && keyFile) privB64 = readFileSync(resolve(process.cwd(), keyFile), 'utf8').trim()
if (!privB64) {
  const { privateKey } = generateKeyPairSync('ed25519')
  privB64 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
  generated = true
}

// 格式与算法由真实现校验：不是 pkcs8/ed25519 就抛，这里不另写一遍
const priv = loadSigningKey(privB64)
const pubRaw = createPublicKey(priv).export({ type: 'spki', format: 'der' }).subarray(12)
const pubB64 = Buffer.from(pubRaw).toString('base64')

/* ── 演示内容：跟真实发布包同样的形状（只是少几条） ── */
const entries = [
  {
    id: 'demo-1',
    stages: ['fruit_growth'],
    region: 'xx',
    kind: 'warning',
    text: '演示条目一：久旱之后要下雨，提前小水润一遍。',
    source: { type: 'institute', ref: 'http://xx', date: '2026-01-01' },
    reviewed: 'unreviewed',
  },
  {
    id: 'demo-2',
    stages: ['coloring'],
    region: 'xx',
    kind: 'operation',
    text: '演示条目二：成熟期遇雨及时采收熟果。',
    source: { type: 'institute', ref: 'http://xx', date: '2026-01-01' },
    reviewed: 'unreviewed',
  },
]

const version = Number(arg('version') ?? 999)
// 打包 + 签名走唯一实现：payload 是 stableJson 的 base64，sig 是 ed25519 签名
const envelope = signPackage({ entries }, version, privB64, new Date())
const bytes = Buffer.from(envelope.payload, 'base64')
const sig = Buffer.from(envelope.sig, 'base64')

/**
 * 排练最该查的一件事：**密钥与 App 对不上时，发布会"成功"，但每台手机都拒收**，
 * 而界面上看不出来。所以这一项必须打出来。
 */
let keyMatchesApp = null
let keyHint = ''
try {
  assertKeyMatchesApp(privB64)
  keyMatchesApp = true
} catch (e) {
  keyMatchesApp = false
  keyHint = typeof e?.hint === 'string' ? e.hint : String(e?.message ?? e)
}

console.log(`私钥     ${generated ? '临时生成（演示用，不碰线上密钥）' : '使用提供的那把'}`)
console.log(`公钥     ${pubB64}`)
const note = generated ? '（临时密钥，这一项只演示比对动作）' : ''
console.log(`与 App   ${keyMatchesApp ? '一致' : '不一致（发出去的包所有手机都会拒收）'}${note}`)
if (!keyMatchesApp) console.log(`         ${keyHint}`)
console.log(`包版本   v${envelope.version}，${entries.length} 条`)
console.log(`包字节   ${bytes.length} B`)
console.log(`包哈希   ${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}`)
console.log(`签名     ${envelope.sig.slice(0, 44)}…（${sig.length} B）`)

/* ── 验签：正常包必须通过 ── */
const pub = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, pubRaw]), format: 'der', type: 'spki' })
const okNormal = verify(null, bytes, pub, sig)
console.log(`\n验签（原包）      ${okNormal ? '通过' : '失败'}`)

/* ── 篡改一个字节：必须拒收 ── */
const tampered = Buffer.from(bytes)
tampered[Math.floor(tampered.length / 2)] ^= 0x01
const okTampered = verify(null, tampered, pub, sig)
console.log(`验签（改一个字节） ${okTampered ? '通过（错！）' : '拒绝（正确）'}`)

/* ── 换一把公钥：必须拒收 ── */
const otherRaw = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(12)
const otherPub = createPublicKey({
  key: Buffer.concat([ED25519_SPKI_PREFIX, otherRaw]),
  format: 'der',
  type: 'spki',
})
const okOther = verify(null, bytes, otherPub, sig)
console.log(`验签（换一把公钥） ${okOther ? '通过（错！）' : '拒绝（正确）'}`)

// 临时生成的密钥本来就不可能跟 App 一致，那种情况下只演示比对动作、不算失败
const pass = okNormal && !okTampered && !okOther && (generated || keyMatchesApp !== false)
console.log(`\n结论：${pass ? '通过' : '不通过'}`)
process.exit(pass ? 0 : 1)
