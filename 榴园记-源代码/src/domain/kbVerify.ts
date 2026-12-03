import type { KbEnvelope, KbPackage } from '@shiliu/contracts'
import { hashes, verify as nobleVerify } from '@noble/ed25519'
import { b64ToBytes, utf8Decode } from './codec'
import { sha512 } from '@noble/hashes/sha2.js'

// 消费方：services/kb.ts 拉到更新包后调 verifyKb；结果交给 store，
// 通过就整份替换内置建议，不通过就保留内置并记一条拒收原因

/**
 * 【演示功能③ · 一键发布与签名】 ⚠️ WebCrypto 的 Ed25519 **不是到处都有**：安卓模拟器自带 Chrome 124（Ed25519 到 137 才进
 *    WebCrypto）会 `NotSupportedError`；非安全上下文（http:// 局域网 IP）里 `crypto.subtle` 整个没有。
 *    原来直��返回 `no_crypto` 就拒收整包 —— 农户看到"还没有发过资讯"，内容其实好好的。
 * ⚠️ 所以补一个纯 JS Ed25519（@noble/ed25519，MIT）兜底：同一个算法、同一把公钥、同一份原始字节，
 *    **不是跳过校验**，只是换个实现算同一个式子。原生能用就先用原生。
 */
hashes.sha512 = sha512

/**
 * 知识库更新包的验签。纯逻辑不碰网络，所以能单测。
 *
 * 三条铁律：① 签的是**原始字节**，验的也必须原样 —— 收到 JSON 再 stringify 一遍
 * 重新验签会因为键顺序/空格/数字写法变化而对不上；② 验不过就**拒收**，
 * 不是"警告一下照样用"；③ 版本不前进也拒收（防回滚）。
 * ⚠️ 依赖 WebCrypto 的 Ed25519，拿不到就返回 `no_crypto` 并拒收更新 ——
 *    宁可不更新，也不装一个没验过的包。
 */

/**
 * ⚠️ `KbPackage` / `KbEnvelope` 的形状搬到了 `@shiliu/contracts` ——
 *    **发布方（后端）和验证方（手机）必须认同一个形状**。
 *    这里只 re-export，调用方的 import 路径不用改。
 */
export type { KbEnvelope, KbPackage } from '@shiliu/contracts'
/** ⚠️ 内置那份的版本号。**从 contracts 来** —— 发布方要拿它当版本下限，两边必须同一个数 */
export { KB_BUNDLED_VERSION } from '@shiliu/contracts'

export type KbRejectReason =
  /** 拿不到 WebCrypto，无法验签 */
  | 'no_crypto'
  /** 签名不对：包被篡改、或不是我们的私钥签的 */
  | 'bad_signature'
  /** 版本没有前进（含回滚攻击） */
  | 'older_version'
  /** 解码出来不是我们要的形状 */
  | 'bad_shape'

export type KbVerifyResult =
  /** ⚠️ `warnings` 是"可选的某一段读不懂、已跳过"。**空数组是常态** */
  | { ok: true; pkg: KbPackage; warnings: string[] }
  | { ok: false; reason: KbRejectReason }

/**
 * @param r 拒收原因，来自 verifyKb 返回的 reason
 * @returns 一句说给农户听的话（明说"继续用自带的建议"）；当前仓库内暂无调用点
 */
export function kbRejectText(r: KbRejectReason): string {
  switch (r) {
    case 'no_crypto':
      return '这台设备不支持验签，继续用自带的建议'
    case 'bad_signature':
      return '更新包验证不通过，已拒收，继续用自带的建议'
    case 'older_version':
      return '这个包不比当前的新，已拒收'
    case 'bad_shape':
      return '更新包读不懂，已拒收'
  }
}

/** 建议那一段：每一条必须有 id/text/reviewed/stages/source */
function isAdviceEntry(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false
  const a = e as Record<string, unknown>
  return (
    typeof a.id === 'string' &&
    typeof a.text === 'string' &&
    typeof a.reviewed === 'string' &&
    Array.isArray(a.stages) &&
    typeof a.source === 'object' &&
    a.source !== null
  )
}

