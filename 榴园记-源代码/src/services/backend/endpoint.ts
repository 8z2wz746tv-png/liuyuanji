/**
 * 后端地址的**运行时解析**。
 *
 * ⚠️ App 里的地址是构建时写死的；现场换个 Wi-Fi、路由器改发网段就连不上，
 *    症状只是"网络异常"，界面看不出是地址过期。启动时按候选顺序探一次
 *    `/health/ready`（1.5s 超时），把通的那个记下来给所有请求用：
 *    上次存的 → 构建时写的 → `10.0.2.2`（模拟器访问宿主机）→ `127.0.0.1`。
 * ⚠️ 同源部署不探测：那时地址就是空串，请求走相对路径。
 */
import { HAS_BACKEND } from './config'
import { BACKEND_BASE } from './config'

const STORAGE_KEY = 'shiliu.api-base'
/** 探测超时。比业务请求短 —— 探不通就换下一个，别让人干等 */
const PROBE_TIMEOUT_MS = 1500
/** 后端端口，跟 `config.ts` 一致（那边是构建期常量，这里只是拼候选） */
const PORT = '18090'

function readStored(): string | null {
  try {
    const v = uni.getStorageSync(STORAGE_KEY)
    return typeof v === 'string' && v !== '' ? v.replace(/\/+$/, '') : null
  } catch {
    return null
  }
}

function normalize(base: string): string {
  return base.trim().replace(/\/+$/, '')
}

/** 本次运行实际使用的后端地址（空串 = 同源或没接后端） */
let current: string = readStored() ?? BACKEND_BASE

/** 当前地址。**请求层只许从这里取**，不要再直接用 `BACKEND_BASE` */
/**
 * @returns 本次运行实际使用的后端地址（空串 = 同源部署或没接后端）。
 *   请求层只从这里取，不要直接用 BACKEND_BASE
 */
export function apiBase(): string {
  return current
}

/** 候选地址（按优先级，去重） */
/**
 * @returns 候选地址（已去重、已去尾斜杠），按优先级：
 *   上次存下的 → 构建时写的 → 模拟器访问宿主机 10.0.2.2 → 127.0.0.1
 */
export function candidates(): string[] {
  const all = [
    readStored(),
    BACKEND_BASE,
    `http://10.0.2.2:${PORT}`,
    `http://127.0.0.1:${PORT}`,
  ]
  const out: string[] = []
  for (const c of all) {
    if (c === null) continue
    const n = normalize(c)
    if (n === '' || out.includes(n)) continue
    out.push(n)
  }
  return out
}

/** 手动指定地址（现场救急用）。返回探测是否通过 */
/**
 * 现场救急：手动指定后端地址，立刻探一次。
 *
 * @param input 用户填的地址，必须 http(s) 开头；末尾斜杠会被去掉，空串直接判失败
 * @returns 探测是否通过（通不通都会记下这个地址）
 * @sideEffect 改写模块内 current，并写 uni storage 的 shiliu.api-base
 */
export async function setApiBase(input: string): Promise<boolean> {
  const base = normalize(input)
  if (base === '') return false
  if (!/^https?:\/\//.test(base)) return false
  const ok = await probe(base)
  current = base
  try {
    uni.setStorageSync(STORAGE_KEY, base)
  } catch {
    // 存不下不影响本次运行
  }
  return ok
}

/**
 * 单点探测：`/health/ready` 能通就算可用。
 *
 * ⚠️ **必须自带硬超时**：App 里对"不可达地址"的请求实测可能**既不 success 也不 fail**
 *    （跟 `downloadFile` 一个毛病）。只靠 `uni.request` 的 `timeout` 选项会永久挂住，
 *    进而把 `ensureEndpoint()` 拖死 —— 登录按钮点下去就永远在"登录中"，界面看着像卡死。
 */
/**
 * 单点探测：/health/ready 通就算可用。
 *
 * @param base 要探的地址（不带尾斜杠）
 * @returns 是否返回 200；自带硬超时，不可达也一定会返回 false，不会永久挂住
 */
export async function probe(base: string): Promise<boolean> {
  const req = new Promise<number | null>((resolve) => {
    uni.request({
      url: `${base}/health/ready`,
      method: 'GET',
      timeout: PROBE_TIMEOUT_MS,
      success: (r) => resolve(r.statusCode),
      fail: () => resolve(null),
    })
  })
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), PROBE_TIMEOUT_MS + 500))
  return (await Promise.race([req, timeout])) === 200
}

