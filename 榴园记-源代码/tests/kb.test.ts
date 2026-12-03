import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as nodeSign, type KeyObject } from 'node:crypto'

import { verifyKb, ed25519Available, type KbPackage } from '@/domain/kbVerify'

/**
 * 知识库更新包的验签守门。**B5 清单里的"篡改包拒收"就是这里。**
 *
 * 用 Node 自带的 ed25519 签，WebCrypto 验——跟端上跑的是同一套数学。
 */

/** 现造一对 ed25519 密钥。返回 `pubRawB64` = SPKI 去掉 12 字节 DER 头后的裸公钥（base64） */
function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  // ed25519 的 SPKI 是 12 字节 DER 头 + 32 字节裸公钥
  assert.equal(spki.length, 44)
  return { priv: privateKey, pubRawB64: spki.subarray(12).toString('base64') }
}

/**
 * 按端上认得的样子封一个信封：`payload` = 原文 base64，`sig` = 对**原始 json 字节**签的名。
 * ⚠️ 签名是对原文签的，不是对 base64 签的 —— 想造篡改样本就改 payload 不动 sig。
 */
function envelope(json: string, priv: KeyObject) {
  return {
    payload: Buffer.from(json, 'utf8').toString('base64'),
    sig: nodeSign(null, Buffer.from(json, 'utf8'), priv).toString('base64'),
  }
}

/** 一份最小的合法知识库包（1 条建议）：版本 2，后面各用例按需改 `version` 或塞坏段 */
const PKG: KbPackage = {
  version: 2,
  generatedAt: '2026-10-11T00:00:00.000Z',
  entries: [
    {
      id: 'a',
      stages: ['fruit_growth'],
      region: 'xx',
      kind: 'operation',
      text: '正文',
      source: { type: 'institute', ref: 'https://example.org/a', date: '2020-01-01' },
      reviewed: 'unreviewed',
    },
  ],
}

// 前置条件自检：跑测试的这台 Node 得支持 ed25519，否则后面的验签结论都不成立
test('这台设备支持 ed25519（不支持的话下面全没意义）', async () => {
  assert.equal(await ed25519Available(), true)
})

/**
 * ⚠️ **模拟旧设备**：安卓模拟器自带 Chrome 124 / 老 WebView 的 WebCrypto **没有 Ed25519**
 *    （`generateKey({name:'Ed25519'})` 直接 `NotSupportedError`），
 *    非安全上下文里 `crypto.subtle` 更是整个不存在。
 *    这两种情况下验签必须靠内置的纯 JS 实现跑通 —— 否则整包被拒，
 *    农户看到的是"还没有发过资讯"，而内容其实是好的（实测踩过）。
 */
test('设备不支持 WebCrypto Ed25519（旧 WebView）→ 纯 JS 实现仍要验过', async () => {
  const { priv, pubRawB64 } = keypair()
  const env = envelope(JSON.stringify(PKG), priv)

  const desc = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle')
  // `undefined` 值模拟"没有 subtle"（非安全上下文就是这样）
  Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true })
  try {
    const r = await verifyKb(env, 1, pubRawB64)
    assert.equal(r.ok, true, '没有 WebCrypto 时也必须验得过')
  } finally {
    if (desc) Object.defineProperty(globalThis.crypto, 'subtle', desc)
  }
})

// 断言挂了 = 兜底实现只验"格式对"不验"签名对"，篡改包会被放行
test('纯 JS 兜底也认得出篡改（不是"换个实现就放行"）', async () => {
  const { priv, pubRawB64 } = keypair()
  const json = JSON.stringify(PKG)
  const env = envelope(json, priv)
  env.payload = Buffer.from(json.replace('"正文"', '"被改过的正文"'), 'utf8').toString('base64')

  const desc = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle')
  Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true })
  try {
    const r = await verifyKb(env, 1, pubRawB64)
    assert.equal(r.ok, false)
    if (!r.ok) assert.equal(r.reason, 'bad_signature')
  } finally {
    if (desc) Object.defineProperty(globalThis.crypto, 'subtle', desc)
  }
})

/**
 * ⚠️ **模拟 App 运行时**：uni-app 的 App 端是自带 V8，**没有 `atob` / `TextDecoder`**
 *    （这两个是浏览器 API）。原来 base64 解码用 `atob`，App 里直接抛错 → 判成
 *    `bad_shape` → 整包被拒 → 资讯/政策/行情全空，而 H5 端一切正常。
 *    这条把"没有这两个 API 也要验得过"钉住。
 */