/** 政策/资讯那一段 */
function isNotice(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false
  const n = e as Record<string, unknown>
  return (
    typeof n.id === 'string' &&
    (n.kind === 'policy' || n.kind === 'article') &&
    typeof n.title === 'string' &&
    typeof n.summary === 'string' &&
    Array.isArray(n.body) &&
    typeof n.publishedOn === 'string' &&
    typeof n.source === 'object' &&
    n.source !== null
  )
}

/** 行情那一段 */
function isMarket(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false
  const m = v as Record<string, unknown>
  if (typeof m.asOf !== 'string' || !Array.isArray(m.items)) return false
  return m.items.every((x) => {
    if (typeof x !== 'object' || x === null) return false
    const it = x as Record<string, unknown>
    // ⚠️ 价格必须是**字符串**：number 的话 3.85 会变成 3.8499999999999996 上屏
    return (
      typeof it.variety === 'string' &&
      typeof it.price === 'string' &&
      typeof it.unit === 'string' &&
      typeof it.quotedOn === 'string' &&
      (it.change === null || typeof it.change === 'number')
    )
  })
}

/** 区域观测那一段 */
function isObservation(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false
  const o = e as Record<string, unknown>
  return (
    typeof o.id === 'string' &&
    typeof o.region === 'string' &&
    typeof o.subject === 'string' &&
    typeof o.level === 'string' &&
    typeof o.observedOn === 'string' &&
    typeof o.detail === 'string' &&
    Array.isArray(o.stages)
  )
}

/**
 * 形状检查。**分两级**：
 * ① `entries` 是主内容，坏一条就**整包拒收**（端上宁可继续用自带那份）
 * ② `notices` / `market` / `observations` 是**可选**的附加段 ——
 *    坏的那一段**丢掉并记一条 warning**，不让它弄坏整包
 *    （docs/AGENTS.md §三：坏的可选资料不能弄坏主结果，但要留痕）
 */
function checkPackage(v: unknown): { pkg: KbPackage; warnings: string[] } | null {
  if (typeof v !== 'object' || v === null) return null
  const p = v as Record<string, unknown>
  if (typeof p.version !== 'number' || !Number.isFinite(p.version)) return null
  if (typeof p.generatedAt !== 'string') return null
  if (!Array.isArray(p.entries)) return null
  if (!p.entries.every(isAdviceEntry)) return null

  const warnings: string[] = []
  const pkg: KbPackage = {
    version: p.version,
    generatedAt: p.generatedAt,
    entries: p.entries as KbPackage['entries'],
  }

  if (p.notices !== undefined) {
    if (Array.isArray(p.notices) && p.notices.every(isNotice)) {
      pkg.notices = p.notices as KbPackage['notices']
    } else {
      warnings.push('政策/资讯那一段读不懂，这一版先跳过')
    }
  }
  if (p.market !== undefined) {
    if (isMarket(p.market)) pkg.market = p.market as KbPackage['market']
    else warnings.push('行情那一段读不懂，这一版先跳过')
  }
  if (p.observations !== undefined) {
    if (Array.isArray(p.observations) && p.observations.every(isObservation)) {
      pkg.observations = p.observations as KbPackage['observations']
    } else {
      warnings.push('区域观测那一段读不懂，这一版先跳过')
    }
  }
  return { pkg, warnings }
}

/**
 * @param env 收到的信封，{ payload, sig } 两段都是 base64；
 *   来自 services/kb.ts 拉到的响应体 data
 * @param currentVersion 端上自带那份的版本。新包必须**严格大于**它
 * @param publicKeyB64 验签公钥（base64 的 raw 32 字节）。services/kb.ts 传 KB_PUBLIC_KEY
 * @returns 通过给 { ok:true, pkg, warnings }，store 拿 pkg 整份替换内置建议；
 *   不通过给 { ok:false, reason }，store 保留内置那份并记下原因
 */
