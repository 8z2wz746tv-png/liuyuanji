#!/usr/bin/env node
/**
 * 生成 Ed25519 的 PKCS#8 / SPKI 密钥对，写成 `.env` 能用的**单行 PEM**。
 *
 * ⚠️ **只用 Node 内置的 WebCrypto，不依赖任何 npm 包**。
 *    第一版用了 `jose` 做自检、放在 `backend/scripts/` 里 ——
 *    结果**打包到别的机器上跑不起来**：那份包里只有 `infra/`，
 *    没有 `backend/` 也没有它的 `node_modules`。
 *    密钥生成是**部署的第一步**，这一步不能有依赖。
 *
 * ⚠️ 扩展名必须是 `.mjs`（纯 JS、不带类型注解）：
 *    `.mjs` **不做类型剥离**，写 `: Buffer` 会直接 SyntaxError。
 *
 * ⚠️ **为什么是 PEM 不是裸 base64**：后端调 `jose` 的
 *    `importPKCS8(key, 'EdDSA')`，它要 PEM 文本；给裸 base64 会报
 *    `"pkcs8" must be PKCS#8 formatted string` 并**拒绝启动**。
 *
 * ⚠️ **为什么压成一行、换行写成字面量 `\n`**：`.env` 一个键只能占一行，
 *    真换行的话 shell 的 `$(...)` 会把值截断成第一行（实测拿到的是
 *    `-----BEGIN PRIVATE KEY-----` 就完了）。这正是
 *    `backend/src/shared/dotenv.ts` 支持的写法。
 *
 * 用法：node gen-jwt-keys.mjs <输出文件>
 *       输出两行：第 1 行私钥、第 2 行公钥
 */
import { writeFileSync } from 'node:fs'
import { webcrypto } from 'node:crypto'

const out = process.argv[2]
if (!out) {
  console.error('用法：node gen-jwt-keys.mjs <输出文件>')
  process.exit(1)
}

/** DER → 单行 PEM。**换行是字面量反斜杠 n**，不是真换行 */
function oneLinePem(der, label) {
  const wrapped = (der.toString('base64').match(/.{1,64}/g) ?? []).join('\\n')
  return `-----BEGIN ${label}-----\\n${wrapped}\\n-----END ${label}-----\\n`
}

/** 反向：单行 PEM → DER（自检用） */
function pemToDer(pem) {
  const body = pem
    .replace(/\\n/g, '\n')
    .split('\n')
    .filter((l) => l && !l.startsWith('-----'))
    .join('')
  return Buffer.from(body, 'base64')
}

const { privateKey, publicKey } = await webcrypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])

const priv = oneLinePem(Buffer.from(await webcrypto.subtle.exportKey('pkcs8', privateKey)), 'PRIVATE KEY')
const pub = oneLinePem(Buffer.from(await webcrypto.subtle.exportKey('spki', publicKey)), 'PUBLIC KEY')

// ⚠️ **写之前先自检**：导得回来才算生成对了。
//    不查的话错要等到后端启动才暴露，而那时的报错是
//    `"pkcs8" must be PKCS#8 formatted string` —— 说的是格式，看不出是生成错了。
await webcrypto.subtle.importKey('pkcs8', pemToDer(priv), { name: 'Ed25519' }, true, ['sign'])
await webcrypto.subtle.importKey('spki', pemToDer(pub), { name: 'Ed25519' }, true, ['verify'])

writeFileSync(out, `${priv}\n${pub}\n`, { mode: 0o600 })
console.error('  ✓ 密钥对生成并自检通过')