/**
 * 已经**探成功过**才置真。
 *
 * ⚠️ 原来这里在开始探测时就置真了 —— 冷启动那几秒网络往往还没就绪，
 *    一次失败就永久锁在构建时的地址上，后面所有请求都打向死地址，
 *    界面表现就是"连不上服务器"，而且怎么重试都没用（实测被用户撞到）。
 *    现在只有**成功**才记；失败留一个 4 秒冷却，避免每个请求都探一轮。
 */
let resolved = false
let lastFailureAt = 0
const RETRY_COOLDOWN_MS = 4000

/**
 * 解析一次地址（幂等）。
 *
 * ⚠️ 不抛错：全都探不通时**保留构建时地址**继续跑 —— 至少错误信息里能把地址打出来，
 *    比"地址是空的"好排查。
 */
/**
 * 按候选顺序探一遍，探通的那个留给后续所有请求用（幂等，成功过就不再探）。
 *
 * @returns { base, tried, ok }：真正采用的地址、这次试过哪些、有没有探通
 * @sideEffect 探通后改写 current、写 uni storage、清掉失败冷却
 */
export async function resolveEndpoint(): Promise<{ base: string; tried: string[]; ok: boolean }> {
  if (resolved) return { base: current, tried: [], ok: true }

  // 同源部署 / 没接后端：没有候选，直接用当前值
  if (!HAS_BACKEND) return { base: current, tried: [], ok: false }
  if (current === '') return { base: current, tried: [], ok: false }

  // 刚失败过就先别探了（避免每个请求都跑一轮 4 个候选）
  if (Date.now() - lastFailureAt < RETRY_COOLDOWN_MS) return { base: current, tried: [], ok: false }

  const tried: string[] = []
  for (const base of candidates()) {
    tried.push(base)
    if (await probe(base)) {
      current = base
      resolved = true
      lastFailureAt = 0
      try {
        uni.setStorageSync(STORAGE_KEY, base)
      } catch {
        // 忽略
      }
      return { base, tried, ok: true }
    }
  }
  lastFailureAt = Date.now()
  return { base: current, tried, ok: false }
}

/** 给请求层用的等待器：第一次请求会等探测结束，之后零开销 */
let waiting: Promise<void> | null = null

/**
 * 给请求层用的等待器。
 *
 * ⚠️ **总时长封顶**：候选 4 个 × 每个 2s 已经够久，再加一层 6s 兜底 ——
 *    探不通就带着当前地址放行，让请求自己去报错（用户看到的是"连不上服务器"，
 *    而不是界面永远不动）。
 */
/**
 * @returns 一个一定会 settle 的 Promise（永不 reject）：首次请求会等探测结束，
 *   之后零开销；6 秒封顶，到点带着当前地址放行
 */
export function ensureEndpoint(): Promise<void> {
  if (waiting === null) {
    const cap = new Promise<void>((resolve) => setTimeout(resolve, 6000))
    waiting = Promise.race([resolveEndpoint().then(() => undefined), cap])
  }
  return waiting
}


/** 诊断用：逐个候选测一遍，返回每个的连通性与耗时 */
/**
 * 诊断用：逐个候选探一遍并计时，不改任何状态。
 *
 * @returns { base, items }：当前地址，以及每个候选的通不通与耗时
 */
export async function diagnose(): Promise<{
  base: string
  items: { base: string; ok: boolean; ms: number }[]
}> {
  const items: { base: string; ok: boolean; ms: number }[] = []
  for (const base of candidates()) {
    const t0 = Date.now()
    const ok = await probe(base)
    items.push({ base, ok, ms: Date.now() - t0 })
  }
  return { base: current, items }
}