export async function verifyKb(
  env: unknown,
  currentVersion: number,
  publicKeyB64: string
): Promise<KbVerifyResult> {
  if (typeof env !== 'object' || env === null) return { ok: false, reason: 'bad_shape' }
  const { payload, sig } = env as Partial<KbEnvelope>
  if (typeof payload !== 'string' || typeof sig !== 'string') {
    return { ok: false, reason: 'bad_shape' }
  }

  const subtle = globalThis.crypto?.subtle

  const raw = b64ToBytes(payload)
  const sigBytes = b64ToBytes(sig)
  const keyBytes = b64ToBytes(publicKeyB64)
  if (!raw || !sigBytes || !keyBytes) return { ok: false, reason: 'bad_shape' }

  /**
   * ⚠️ 三种情况，处理不一样：
   *    ① 有 WebCrypto 且支持 Ed25519 → 用它（原生最快）
   *    ② 有 WebCrypto 但**不支持** Ed25519（新老浏览器差异）→ 纯 JS
   *    ③ 压根没有 `crypto.subtle`（非安全上下文）→ 纯 JS
   *    ⚠️ 但"WebCrypto 说签名不对"**不落到纯 JS 再试一遍**：
   *       那是真的不对（被篡改/换钥），换实现重算一遍只是浪费，还会让
   *       代码读起来像"再试一次就能过"。
   */
  if (!subtle) {
    const ok = nobleVerify(sigBytes, raw, keyBytes)
    if (!ok) return { ok: false, reason: 'bad_signature' }
    return finish(raw, currentVersion)
  }

  let valid = false
  try {
    // 公钥是 raw 32 字节，WebCrypto 要的是 SPKI，前面得补 DER 头
    const SPKI_PREFIX = new Uint8Array([
      0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ])
    const spki = new Uint8Array(SPKI_PREFIX.length + keyBytes.length)
    spki.set(SPKI_PREFIX)
    spki.set(keyBytes, SPKI_PREFIX.length)
    const key = await subtle.importKey('spki', spki, { name: 'Ed25519' }, false, ['verify'])
    // ⚠️ 验的是 raw（收到的原始字节），不是重新序列化出来的东西
    valid = await subtle.verify({ name: 'Ed25519' }, key, sigBytes, raw)
  } catch {
    // 这一步抛错 = 这台设备的 WebCrypto 不支持 Ed25519（老 WebView 就是这样）。
    // 不是"签名不对"，所以换纯 JS 实现算一次；它要也说不对，才算签名不对。
    valid = nobleVerify(sigBytes, raw, keyBytes)
  }
  if (!valid) return { ok: false, reason: 'bad_signature' }

  return finish(raw, currentVersion)
}

/** 验签通过之后的步骤：解析 → 形状检查 → 版本比较。抽出来给两条验签路径共用 */
function finish(raw: Uint8Array, currentVersion: number): KbVerifyResult {
  let pkg: unknown
  try {
    pkg = JSON.parse(utf8Decode(raw))
  } catch {
    return { ok: false, reason: 'bad_shape' }
  }
  const checked = checkPackage(pkg)
  if (checked === null) return { ok: false, reason: 'bad_shape' }
  // 签名过了才轮到版本——先验签再谈更新，顺序不能反
  if (checked.pkg.version <= currentVersion) return { ok: false, reason: 'older_version' }

  return { ok: true, pkg: checked.pkg, warnings: checked.warnings }
}

/** 这台设备到底支不支持 Ed25519（用来把"不支持"和"被篡改"分开报） */
/**
 * @returns 这台设备的 WebCrypto 是否支持 Ed25519；用来把「设备不支持」
 *   和「包被篡改」分开报。当前仓库内暂无调用点
 */
export async function ed25519Available(): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return false
  try {
    await subtle.generateKey({ name: 'Ed25519' } as AlgorithmIdentifier, false, ['sign', 'verify'])
    return true
  } catch {
    return false
  }
}
