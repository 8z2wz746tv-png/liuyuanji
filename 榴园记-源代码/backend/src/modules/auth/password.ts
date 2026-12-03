/**
 * 密码哈希与校验。
 *
 * ⚠️ 必须用**慢哈希**：普通哈希一秒能算几十亿次，泄漏等于明文。
 * ⚠️ 用 Node 内置的 `scrypt` 而不是 Argon2id：Argon2id 是原生模块（要编译），
 *    四个环境都可能出问题；scrypt 同样抗 GPU/ASIC（内存硬），参数给对就够。
 * ⚠️ N=2^15、r=8 → 每次占 32 MiB，**正好等于 Node 默认 maxmem 上限**，
 *    不显式放开会抛 `ERR_CRYPTO_INVALID_SCRYPT_PARAMS`。
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

/**
 * 手写 Promise 包装，不用 `promisify`。
 *
 * ⚠️ `promisify(scrypt)` 会**推错重载**（scrypt 有 4 个重载），
 *    TS 报 `No overload matches this call`。手写这 12 行省掉一堆类型体操，
 *    而且参数形状一目了然。
 * ⚠️ 异步版会用 libuv 线程池，**不阻塞事件循环** —— 同步版
 *    （`scryptSync`）在并发登录时会把整个后端卡住。
 */
function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number }
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, dk) => {
      if (err) reject(err)
      else resolve(dk)
    })
  })
}

/** ⚠️ 这组参数会被写进哈希串，改它不影响老密码（老串里带着自己的参数） */
export const SCRYPT_N = 32_768
export const SCRYPT_R = 8
export const SCRYPT_P = 1
/** ⚠️ 必须显式给：32 MiB 正好是 Node 默认上限，不给会抛参数错误 */
const SCRYPT_MAXMEM = 64 * 1024 * 1024

const KEYLEN = 64
const SALT_BYTES = 16
/** 算法名。⚠️ 单独一列存在库里，靠它分流，不从哈希串前缀猜 */
export const PASSWORD_ALGO = 'scrypt-v1'

/** 密码最短长度。⚠️ 设计图上写的是 6 —— 见下面 `checkPasswordStrength` 的说明 */
export const PASSWORD_MIN = 8
export const PASSWORD_MAX = 64

/**
 * 把明文密码派生成可入库的串。
 *
 * 返回 `scrypt$N$r$p$salt_b64$hash_b64` —— **参数存在串里**，
 * 这样以后提高 N 时，老密码还能照它自己的参数验，不用强制全部人改密码。
 */
/**
 * @param plain 明文密码，来自 `body.password`（注册）或 `body.newPassword`（改密码）
 * @returns `scrypt$N$r$p$salt$hash` 串，直接进 `users.password_hash`
 * @sideEffect 无 —— 只花 CPU（约 56ms），所以调用方尽量把它放在事务外
 */
export async function hashPassword(plain: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES)
  const dk = await scryptAsync(plain.normalize('NFKC'), salt, KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  })
  return [
    'scrypt',
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString('base64'),
    dk.toString('base64'),
  ].join('$')
}

/**
 * ⚠️ 用 `timingSafeEqual` 不用 `===`：字符串比较在第一个不同的字节就返回，
 *    攻击者能靠响应时间逐字节猜出哈希。
 * ⚠️ 解析失败返回 false 不抛异常 —— 库里那列写坏时该是"这个账号登不上"，
 *    而不是整个登录接口 500。
 */
/**
 * @param plain 用户这次提交的明文密码
 * @param stored `users.password_hash` 里的串（自带参数，所以能验老密码）
 * @returns 对给 true；串写坏/参数非法/不匹配都给 false，由调用方翻成业务错误
 */
