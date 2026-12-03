/**
 * 知识库签名密钥的小工具：`check` 核对三处是否一致，`rotate` 换一对新的。
 *
 * ⚠️ 为什么需要它：私钥（`.scratch/kb-dev-key.b64`）、端上烧的公钥
 *    （`packages/contracts/src/kbKey.ts`）、以及 App 真正加载的
 *    `packages/contracts/dist/kbKey.js` 是**三处**。任一处没跟上，
 *    症状都是"发布成功但手机拒收"，而端上只报一句 `bad_signature`。
 *
 * 用法：
 *   node infra/setup/kb-key.mjs check      # 启动脚本每次都会调它
 *   node infra/setup/kb-key.mjs rotate     # 生成新密钥对 + 写公钥 + 重建 contracts
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const KEY_FILE = join(ROOT, '.scratch', 'kb-dev-key.b64')
const KEY_TS = join(ROOT, 'packages', 'contracts', 'src', 'kbKey.ts')
const KEY_JS = join(ROOT, 'packages', 'contracts', 'dist', 'kbKey.js')
/** SPKI 头 12 字节去掉就是 raw ed25519 公钥 —— 跟 build-kb.mjs 同一套算法 */
const SPKI_HEAD = 12

/**
 * 从 base64 的 PKCS#8 私钥推出 raw 公钥（base64）。
 * @param privB64 `.scratch/kb-dev-key.b64` 的内容
 * @returns raw ed25519 公钥，base64
 */
function pubFromPriv(privB64) {
  const priv = createPrivateKey({
    key: Buffer.from(privB64.trim(), 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  const der = createPublicKey(priv).export({ type: 'spki', format: 'der' })
  return Buffer.from(der).subarray(SPKI_HEAD).toString('base64')
}

/**
 * 从文件里抓 `KB_PUBLIC_KEY = '...'` 的值（src 和 dist 都能用）。
 * @param p 文件路径
 * @returns 公钥字符串；文件不在或抓不到时给 null
 */
function readPubFrom(p) {
  if (!existsSync(p)) return null
  const m = readFileSync(p, 'utf8').match(/KB_PUBLIC_KEY\s*=\s*['"]([^'"]+)['"]/)
  return m ? m[1] : null
}

/**
 * 核对私钥、src、dist 三处公钥是否一致。
 * @returns 全部一致给 true；缺文件或不一致给 false（每处都会打印）
 */
function check() {
  if (!existsSync(KEY_FILE)) {
    console.log('  [kb] no private key at .scratch/kb-dev-key.b64 — publishing disabled')
    return false
  }
  const fromPriv = pubFromPriv(readFileSync(KEY_FILE, 'utf8'))
  const src = readPubFrom(KEY_TS)
  const dist = readPubFrom(KEY_JS)
  const same = (a, b) => a !== null && b !== null && a === b

  if (same(fromPriv, src) && same(src, dist)) {
    console.log('  [kb] key pair OK: private key matches contracts (src + dist)')
    return true
  }
  if (!same(fromPriv, src)) {
    console.log('  [kb] MISMATCH: private key does NOT match packages/contracts/src/kbKey.ts')
    console.log('       phones would reject every package. Run 轮换密钥.bat to re-pair.')
  } else {
    console.log('  [kb] MISMATCH: contracts/dist is stale (src is correct).')
    console.log('       run: cd packages/contracts && npm run build')
  }
  return false
}

/**
 * 生成一对新密钥：写私钥、把公钥写进 contracts、重建 dist、清 vite 依赖缓存。
 * @sideEffect 覆盖 `.scratch/kb-dev-key.b64` 与 `packages/contracts/src/kbKey.ts`；
 *             跑一次 `npm run build`；删 `node_modules/.vite`
 */
function rotate() {
  const { privateKey } = generateKeyPairSync('ed25519')
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' })
  mkdirSync(dirname(KEY_FILE), { recursive: true })
  writeFileSync(KEY_FILE, Buffer.from(pkcs8).toString('base64') + '\n', { mode: 0o600 })
  const pub = pubFromPriv(readFileSync(KEY_FILE, 'utf8'))
  console.log('  [kb] new private key -> .scratch/kb-dev-key.b64 (gitignored, KEEP A BACKUP)')

  // 格式跟 build-kb.mjs 写出来的一模一样，免得两处漂
  writeFileSync(
    KEY_TS,
    '/**\n * 知识库签名公钥（raw ed25519，base64）。\n *\n' +
      ' * ⚠️ **由 scripts/build-kb.mjs 自动写入，别手改**——手改之后端上验签会全部失败。\n' +
      ' * 公钥可以进仓库，私钥不行。\n */\n' +
      `export const KB_PUBLIC_KEY =\n  '${pub}'\n`
  )
  console.log('  [kb] public key  -> packages/contracts/src/kbKey.ts')
  console.log(`        ${pub}`)

  // ⚠️ 直接调 tsc，不走 `npm run build`：npm 在 Windows 上要经过 cmd.exe，
  //    而仓库路径含中文（榴园记），经 cmd 转手容易被代码页弄坏。
  const contracts = join(ROOT, 'packages', 'contracts')
  const tscLocal = join(contracts, 'node_modules', 'typescript', 'bin', 'tsc')
  const tsc = existsSync(tscLocal) ? tscLocal : join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
  const build = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json'], { cwd: contracts, stdio: 'inherit' })
  if (build.status !== 0) {
    console.error('  [kb] contracts build FAILED — fix it before publishing')
    process.exitCode = 1
    return
  }

  // ⚠️ vite 会把 @shiliu/contracts 预构建进 node_modules/.vite/deps。
  //    不删的话端上还用旧公钥验新包 —— 全部拒收，而报错只有一句 bad_signature。
  rmSync(join(ROOT, 'node_modules', '.vite'), { recursive: true, force: true })
  console.log('  [kb] contracts rebuilt, vite dep cache cleared')

  if (!check()) process.exitCode = 1
  console.log('\n  Next: restart worker + H5 (run 启动开发环境.bat), then publish in the admin UI.')
  console.log('  Rotating the key means the packaged App must be rebuilt (the pubkey is compiled in).')
}

const cmd = process.argv[2]
if (cmd === 'check') {
  if (!check()) process.exitCode = 1
} else if (cmd === 'rotate') {
  rotate()
} else {
  console.error('usage: node infra/setup/kb-key.mjs <check|rotate>')
  process.exit(1)
}
