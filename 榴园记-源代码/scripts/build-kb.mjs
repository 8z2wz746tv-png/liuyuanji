#!/usr/bin/env node
/**
 * 知识库打包 + 签名。三步顺序不能换：
 * ① 先过录入规范 §6 的守门（正文有剂量 / 未审定却带 dosage / 废弃不指路 → 判红）；
 * ② 序列化成**确定性字节**（键排序），同一份输入永远得到同一串字节；
 * ③ 用 ed25519 签那串字节。
 *
 * ⚠️ 私钥只走环境变量 `KB_SIGNING_KEY`，永不进仓库和日志。
 *    端上验签依赖 WebCrypto 的 Ed25519，验不了就拒收更新。
 *
 * 用法：
 *   node dist/build-kb.mjs --gen-key --key-out .scratch/kb-dev-key.b64
 *   KB_SIGNING_KEY=$(cat .scratch/kb-dev-key.b64) node dist/build-kb.mjs --version 2
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'

import { KB_BUNDLED_VERSION, LOCAL_ADVICE, lintAdvice, stableJson } from '@shiliu/contracts'
import { verifyKb } from '../src/domain/kbVerify'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const argv = process.argv.slice(2)
/**
 * 读一个 --name value 形式的命令行参数。
 * @param name 参数名（不带 --）
 * @param fallback 没给时用的值
 * @returns 字符串值，或 fallback
 */
function arg(name, fallback = null) {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
// 只看开关在不在（如 --gen-key），不需要取值
const has = (name) => argv.includes(`--${name}`)

/* ───────── 1. 守门：不合规的条目一条都不许打进去 ───────── */

/**
 * ⚠️ **规则在 `src/domain/adviceLint.ts` 里，这里不再写一份**。
 *
 *    那 5 条要在**三个地方**各拦一次（后台表单 / 服务端提交 / 这里打包），
 *    写三遍的话改一处漏两处就是"某个入口能发出危险内容" ——
 *    而那正是这个后台存在的唯一理由。
 *
 *    ⚠️ 原来这份是**唯一**的一份，只在这里生效 ——
 *       结果是"能存进数据库的错数据"要等到打包才发现，而那时已经存了很久。
 */
const lint = lintAdvice

/* ───────── 2. 确定性序列化 ───────── */

/**
 * ⚠️ **实现搬到了 `@shiliu/contracts`**：发布搬到后端之后，
 *    后端拼包和这里打包必须序列化出**同一串字节**。各写一份的话，
 *    哪天加个字段一边排进键序一边没有，症状是"某些条目端上拒收"，
 *    而错误信息只有一句 `bad_signature`。
 */
const stable = stableJson

/* ───────── 主流程 ───────── */

/**
 * 生成一对 ed25519 开发密钥。
 * @param keyOut 私钥落盘路径，来自 --key-out（默认 .scratch/kb-dev-key.b64）
 * @sideEffect 写文件（权限 0600）+ 往 stdout 打公钥；私钥内容不打印
 */
function genKey(keyOut) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' })
  mkdirSync(dirname(resolve(keyOut)), { recursive: true })
  writeFileSync(resolve(keyOut), Buffer.from(pkcs8).toString('base64') + '\n', { mode: 0o600 })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  // ⚠️ 私钥不打印。只告诉你去哪拿，以及公钥长什么样（公钥可以公开）
  console.log(`私钥已写入 ${keyOut}（dev 用；生产密钥请放密钥管理服务，永不要落仓库）`)
  console.log(`公钥(raw base64)：${Buffer.from(spki).subarray(12).toString('base64')}`)
}

/**
 * 主流程：守门 → 确定性序列化 → 签名 → 写产物 → 用端上那套 verifyKb 自验一遍。
 * 每个失败点都 exit 1 并说清缺什么（版本非法 / 守门不过 / 缺 KB_SIGNING_KEY / 密钥类型不对 / 自验失败）。
 * @sideEffect 写 dist/kb/kb.json、kb.payload.json 与 packages/contracts/src/kbKey.ts
 */