test('没有 atob / TextDecoder（App 端）→ 验签仍要通过', async () => {
  const { priv, pubRawB64 } = keypair()
  const env = envelope(JSON.stringify(PKG), priv)

  const g = globalThis as Record<string, unknown>
  const savedAtob = g.atob
  const savedTD = g.TextDecoder
  delete g.atob
  delete g.TextDecoder
  try {
    const r = await verifyKb(env, 1, pubRawB64)
    assert.equal(r.ok, true, 'App 运行时（无 atob/TextDecoder）也必须验得过')
  } finally {
    if (savedAtob) g.atob = savedAtob
    if (savedTD) g.TextDecoder = savedTD
  }
})

// 正向基线：签名对、包版本 2 > 本地 1 → 必须接受并带回 pkg
test('正常：签名对 + 版本更新 → 接受', async () => {
  const { priv, pubRawB64 } = keypair()
  const r = await verifyKb(envelope(JSON.stringify(PKG), priv), 1, pubRawB64)
  assert.equal(r.ok, true)
  if (r.ok) assert.equal(r.pkg.version, 2)
})

// 断言挂了 = 改过正文的包还能装上（等于验签没用）
test('篡改内容：改了正文但签名没跟着改 → 拒收', async () => {
  const { priv, pubRawB64 } = keypair()
  const json = JSON.stringify(PKG)
  const env = envelope(json, priv)
  // 签名之后偷偷改一个字节（把正文换掉）
  env.payload = Buffer.from(json.replace('"正文"', '"被改过的正文"'), 'utf8').toString('base64')
  const r = await verifyKb(env, 1, pubRawB64)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'bad_signature')
})

// 把一个签名字节翻一位：内容合法、签名非法 → 必须报 `bad_signature`
test('篡改签名 → 拒收', async () => {
  const { priv, pubRawB64 } = keypair()
  const env = envelope(JSON.stringify(PKG), priv)
  const b = Buffer.from(env.sig, 'base64')
  b[0] ^= 0xff // 翻一位
  env.sig = b.toString('base64')
  const r = await verifyKb(env, 1, pubRawB64)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'bad_signature')
})

// 断言挂了 = 签名本身有效就放行，没校验"是不是我们的公钥签的"
test('别的私钥签的包 → 拒收（签名合法但不是我们的人签的）', async () => {
  const mine = keypair()
  const theirs = keypair()
  const env = envelope(JSON.stringify(PKG), theirs.priv)
  const r = await verifyKb(env, 1, mine.pubRawB64)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'bad_signature')
})

// 断言挂了 = 同版本反复覆盖安装，界面会重复提示"有更新"
test('版本相同 → 拒收（不算更新）', async () => {
  const { priv, pubRawB64 } = keypair()
  const r = await verifyKb(envelope(JSON.stringify(PKG), priv), 2, pubRawB64)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'older_version')
})

// 旧包用真私钥签的也拒：本地已到 5，包里是 1 → `older_version`
test('回滚攻击：拿一个签过名的旧包把知识库打回去 → 拒收', async () => {
  const { priv, pubRawB64 } = keypair()
  const old = { ...PKG, version: 1 }
  const r = await verifyKb(envelope(JSON.stringify(old), priv), 5, pubRawB64)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'older_version')
})

// 检查顺序的守门：签名错必须先报 `bad_signature`，不能被版本更新挡在前面
test('先验签再谈版本：版本很新但签名错 → 拒收，不许放行', async () => {
  const { priv, pubRawB64 } = keypair()
  const fake = { ...PKG, version: 999 }
  const json = JSON.stringify(fake)
  const env = envelope(json, priv)
  env.payload = Buffer.from(json.replace('999', '9999'), 'utf8').toString('base64')
  const r = await verifyKb(env, 1, pubRawB64)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'bad_signature', '签名错就该报签名错，不能被版本检查挡在前面')
})

// 签名没问题但解出来不是知识库 → `bad_shape`，别让坏包进 store
test('签名对但内容不是我们要的形状 → 拒收', async () => {
  const { priv, pubRawB64 } = keypair()
  const r = await verifyKb(envelope(JSON.stringify({ 随便: 1 }), priv), 0, pubRawB64)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'bad_shape')
})

// 断言挂了 = JSON 解析抛异常冒到上层（调用方只处理 `ok:false`）
test('签名对但 payload 不是合法 JSON → 拒收', async () => {
  const { priv, pubRawB64 } = keypair()
  const r = await verifyKb(envelope('{不是 json', priv), 0, pubRawB64)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.reason, 'bad_shape')
})