export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  const parts = stored.split('$')
  if (parts.length !== 6) return false
  // ⚠️ **不能直接解构**：项目开了 `noUncheckedIndexedAccess`，
  //    解构出来的每个元素类型是 `string | undefined`，
  //    下面 `Buffer.from(saltB64)` 会因"可能 undefined"报
  //    `No overload matches this call`（实测踩到，而且报错行指向 Buffer.from，
  //    看不出真正原因）。这里显式取出并逐个判 undefined。
  const tag = parts[0]
  const nRaw = parts[1]
  const rRaw = parts[2]
  const pRaw = parts[3]
  const saltB64 = parts[4]
  const hashB64 = parts[5]
  if (
    tag === undefined || nRaw === undefined || rRaw === undefined ||
    pRaw === undefined || saltB64 === undefined || hashB64 === undefined
  ) {
    return false
  }
  if (tag !== 'scrypt') return false

  const N = Number(nRaw)
  const r = Number(rRaw)
  const p = Number(pRaw)
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false
  // ⚠️ 上限保护：串是从库里读的，如果被人改成 N=2^30，
  //    一次登录就能把服务器内存吃光（拒绝服务）。这里挡一下。
  if (N > 1 << 20 || r > 32 || p > 16) return false

  // ⚠️ `Buffer.from(b64, 'base64')` **不抛异常** —— 非法字符会被静默跳过。
  //    所以判空是唯一的防线：空 buffer 说明这串是坏的，直接拒。
  const salt = Buffer.from(saltB64, 'base64')
  const expected = Buffer.from(hashB64, 'base64')
  if (salt.length === 0 || expected.length === 0) return false

  let actual: Buffer
  try {
    actual = await scryptAsync(plain.normalize('NFKC'), salt, expected.length, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    })
  } catch {
    // ⚠️ 参数不合法（比如库里的 N 不是 2 的幂）会走到这里。
    //    返回 false，不把内部错误暴露给调用方
    return false
  }
  // ⚠️ 长度不等时 timingSafeEqual 会抛，所以先比长度
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

/** 弱密码检查的结果 */
export interface PasswordCheck {
  ok: boolean
  message?: string
  hint?: string
}

/**
 * 常见弱密码（**整串**比对）。
 *
 * ⚠️ **不追求覆盖全**（那要几十万条字典）。这里挡的是
 *    "几乎肯定会被第一个猜到"的那一批 —— 农户手机被别人拿到时，
 *    试的就是这些。
 * ⚠️ 存的是**小写**，比对前会把输入也转小写。
 */
const WEAK_EXACT = new Set([
  '12345678', '123456789', '1234567890', '11111111', '00000000',
  '88888888', '66666666', '12341234', '5201314520',
])

/**
 * 弱密码词根。
 *
 * ⚠️ 只比整串的话 `Password1` 挡不住（加个 1 是所有人都会做的事），
 *    所以把非字母全去掉再比：`Password1` → `password` → 命中。
 *    副作用是 `passwordabc` 也被拒，那正是想要的。
 */
const WEAK_BASES = new Set([
  'password', 'passwd', 'pass', 'qwerty', 'qwertyuiop', 'asdfgh', 'zxcvbn',
  'abcd', 'abcdefg', 'admin', 'administrator', 'root', 'letmein', 'welcome',
  'iloveyou', 'woaini', 'monkey', 'dragon', 'master', 'sunshine', 'princess',
  'football', 'baseball', 'superman', 'trustno', 'shoujihao', 'zhanghao',
])

/**
 * ⚠️ 最短 8 位，不是设计图写的 6 位：6 位纯数字只有 100 万种，
 *    在线爆破被限流挡住，但**离线**（库被拖走）几秒就跑完。
 *    改 `PASSWORD_MIN` 一处即可，话术会跟着变，不会两处不一致。
 */
/**
 * @param plain 明文密码，来自 `body.password` 或 `body.newPassword`
 * @returns `{ok:true}` 放行；否则带上给用户看的 `message` 与 `hint`，
 *   调用方转成 `WEAK_PASSWORD`（400）
 */
export function checkPasswordStrength(plain: string): PasswordCheck {
  if (plain.length < PASSWORD_MIN) {
    return { ok: false, message: `密码至少 ${PASSWORD_MIN} 位`, hint: '字母和数字都要有' }
  }
  // ⚠️ 上限挡的是"超长密码把 scrypt 拖慢" —— 不是安全问题（scrypt 本身不慢在这），
  //    而是防止有人拿 1MB 的"密码"来打接口
  if (plain.length > PASSWORD_MAX) {
    return { ok: false, message: `密码最多 ${PASSWORD_MAX} 位` }
  }
  if (!/[a-zA-Z]/.test(plain) || !/\d/.test(plain)) {
    return { ok: false, message: '密码要同时有字母和数字', hint: '例如 shiliu2026' }
  }
  const lower = plain.toLowerCase()
  if (WEAK_EXACT.has(lower)) {
    return { ok: false, message: '这个密码太常见了', hint: '换一个别人猜不到的' }
  }
  // ⚠️ 去掉非字母再比一次 —— 挡 `Password1` / `abcd1234` 这类"词根 + 数字"
  const lettersOnly = lower.replace(/[^a-z]/g, '')
  if (lettersOnly.length >= 4 && WEAK_BASES.has(lettersOnly)) {
    return { ok: false, message: '这个密码太常见了', hint: '换一个别人猜不到的' }
  }
  // ⚠️ 全同一个字符（`aaaaaaaa`）虽然满足"有字母"，但强度等于 1 位
  if (/^(.)\1+$/.test(plain)) {
    return { ok: false, message: '密码不能是同一个字符重复' }
  }
  return { ok: true }
}