async function main() {
  if (has('gen-key')) return genKey(arg('key-out', join(ROOT, '.scratch/kb-dev-key.b64')))

  // ⚠️ 默认版本从 contracts 取（`KB_BUNDLED_VERSION`），**不在这里写死** ——
  //    发布方要拿它当版本下限，两边各写一个数迟早不一致
  const version = Number(arg('version', String(KB_BUNDLED_VERSION)))
  if (!Number.isInteger(version) || version < 1) {
    console.error('--version 必须是 ≥1 的整数')
    process.exit(1)
  }

  // 1) 守门
  const errors = lint(LOCAL_ADVICE)
  if (errors.length) {
    console.error(`知识库守门没过，${errors.length} 个问题，拒绝打包：`)
    for (const e of errors) console.error(`  - ${e}`)
    process.exit(1)
  }
  console.log(`守门通过：${LOCAL_ADVICE.length} 条建议，剂量/审定/指路/来源都合规`)

  // 2) 序列化
  const pkg = { version, generatedAt: new Date().toISOString(), entries: LOCAL_ADVICE }
  const bytes = Buffer.from(stable(pkg), 'utf8')

  // 3) 签名
  const keyB64 = process.env.KB_SIGNING_KEY
  if (!keyB64) {
    console.error('缺少环境变量 KB_SIGNING_KEY（base64 的 PKCS#8 私钥）。私钥不许写进仓库，所以只能从环境来。')
    process.exit(1)
  }
  let priv
  try {
    priv = createPrivateKey({ key: Buffer.from(keyB64.trim(), 'base64'), format: 'der', type: 'pkcs8' })
  } catch (e) {
    console.error('KB_SIGNING_KEY 读不出来（要 base64 的 PKCS#8 DER）：', e.message)
    process.exit(1)
  }
  if (priv.asymmetricKeyType !== 'ed25519') {
    console.error(`KB_SIGNING_KEY 是 ${priv.asymmetricKeyType}，要 ed25519`)
    process.exit(1)
  }
  const sig = sign(null, bytes, priv)

  // 4) 写产物
  const outDir = resolve(arg('out', join(ROOT, 'dist/kb')))
  mkdirSync(outDir, { recursive: true })
  const envelope = {
    payload: bytes.toString('base64'),
    sig: sig.toString('base64'),
  }
  writeFileSync(join(outDir, 'kb.json'), JSON.stringify(envelope, null, 2) + '\n')
  writeFileSync(join(outDir, 'kb.payload.json'), bytes)

  // 公钥写进端上（公钥可以进仓库；私钥不行）
  const spki = createPublicKey(priv).export({ type: 'spki', format: 'der' })
  const pubRaw = Buffer.from(spki).subarray(12).toString('base64')
  /**
   * ⚠️ 公钥写进 **contracts**（共享包），不是只写进端上 ——
   *    因为**发布方也要知道端上认哪把钥匙**：worker 拿私钥签之前先比一下，
   *    对不上就当场失败。不写进共享包的话，"发的包手机上全拒收"
   *    只能到手机上才看得出来（端上只报一句 `bad_signature`）。
   *    端上 `src/domain/kbKey.ts` 现在只是 re-export。
   */
  writeFileSync(
    join(ROOT, 'packages/contracts/src/kbKey.ts'),
    `/**\n * 知识库签名公钥（raw ed25519，base64）。\n *\n * ⚠️ **由 scripts/build-kb.mjs 自动写入，别手改**——手改之后端上验签会全部失败。\n * 公钥可以进仓库，私钥不行。\n */\nexport const KB_PUBLIC_KEY =\n  '${pubRaw}'\n`
  )

  console.log(`已打包：version=${version}，${LOCAL_ADVICE.length} 条，${bytes.length} 字节`)
  console.log(`  ${join(outDir, 'kb.json')}`)
  console.log(`  公钥已写入 packages/contracts/src/kbKey.ts（端上 re-export 它）`)

  // 5) 自己打的包自己先验一遍：用**端上那套 verifyKb**，不是另写一套判断
  const result = await verifyKb(envelope, version - 1, pubRaw)
  if (!result.ok) {
    console.error(`自己打的包验不过（${result.reason}）——不许发布。`)
    process.exit(1)
  }
  console.log(`自验通过：端上确认能验签，解析出 ${result.pkg.entries.length} 条`)
}

await main()