// 四种畸形输入：null / 字符串 / 空对象 / 字段类型错，都必须是 `ok:false` 而不是 throw
test('信封形状不对 → 拒收，不是抛异常', async () => {
  const { pubRawB64 } = keypair()
  for (const bad of [null, 'str', {}, { payload: 1, sig: 2 }]) {
    const r = await verifyKb(bad, 0, pubRawB64)
    assert.equal(r.ok, false)
    if (!r.ok) assert.equal(r.reason, 'bad_shape')
  }
})

/**
 * **包形状的向后兼容**：加了 notices / market / observations 三段之后，
 * 旧端（只认 entries）和新端（认四段）要能互相接得上。
 *
 * ⚠️ 这两条是"不许静默降级"那条规矩的落地：
 *    · 可选的段**读不懂就丢掉 + 记一条 warning**，**不弄坏主结果**（entries 还是好的）
 *    · 主内容（entries）坏一条就**整包拒收** —— 那条不能容忍
 */
// 旧端发的包（只有 entries）在新端照收，且不该冒出 warning
test('兼容：只有 entries 的旧包照收，warnings 是空的', async () => {
  const { priv, pubRawB64 } = keypair()
  const r = await verifyKb(envelope(JSON.stringify(PKG), priv), 1, pubRawB64)
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.deepEqual(r.warnings, [], '旧包不该有 warning')
  assert.equal(r.pkg.entries.length, 1)
  assert.equal(r.pkg.notices, undefined, '没发过的段就是 undefined，不是空数组')
})

// 前半：坏的可选段只降级。后半：entries 坏一条就整包拒 —— 两档容忍度不同，别写混
test('兼容：可选的段读不懂 → 丢掉它 + 记 warning，entries 照样能用', async () => {
  const { priv, pubRawB64 } = keypair()
  // notices 里少一个必填字段（summary），market 的 change 给了字符串
  const 坏包 = {
    ...PKG,
    version: 3,
    notices: [{ id: 'n1', kind: 'policy', title: '标题' }],
    market: { asOf: '2026-08-20', items: [{ variety: '净皮甜', price: '3.85', unit: '元/斤', quotedOn: '2026-08-20', change: '涨' }] },
  }
  const r = await verifyKb(envelope(JSON.stringify(坏包), priv), 1, pubRawB64)
  assert.equal(r.ok, true, '坏的**可选**段不该让整包被拒')
  if (!r.ok) return
  assert.equal(r.pkg.entries.length, 1, '主内容必须还在')
  assert.equal(r.pkg.notices, undefined, '读不懂的 notices 要丢掉')
  assert.equal(r.pkg.market, undefined, '读不懂的 market 要丢掉')
  assert.equal(r.warnings.length, 2, `两段都该有 warning，实际：${JSON.stringify(r.warnings)}`)
  assert.match(r.warnings.join('；'), /资讯|行情/, 'warning 要说清是哪一段')

  // ⚠️ 反面：**主内容**坏一条就整包拒收（这里不能容忍）
  const 主内容坏 = { ...PKG, version: 4, entries: [{ id: 'a' }] }
  const r2 = await verifyKb(envelope(JSON.stringify(主内容坏), priv), 1, pubRawB64)
  assert.equal(r2.ok, false, 'entries 坏一条必须整包拒收')
  if (!r2.ok) assert.equal(r2.reason, 'bad_shape')
})

/**
 * ⚠️ **App 端没有 `atob` / `TextDecoder`**（自带的 V8 里不是浏览器），
 *    原来用 `atob` 解 base64，App 里直接判成 bad_shape → 整包被拒，
 *    表现是 App 里资讯/政策/行情全空，H5 却正常（实测踩过）。
 *    这里钉住解码本身的行为：中文、padding、URL-safe、非法输入。
 */
test('base64 / UTF-8 解码不依赖浏览器 API', async () => {
  const { b64ToBytes, utf8Decode } = await import('@/domain/codec')
  // 中文 + 引号：模拟真实的包内容
  const text = '{"正文":"开花期控水","n":1}'
  const bytes = new TextEncoder().encode(text)
  const b64 = Buffer.from(bytes).toString('base64')
  assert.equal(utf8Decode(b64ToBytes(b64) as Uint8Array), text)
  // padding 与 URL-safe
  assert.equal(utf8Decode(b64ToBytes('YQ') as Uint8Array), 'a')
  // URL-safe 变体：`_w` = 0xFF（单个字节，不是合法 UTF-8，所以只验字节值）
  assert.equal((b64ToBytes('_w') as Uint8Array)[0], 0xff)
  // 非法输入返回 null，不抛
  assert.equal(b64ToBytes('!!!'), null)
})
