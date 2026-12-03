/**
 * 局域网私有地址判断。**RFC1918 的判定只写这一处**。
 *
 * ⚠️ 为什么抽出来：
 *    原来只有 `app.ts` 里一份 `isPrivateLanOrigin`（判 CORS 来源）。
 *    现在**开发验证码收件箱**也要判来源 IP —— 两份各写一遍 RFC1918 的话，
 *    以后有人只改一处（比如补个 `100.64/10` 运营商级 NAT），
 *    就会出现"放行了 A 却拦了 B"的错位，而且很难查。
 *
 * ⚠️ **只认 RFC1918 三段 + 回环**，公网一律不放行。
 *    写成"只要是个 IP 就放行"等于变相 `*`。
 */

/** 回环：`127.x` 整段（不只 127.0.0.1）、`::1`、以及 IPv4-mapped 形式 */
export function isLoopback(host: string): boolean {
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true
  // ⚠️ IPv4-mapped IPv6：Node 在双栈监听时 `req.ip` 常给 `::ffff:127.0.0.1`
  const bare = stripMapped(host)
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)
}

/** 去掉 IPv4-mapped IPv6 前缀（`::ffff:192.168.1.5` → `192.168.1.5`） */
export function stripMapped(ip: string): string {
  const m = /^::ffff:(.+)$/i.exec(ip)
  return m === null ? ip : m[1]!
}

/**
 * 是不是**局域网私有地址**。
 * ⚠️ 回环**不算**私有网段（调用方要不要收回环自己定）——
 *    混在一起的话，"只允许本机"的守卫会被改成"允许整个局域网"而没人注意。
 */
export function isPrivateLanHost(host: string): boolean {
  const bare = stripMapped(host)
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare)
  if (m === null) return false
  const a = Number(m[1])
  const b = Number(m[2])
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

/** `Origin` 头算不算局域网来源（回环 + 私有网段 + localhost） */
export function isPrivateLanOrigin(origin: string): boolean {
  let host: string
  try {
    host = new URL(origin).hostname
  } catch {
    return false
  }
  return isLoopback(host) || isPrivateLanHost(host)
}

/** 请求来源 IP 算不算局域网（回环 + 私有网段） */
export function isPrivateLanAddress(ip: string): boolean {
  return isLoopback(ip) || isPrivateLanHost(ip)
}
