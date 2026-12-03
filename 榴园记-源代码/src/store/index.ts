import { computed, reactive } from 'vue'
import type { Conditions, Observation, Weather } from '@/domain/rules'
import type { StageId } from '@/domain/stages'
import type { IdentifyErrorCode } from '@/vision/types'
import type { DetectedFruit, Fruit, FruitScan } from '@/domain/fruits'
import { posFromBox, summarize } from '@/domain/fruits'
import type { Block, Plot, TreeRecord } from '@/domain/plot'
import type { Scope, Scoped } from '@/domain/scope'
import { CUSTOM_LABEL_MAX } from '@/domain/operation'
import type { OperationKind, OperationRecord } from '@/domain/operation'
import { ancestorChain, scopedView } from '@/domain/scope'
import { fetchWeather } from '@/services/weather'
import { HAS_BACKEND } from '@/services/backend/config'
import { checkKbUpdate, kbOutcomeText } from '@/services/kb'
import { LOCAL_ADVICE } from '@/domain/knowledge/local'
import { KB_BUNDLED_VERSION } from '@/domain/kbVerify'
import { DEMO_SEED, DEMO_SEED_IMAGES } from '@/fixtures/demoSeed'
import { DEMO_MARKET, DEMO_NOTICES } from '@/fixtures/demoContent'
import type { Advice, MarketSnapshot, Notice, RegionObservation } from '@shiliu/contracts'
import type { WeatherUnavailableReason } from '@/services/weather'
import type { ShotRecord } from '@/domain/shot'

/**
 * 页面共享状态。
 *
 * ⚠️ **2026-10-11 管理改造**：从"按株"改成"层级 + 粒度自选"
 * （docs/管理改造方案.md §十一）。层级是 **园子 → 片区 → 株**：
 *   片区**必有**，株**可选**。没建树的农户只用两层，拍照流程一步都不多。
 *
 * 用 Vue 的 reactive 而不是 Pinia：现在零依赖能跑起来最要紧，
 * 等脚手架稳了再换（docs/前端设计.md §7 里写的是 Pinia，这里先按"页面只读 store"
 * 这条实质要求做，没改要求本身）。
 */

// 消费方：几乎所有页面（v2-home / v2-orchard / result / capture / v2-browse / v2-mine），
// 以及同目录的 backend.ts（灌数据）与 *-actions.ts（写操作）
const DAY = 86_400_000

/**
 * ⚠️ `ShotRecord` **搬到 `@/domain/shot` 了**——
 *    后端 `observations` 要映射成它，而映射器在 `services`（层 20），
 *    不能向上引 `store`（层 30）。放 domain 两边都引得到。
 *    这里**再导出**一次，老的 `import { ShotRecord } from '@/store'` 不用改。
 */
export type { ShotRecord } from '@/domain/shot'

export interface DemoState {
  /** 'auto' = 用真请求（默认）；'none' = 强制"没拿到"，用来点"天气未知"那条分支 */
  weather: 'auto' | 'none' | 'rain' | 'clear'
  /** null = 没记录灌水。默认值必须是 null，不许当成"刚灌过" */
  irrigationDaysAgo: number | null
  /** 演示用：强制某一种识别失败，好在设置页把每条分支都看一遍 */
  forceFailure: IdentifyErrorCode | null
  /** 演示数据被清空了没有。空态能不能露出来全靠它 */
  cleared: boolean
}

export const store = reactive({
  region: 'xx',
  cultivar: '净皮甜',
  plot: { id: 'qin3', name: '秦园 3 号地' } as Plot,

  /**
   * 片区。**至少有一个** —— 片区是必有的那一层，园子下面就是它。
   */
  blocks: [
    { id: 'b1', plotId: 'qin3', name: '东片区', cultivar: '净皮甜' },
    { id: 'b2', plotId: 'qin3', name: '西片区', cultivar: null, note: '老树，去年裂果重' },
  ] as Block[],

  /**
   * 树。**现在是空的** —— 这是有意的：
   *   ① 决定 5 说老档案删掉，改造完再上新演示数据
   *   ② 更要紧的是：**没建树也必须能跑完全流程**，空数组正好天天在验这条
   */
  trees: [] as TreeRecord[],

  /** 拍照记录。同上，老档案已清（决定 5） */
  shots: [] as ShotRecord[],
  /** 果子批次。归属从 shot 推，见 domain/fruits.ts */
  scans: [] as FruitScan[],
  /**
   * 农事记录（浇水/打药/施肥/修剪）。
   * **天生按片区做**，所以默认挂片区；单株视图靠层级继承才看得到，且要标「来自片区」。
   */
  operations: [] as OperationRecord[],

  /** 当前片区。**必选**（片区是必有的一层） */
  currentBlockId: 'b1',
  /**
   * 当前树。**可选** —— null 就挂片区，**不阻塞任何流程**。
   * 这是改造前最大的区别：以前非有株树不可，现在没有树照样拍。
   */
  currentTreeId: null as string | null,

  demo: {
    /**
     * 'auto' = 用真请求拿到的天气（默认）。其余三档是演示覆盖，用来点分支。
     *
     * ⚠️ 2026-10-25 **纯演示版（`HAS_BACKEND === false`）默认给 `clear`**：
     *    没有后端就没有"真请求"这回事，`realWeather.weather` 永远是 null，
     *    天气页会一直停在"没拿到"、"今天要注意"算不出来 —— 整个演示像坏了。
     *    改成走本地演示天气后，24 小时 / 7 天 / 灾害预警 / 裂果推演全都能演。
     *    ⚠️ 只在无后端时改，连后端时仍然是 'auto'（真数据优先）。
     */
    weather: HAS_BACKEND ? 'auto' : 'clear',
    irrigationDaysAgo: 6,
    forceFailure: null,
    /** 是不是已经被清空了。用来在演示面板上显示当前状态 */
    cleared: false,
  } as DemoState,

  /**
   * 知识库。`entries` 是**当前真正生效**的那份：
   * 自带的是 LOCAL_ADVICE，热更新验签通过后会被整份替换（不是叠加）。
   */
  kb: {
    /**
     * 端上自带那份的版本。后端包必须严格大于它才收。
     *
     * ⚠️ 这里原来写的是 `0`，而自带那份实际是 `v2`（`KB_BUNDLED_VERSION`）。
     *    写成 0 的后果：**"拒收旧包"这层保护形同虚设** ——
     *    服务器上放一个 v1 的包，端上也会高高兴兴收下。
     */
    version: KB_BUNDLED_VERSION,
    entries: LOCAL_ADVICE as Advice[],
    /**
     * 政策 / 资讯。
     * ⚠️ **接后端时不自带**：后台没发过就是空，不拿示例冒充发布。
     * ⚠️ **纯演示版例外**（`HAS_BACKEND=false`）：装内置示例内容，否则首页三块全空。
     *    首页会把"演示版内置示例内容"标出来，不冒充后台发布。
     */
    notices: (HAS_BACKEND ? [] : DEMO_NOTICES) as Notice[],
    /** 站里录的行情（签名包里来的）。null = 还没发过这一节 */
    market: (HAS_BACKEND ? null : DEMO_MARKET) as MarketSnapshot | null,
    /** 区域性病虫害/物候观测（站里录的） */
    observations: [] as RegionObservation[],
    /** 哪几段读不懂被跳过。⚠️ 空数组是常态，非空要在界面上说出来 */
    warnings: [] as string[],
    checking: false,
    /** 上一次检查的结论文案。null = 还没查过 */
    status: null as string | null,
    /**
     * 上一次**成功**检查的时刻。
     * ⚠️ 用来做 60 秒节流：首页每次显示都查一次会把包拉爆，
     *    而只在启动时查一次的话，后台发了新版农户不重启就永远看不到。
     */
    at: 0,
  },

  /** 真请求拿到的天气。**拿不到就 null + 原因**，绝不编一个晴天 */
  realWeather: {
    weather: null,
    reason: null,
    at: 0,
    loading: false,
  } as {
    weather: Weather | null
    reason: WeatherUnavailableReason | null
    at: number
    loading: boolean
  },
})

/* ───────────────── 层级：往上走 ───────────────── */

function findBlock(id: string): Block | null {
  return store.blocks.find((b) => b.id === id) ?? null
}

/**
 * @param id 树的 id，来自 store.currentTreeId 或某条记录的 scope.id
 * @returns 那株树；找不到返回 null，调用方要把 null 当成"这株不在了"处理
 */
export function findTree(id: string): TreeRecord | null {
  return store.trees.find((t) => t.id === id) ?? null
}

/**
 * 上一层。**层级关系只在这里定义一次** —— 别处要往上找都走它。
 * 树 → 片区 → 园子 → null。
 */
function scopeParent(s: Scope): Scope | null {
  if (s.level === 'fruit') {
    // 果实 id 是 `<shotId>:<序号>` —— 顺着那次拍摄找到它挂在哪一株/哪个片区。
    // ⚠️ 拍摄本身可能挂在片区上（没建树时），所以不能假定一定是 tree。
    const shotId = s.id.split(':')[0]
    const shot = store.shots.find((x) => x.id === shotId)
    return shot ? shot.scope : null
  }
  if (s.level === 'tree') {
    const t = findTree(s.id)
    return t ? { level: 'block', id: t.blockId } : null
  }
  if (s.level === 'block') {
    const b = findBlock(s.id)
    return b ? { level: 'plot', id: b.plotId } : null
  }
  return null
}

/** 看某一层时，能看到的全部层级（含所有祖先），从粗到细 */
function visibleScopes(scope: Scope): Scope[] {
  return ancestorChain(scope, scopeParent)
}

/* ───────────────── 派生值 ───────────────── */

/**
 * 真片区出现后，**把合成的占位片区去掉**。
 *
 * ⚠️ 不去的后果（实测）：占位片区冒用 plot 的 id 且排在 `blocks[0]`，
 *    于是建株时 `blockId` 取到 plot id → 后端拒绝
 *    `tree 的上级必须是 block`，**新用户永远建不了树**。
 *
 * ⚠️ 只在**有真片区**时才清 —— 一个片区都没有时留着它，
 *    因为"记一笔"挂园子级是合法的，没有它连农事都记不了。
 *
 * @sideEffect 直接改 store.blocks，必要时把 currentBlockId 改到第一个真片区
 */
export function dropPlaceholderBlock(): void {
  const real = store.blocks.filter((b) => b.isPlaceholder !== true)
  if (real.length === 0) return
  const wasPlaceholder = store.blocks.some(
    (b) => b.id === store.currentBlockId && b.isPlaceholder === true
  )
  store.blocks = real
  // ⚠️ 当前选中还停在占位上的话，改选第一个真片区
  if (wasPlaceholder) store.currentBlockId = real[0]?.id ?? ''
}

export const currentBlock = computed<Block | null>(() => findBlock(store.currentBlockId))

export const currentTree = computed<TreeRecord | null>(() =>
  store.currentTreeId ? findTree(store.currentTreeId) : null
)

/**
 * 新记录默认挂在哪一层：**有树挂树，没树挂片区**。
 * 拍照页用它决定要不要问"挂到哪一株"。
 */
export const currentScope = computed<Scope>(() =>
  store.currentTreeId
    ? { level: 'tree', id: store.currentTreeId }
    : { level: 'block', id: store.currentBlockId }
)

/** 当前片区**建过树没有**。没建过就不问"挂到哪一株"，省一击 */
export const currentBlockHasTrees = computed(() =>
  store.trees.some((t) => t.blockId === store.currentBlockId)
)

/** 某一层的全部记录：**本级 + 所有祖先级**，带「来自哪层」标记 */
/**
 * @param scope 当前看的层级（通常传 currentScope）
 * @returns 本级 + 祖先级的照片，按时间倒序，每条带 from / inherited 标记
 */
export function recordsAt(scope: Scope): Scoped<ShotRecord>[] {
  return scopedView(
    store.shots.map((s) => ({ scope: s.scope, data: s })),
    visibleScopes(scope),
    scope
  ).sort((a, b) => b.item.at - a.item.at)
}

/**
 * 最近一次**给出了结论**的观察。拒答不算，它不能拿来当"上次观察"。
 *
 * ⚠️ 现在是**按当前作用域**算的：看片区时是"这片地最近一次"，
 * 看某一株时是"这株最近一次"（含从片区继承下来的）。改造前是全局一条。
 */
export const lastObservation = computed<Observation | null>(() => {
  const withStage = recordsAt(currentScope.value)
    .map((r) => r.item)
    .filter((s) => s.stage !== null)
  if (withStage.length === 0) return null
  const latest = withStage.reduce((a, b) => (a.at >= b.at ? a : b))
  return {
    stage: latest.stage as StageId,
    observedAt: latest.at,
    confidence: latest.confidence,
    source: latest.source,
  }
})

/**
 * **整个园子**最近一次给出结论的观察（首页「今日提醒」用）。
 *
 * ⚠️ 不就地改 `lastObservation`：果园页按片区/单株显示期别，
 *    那里回退到别的片区就是误导（"这株是膨大期"其实没人拍过这一株）。
 *    回退只给首页提醒用，带 `fromOtherScope` 供界面说明来源。
 */
export const farmLastObservation = computed<Observation | null>(() => {
  const own = lastObservation.value
  if (own !== null) return own
  const all = store.shots.filter((s) => s.stage !== null)
  if (all.length === 0) return null
  const latest = all.reduce((a, b) => (a.at >= b.at ? a : b))
  return {
    stage: latest.stage as StageId,
    observedAt: latest.at,
    confidence: latest.confidence,
    source: latest.source,
    fromOtherScope: true,
  }
})

/**
 * 上次浇水是什么时候。
 *
 * **真记录优先**：当前作用域（含继承来的）里有浇水记录就用它的时间；
 * 一条都没有才退回演示面板那个数字；演示数字也是 null 就返回 null
 * ——**"没记录"和"没浇过"是两件事**（docs/前端设计.md §3.3 第 3 条）。
 */
const lastIrrigationAt = computed<number | null>(() => {
  const own = lastIrrigationOf(currentScope.value)
  if (own) return own.item.at
  /**
   * ⚠️ 当前片区没记过 → 回退到**整园最近一次真实灌水**。
   *
   *    原来这里回退到 `store.demo.irrigationDaysAgo`（默认 6 天），等于
   *    **一个从没记过灌水的农户也会被算成"6 天前刚浇过"** —— 那是在编数据，
   *    而且会让裂果风险判错方向（久旱本该报，被压成"看不出风险"）。
   *    现在只用真实记录；一条都没有就是 null，界面照实说"缺灌水记录"。
   */
  const all = store.operations.filter((o) => o.kind === 'irrigation')
  if (all.length === 0) return null
  return all.reduce<number>((a, b) => (a >= b.at ? a : b.at), 0)
})

/**
 * 演示天气（`demo.weather !== 'auto'` 时用）。
 *
 * ⚠️ 这些是**演示值**，不是真实天气 —— 真实值由后端从上游 `weather_code` 带回来。
 * ⚠️ 2026-10-25 **补上了真实时间序列**：原来 `hourly[].time` 和 `daily[].date` 都是空串，
 *    后果是纯演示版里 24 小时预报全显示 "—"、7 天预报后 5 天没有标题、
 *    「天气回看」也点不出东西。现在按"今天 0 点"锚定往后排，
 *    时间/日期/日出日落都是真的相对日期，页面逻辑（判日夜、判今天/明天/周几）全部走得到。
 *
 * @returns 演示天气；`demo.weather === 'none'` 时返回 null（用来点"没拿到"那条分支）
 */
function demoWeather(): Weather | null {
  if (store.demo.weather === 'none') return null
  const raining = store.demo.weather === 'rain'

  /** 演示数据的锚点：今天 0 点（本地时区） */
  const base = new Date()
  base.setHours(0, 0, 0, 0)
  const ymd = (d: Date): string =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const ymdh = (d: Date): string => `${ymd(d)}T${String(d.getHours()).padStart(2, '0')}:00`
  const nowHour = new Date().getHours()

  return {
    rain24hMm: raining ? 12 : 0,
    tempMaxC: 32,
    rainNext48h: raining,
    // 演示天气的代码：下雨给 63（中雨），不下给 0（晴）
    weatherCode: raining ? 63 : 0,
    /**
     * 逐小时：从**当前整点**往后排 24 条，第一条就是"现在"。
     * ⚠️ `time` 必须是带日期的 ISO（`YYYY-MM-DDTHH:00`）—— 天气页判日夜要拿它
     *    跟同一天的日出日落比，只给钟点（"02:00"）会跨天判错。
     */
    hourly: Array.from({ length: 24 }, (_, i) => {
      const t = new Date(base)
      t.setHours(nowHour + i)
      return {
        time: ymdh(t),
        tempC: 22 + Math.round(Math.sin((nowHour + i) / 3) * 4),
        code: raining ? 61 : 0,
      }
    }),
    /**
     * 逐天：今天起 7 天。`date` 必须是真的 YYYY-MM-DD，
     * 否则天气页的"今天/明天/周几"标签算不出来（`new Date('')` 是 NaN）。
     */
    daily: Array.from({ length: 7 }, (_, i) => {
      const d = new Date(base)
      d.setDate(d.getDate() + i)
      return {
        date: ymd(d),
        maxC: 26 - i,
        minC: 16 - i,
        code: i === 2 ? 3 : raining ? 61 : 0,
        uvMax: 6 - i * 0.5,
        // 日出日落也按当天排：天气页据此决定用白天版还是夜晚版插画
        sunrise: `${ymd(d)}T06:40`,
        sunset: `${ymd(d)}T18:20`,
      }
    }),
    // 演示值：现在 26℃，风 2.4 m/s（≈8.6 km/h）
    tempNowC: 26,
    windKmh: 8.6,
  }
}

/**
 * 当前生效的天气。
 *
 * `demo.weather === 'auto'`（默认）→ 用**真请求**拿到的天气；
 * 其余三档是演示覆盖，用来把"没拿到 / 有雨 / 没雨"三条分支点出来。
 */
export const conditions = computed<Conditions>(() => ({
  weather: store.demo.weather === 'auto' ? store.realWeather.weather : demoWeather(),
  lastIrrigationAt: lastIrrigationAt.value,
}))

/** 拿不到天气时，界面要显示的**原因**（不是"没雨"） */
export const weatherReason = computed<WeatherUnavailableReason | null>(() => {
  if (store.demo.weather !== 'auto') return null
  return store.realWeather.reason
})

/**
 * **正在拉天气**。
 *
 * ⚠️ `store.realWeather.loading` 一直有这个状态，但**全项目 0 处消费** ——
 *    也就是请求天气时界面**没有任何指示**（`docs/视觉规范草案.md` §8 把它登记为
 *    唯一缺口，原话："这一节比动效更能去 AI 味"）。
 *    ⚠️ 后果很具体：冷启动那几秒，天气卡停在"不知道"，
 *       用户不知道是**还在拿**还是**拿不到** —— 这两件事的下一步动作不一样。
 */
export const weatherLoading = computed(() => store.realWeather.loading)

/* ───────────────── 知识库 ───────────────── */

/**
 * 检查知识库更新。**验签不过就什么都不换**。
 * 注意：这里换的是 `store.kb.entries` 整份内容，页面上取建议的地方都从它拿。
 */
/**
 * @param force true = 跳过 60 秒节流，立刻查一次（"设置"页手动检查用）
 * @returns 无；结果写进 store.kb
 * @sideEffect 验签通过就整份替换 store.kb 的 entries/notices/market 等
 */
export async function refreshKb(force = false): Promise<void> {
  if (store.kb.checking) return
  // ⚠️ 60 秒内不重复查：首页 onShow 会频繁触发
  if (!force && store.kb.at !== 0 && Date.now() - store.kb.at < 60_000) return
  store.kb.checking = true
  store.kb.status = '正在检查…'
  try {
    const o = await checkKbUpdate(store.kb.version)
    store.kb.at = Date.now()
    if (o.kind === 'updated') {
      store.kb.version = o.version
      store.kb.entries = o.entries
      store.kb.notices = o.notices
      store.kb.market = o.market
      store.kb.observations = o.observations
      store.kb.warnings = o.warnings
    }
    store.kb.status = kbOutcomeText(o, store.kb.version)
  } finally {
    store.kb.checking = false
  }
}

/* ───────────────── 天气 ───────────────── */

// 链路：v2-home / v2-weather 的 onShow 触发 → 本函数带坐标调 services/weather.fetchWeather
// → GET /api/v1/weather?lat&lon → 结果写进 store.realWeather（含 reason 与 at）
// → conditions/weatherReason 这两个派生值被首页与天气页读

/**
 * 去后端拿天气。**失败不抛**，把原因写进 store，界面照实显示。
 * 拿不到天气不该让任何别的主流程挂掉（docs/需求.md P0-5）。
 */
/**
 * @param force true = 跳过 5 分钟节流，立刻请求一次（下拉刷新用）
 * @returns 无；结果写进 store.realWeather，失败也不抛
 * @sideEffect 改 store.realWeather 的 weather / reason / at / loading
 */
export async function refreshWeather(force = false): Promise<void> {
  if (store.realWeather.loading) return
  // 5 分钟内不重复请求
  if (!force && store.realWeather.at && Date.now() - store.realWeather.at < 5 * 60_000) return
  store.realWeather.loading = true
  try {
    const r = await fetchWeather()
    /**
     * ⚠️ **失败不能吃满 5 分钟节流**：`at` 是"上次成功拿到的时刻"，
     *    成功才记 now。失败时记成"5 分钟前 + 30 秒" —— 也就是 30 秒后允许重试。
     *    否则后端挂一次（或上游超时一次），天气卡会**卡在"拿不到"整整 5 分钟**，
     *    中间无论怎么切页面都不会再试（实测：后端重启期间进去看的用户，恢复后仍显示拿不到）。
     */
    const ok = r.weather !== null
    store.realWeather = { weather: r.weather, reason: r.reason, at: ok ? Date.now() : Date.now() - 5 * 60_000 + 30_000, loading: false }
  } catch {
    // fetchWeather 内部已经吞了异常，这里是兜底：结论路径的 except 必须留痕
    store.realWeather = { weather: null, reason: 'bad_response', at: Date.now() - 5 * 60_000 + 30_000, loading: false }
  }
}

/* ───────────────── 动作 ───────────────── */

let seq = 100
function nextId(prefix: string): string {
  seq += 1
  return `${prefix}${seq}`
}

/**
 * @param input 照片记录的各字段；后端已生成 id 时用 idOverride，否则本地生成
 * @returns 新加进 store 的那条照片记录
 * @sideEffect push 进 store.shots
 */
export function addShot(input: Omit<ShotRecord, 'id'> & {
  /**
   * ⚠️ **后端已经生成 id 时用它**。
   *
   *    接后端之后 **id 的唯一来源是后端** —— 拿本地 `nextId('s')` 生成的
   *    假 id 去调接口（查详情、更正、删除）会 404。
   *    两套 id 混在一份数组里，出问题时只表现为"这条记录打不开"，很难查。
   */
  idOverride?: string
}): ShotRecord {
  const { idOverride, ...rest } = input
  const shot: ShotRecord = { id: idOverride ?? nextId('s'), ...rest }
  store.shots.push(shot)
  return shot
}

/**
 * @param input 编号/品种/所属片区/词条/健康；不传 label 就按片区内已有株数自动编号
 * @returns 新建的 TreeRecord（id 来自 idOverride，否则本地生成）
 * @sideEffect push 进 store.trees
 */
export function addTree(input: {
  label?: string
  cultivar: string | null
  blockId?: string
  traits?: string[]
  reportedHealth?: 'normal' | 'needs_attention' | 'unknown' | null
  /** ⚠️ **后端已经生成 id 时用它** —— 两套 id 混在一份数组里，
   *    之后拿本地 id 调接口（改、删）会 404。接了后端之后 **id 的唯一来源是后端** */
  idOverride?: string
}): TreeRecord {
  const blockId = input.blockId ?? store.currentBlockId
  const inBlock = store.trees.filter((t) => t.blockId === blockId).length
  const tree: TreeRecord = {
    id: input.idOverride ?? nextId('t'),
    blockId,
    label: input.label ?? `第 ${String(inBlock + 1).padStart(2, '0')} 株`,
    cultivar: input.cultivar,
    // ⚠️ 新建时**没有词条也没有健康判断** —— 空数组 + null，
    //    不填默认值（默认成"健康"等于替农户下了结论）
    traits: input.traits ?? [],
    reportedHealth: input.reportedHealth ?? null,
  }
  store.trees.push(tree)
  return tree
}

/**
 * 改园子名。
 *
 * ⚠️ 空名字**直接抛**，不静默忽略 —— 静默忽略的话用户点了保存、界面没变，
 * 他不知道是没存上还是名字没改。
 */
/**
 * @param name 新园子名；空白会抛错（不静默忽略）
 * @sideEffect 改 store.plot.name
 */
export function renamePlot(name: string): void {
  const n = name.trim()
  if (!n) throw new Error('园子名不能是空的')
  store.plot.name = n
}

/**
 * 新建片区。
 *
 * ⚠️ 原来片区**只来自演示种子**，store 里一个增删改都没有 ——
 * 所以"新建果园"那个表单根本存不进去（见 docs/新前端对接计划.md 第 4 步）。
 */
/**
 * @param input 片区名（必填）、品种、备注、中心点；坐标不传就是 null
 * @returns 新建的 Block
 * @sideEffect push 进 store.blocks；同名片区直接抛错
 */
export function addBlock(input: {
  name: string
  cultivar?: string | null
  note?: string
  /** 片区中心点。不传 = null，**不填 0** */
  lat?: number | null
  lon?: number | null
}): Block {
  const name = input.name.trim()
  if (!name) throw new Error('片区名不能是空的')
  // 同名不让建：两片地叫同一个名字，后面所有按名找的地方都会出错
  if (store.blocks.some((b) => b.plotId === store.plot.id && b.name === name)) {
    throw new Error(`已经有一个片区叫「${name}」`)
  }
  const block: Block = {
    id: nextId('blk'),
    lat: input.lat ?? null,
    lon: input.lon ?? null,
    plotId: store.plot.id,
    name,
    // ⚠️ 没填品种给 null，**不拿园区默认值顶上**（domain/plot.ts 的注释里写了这条）
    cultivar: input.cultivar?.trim() ? input.cultivar.trim() : null,
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
  }
  store.blocks.push(block)
  return block
}

/**
 * @param id 片区 id，来自 store.blocks 里选中的那条
 * @param name 新名字；空白或找不到片区都会抛错
 * @sideEffect 改那条 Block 的 name
 */
export function renameBlock(id: string, name: string): void {
  const n = name.trim()
  if (!n) throw new Error('片区名不能是空的')
  const b = store.blocks.find((x) => x.id === id)
  if (!b) throw new Error('找不到这个片区')
  b.name = n
}

/**
 * 删片区。**下面还有树就不许删** ——
 * 那些树的记录会变成悬空的（找不到所属片区），宁可让用户先处理树。
 */
/**
 * @param id 要删的片区 id
 * @sideEffect 从 store.blocks 移除；下面还有树就抛错，当前选中被删时改选第一个
 */
export function removeBlock(id: string): void {
  const n = store.trees.filter((t) => t.blockId === id).length
  if (n > 0) throw new Error(`这个片区下面还有 ${n} 株树，先处理掉再删`)
  const i = store.blocks.findIndex((x) => x.id === id)
  if (i < 0) throw new Error('找不到这个片区')
  store.blocks.splice(i, 1)
  if (store.currentBlockId === id) store.currentBlockId = store.blocks[0]?.id ?? ''
}

/**
 * 改一株树的信息。
 *
 * ⚠️ 编号（label）**同片区内查重** —— 跟 `addTree` 一个口径。
 *    两株树叫同一个编号，后面按编号找树的地方全会撞。
 */
/**
 * @param input 树 id + 要改的字段；label 同片区内查重，plantedAt 传空串等于清空
 * @sideEffect 就地改 store.trees 里那株树
 */
export function updateTree(input: {
  id: string
  label?: string
  cultivar?: string | null
  /** 种植时间。传空串 = 清掉（存 null），不是存 "" */
  plantedAt?: string | null
  note?: string
}): void {
  const t = store.trees.find((x) => x.id === input.id)
  if (!t) throw new Error('找不到这株树')
  if (input.label !== undefined) {
    const n = input.label.trim()
    if (!n) throw new Error('编号不能是空的')
    if (store.trees.some((x) => x.blockId === t.blockId && x.id !== t.id && x.label === n)) {
      throw new Error(`这片地已经有一株叫「${n}」`)
    }
    t.label = n
  }
  if (input.cultivar !== undefined) t.cultivar = input.cultivar
  if (input.plantedAt !== undefined) {
    const v = (input.plantedAt ?? '').trim()
    t.plantedAt = v === '' ? null : v
  }
  if (input.note !== undefined) t.note = input.note
}

/** 删一株树。**有拍摄记录就不许删** —— 那些记录会变成悬空的。 */
/**
 * @param id 要删的树 id
 * @sideEffect 从 store.trees 移除；这株还有拍摄或农事记录就抛错，选中它时置 null
 */
export function removeTree(id: string): void {
  const n = store.shots.filter((s) => s.scope.level === 'tree' && s.scope.id === id).length
  const ops = store.operations.filter((o) => o.scope.level === 'tree' && o.scope.id === id).length
  if (n > 0 || ops > 0) {
    throw new Error(`这株还有 ${n} 条拍摄、${ops} 条农事，先处理掉再删`)
  }
  const i = store.trees.findIndex((x) => x.id === id)
  if (i < 0) throw new Error('找不到这株树')
  store.trees.splice(i, 1)
  if (store.currentTreeId === id) store.currentTreeId = null
}

/**
 * 写园子的中心点。
 *
 * ⚠️ **只接受有限数字** —— `NaN` / `Infinity` / 非数字一律存 `null`，
 *    不许把坏值写进去（`toFixed` 之后可能出现 `NaN`）。
 * ⚠️ 传 `null` = 清掉定位，不是"定到 0,0"。
 */
/**
 * @param lat 纬度；非有限数一律存 null，传 null 表示清掉定位
 * @param lon 经度，规则同上
 * @sideEffect 改 store.plot.lat / lon
 */
export function setPlotCoords(lat: number | null, lon: number | null): void {
  const ok = (v: number | null) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  store.plot.lat = ok(lat)
  store.plot.lon = ok(lon)
}

/**
 * @param blockId 要切到的片区 id，来自果园页的片区切换
 * @sideEffect 改 store.currentBlockId；当前树不属于新片区时清掉 currentTreeId
 */
export function setCurrentBlock(blockId: string): void {
  store.currentBlockId = blockId
  // 换片区时当前树可能不属于新片区了，**必须清掉**，
  // 否则下一次拍照会把记录挂到别的片区的树上
  if (store.currentTreeId && findTree(store.currentTreeId)?.blockId !== blockId) {
    store.currentTreeId = null
  }
}

/**
 * @param treeId 要选的树 id；null = 退回"只看片区"
 * @sideEffect 改 store.currentTreeId，并把它所属片区设为 currentBlockId
 */
export function setCurrentTree(treeId: string | null): void {
  store.currentTreeId = treeId
  if (treeId) {
    const t = findTree(treeId)
    if (t) store.currentBlockId = t.blockId
  }
}

/**
 * 记一件农事。**唯一的写入口**，`kind` 传 7 个预设之一或 `custom`。
 * ⚠️ `custom` 必须带 `label`：没有名字的"其他"三个月后自己都看不懂，
 *    这里直接拦掉，别留一条说不清的账。
 */
/**
 * @param input 类别、作用域（不传用 currentScope）、at 或 daysAgo、自定义名、备注、idOverride
 * @returns 新建的 OperationRecord
 * @sideEffect push 进 store.operations；浇水还会同步 demo.irrigationDaysAgo
 */
export function addOperation(input: {
  kind: OperationKind
  /** 不传就是当前作用域（在片区页点就挂片区，在单株页点就挂那一株） */
  scope?: Scope
  /** 补记用：几天前干的。跟 `at` 二选一，`at` 优先 */
  daysAgo?: number
  at?: number
  /** 只有 kind === 'custom' 需要 */
  label?: string
  note?: string
  /**
   * ⚠️ **后端已经生成 id 时用它**，不要再 `nextId('op')`。
   *
   *    两套 id 会打架：本地 `op1`/`op2` 跟后端 UUID 混在一份数组里，
   *    之后拿本地 id 去调接口（改、删）会 404。
   *    接了后端之后，**id 的唯一来源是后端**。
   */
  idOverride?: string
}): OperationRecord {
  const label = (input.label ?? '').trim()
  if (input.kind === 'custom' && !label) {
    throw new Error('自定义农事必须写个名字：没有名字的"其他"以后看不懂')
  }
  const op: OperationRecord = {
    id: input.idOverride ?? nextId('op'),
    scope: input.scope ?? currentScope.value,
    kind: input.kind,
    label: input.kind === 'custom' ? label.slice(0, CUSTOM_LABEL_MAX) : null,
    at: input.at ?? Date.now() - (input.daysAgo ?? 0) * DAY,
    ...(input.note ? { note: input.note } : {}),
  }
  store.operations.push(op)
  // 演示面板那个"上次浇水"跟着走，免得两处口径打架。
  // ⚠️ 只有浇水才更新它 —— 除草不该把"上次浇水"改掉。
  if (op.kind === 'irrigation') {
    store.demo.irrigationDaysAgo = Math.max(0, Math.round((Date.now() - op.at) / DAY))
  }
  return op
}

/** 某一层的农事记录：**本级 + 所有祖先级**，带「来自哪层」标记 */
/**
 * @param scope 当前看的层级
 * @returns 本级 + 祖先级的农事记录，按时间倒序，带 from / inherited 标记
 */
export function operationsAt(scope: Scope): Scoped<OperationRecord>[] {
  return scopedView(
    store.operations.map((o) => ({ scope: o.scope, data: o })),
    visibleScopes(scope),
    scope
  ).sort((a, b) => b.item.at - a.item.at)
}

/** 最近一次浇水（含从上层继承的） */
function lastIrrigationOf(scope: Scope): Scoped<OperationRecord> | null {
  return operationsAt(scope).find((o) => o.item.kind === 'irrigation') ?? null
}

/** 把一次识别的检测结果落成一批果子记录。归属跟着 shot 走，不另存一份 */
/**
 * @param input 所属 shot 的 id、时刻、检出的果子（DetectedFruit[]）
 * @returns 新建的 FruitScan，果子已编好号并算出九宫格位置
 * @sideEffect push 进 store.scans
 */
export function addScan(input: {
  shotId: string
  at: number
  detected: DetectedFruit[]
}): FruitScan {
  const id = nextId('scan')
  const fruits: Fruit[] = input.detected.map((d, i) => ({
    ...d,
    id: `${id}-f${i + 1}`,
    scanId: id,
    index: i + 1,
    // 画面位置由检测框算，**不是树上真实方位**，UI 上要照实说
    pos: posFromBox(d.box),
  }))
  const scan: FruitScan = { id, shotId: input.shotId, at: input.at, fruits }
  store.scans.push(scan)
  return scan
}

/** 某一层的照片（**不含**从上层继承的）。要看继承的用 `recordsAt` */
/**
 * @param scope 当前看的层级
 * @returns 只属于这一层的照片（不含继承），按时间倒序
 */
export function shotsAt(scope: Scope): ShotRecord[] {
  return store.shots
    .filter((s) => s.scope.level === scope.level && s.scope.id === scope.id)
    .sort((a, b) => b.at - a.at)
}

/** 某一层的果子批次（不含继承的） */
/**
 * 某次拍摄的识别结果（果子批次）。没有就是 `null`。
 *
 * ⚠️ 提到 store 里是因为**两个页面都要用**（首页「最近拍的」、单株页时间线）。
 * 判"有没有结果"必须用这个，**不能用"期别是否为 null"** ——
 * 近景（病害筛查）那条本来就没有期别，拿期别判会把它当成"没结果"。
 *
 * @param shotId 照片 id，来自某条 ShotRecord
 * @returns 这批果子；null = 这次没检出果
 */
export function scanOf(shotId: string): FruitScan | null {
  return store.scans.find((sc) => sc.shotId === shotId) ?? null
}

/**
 * @param scope 当前看的层级
 * @returns 这一层有照片的果子批次（不含继承），按时间倒序
 */
export function scansAt(scope: Scope): FruitScan[] {
  const ids = new Set(shotsAt(scope).map((s) => s.id))
  return store.scans.filter((s) => ids.has(s.shotId)).sort((a, b) => b.at - a.at)
}

/* ───────────────── 演示数据 ───────────────── */

/**
 * 演示用的树。**挂在片区下面**（层级：园子 → 片区 → 株）。
 *
 * ⚠️ 这三株的**归属是演示编排** —— 公开数据集里没有树身份，
 * 同一片树不会跨日期保留身份（见 fixtures/demoSeed.ts 的诚实边界）。
 */
const SEED_TREES: TreeRecord[] = [
  { id: 't1', blockId: 'b1', label: '第 01 株', cultivar: '净皮甜', traits: [], reportedHealth: null },
  { id: 't2', blockId: 'b1', label: '第 02 株', cultivar: '临选系列', traits: [], reportedHealth: null },
  { id: 't3', blockId: 'b2', label: '第 01 株', cultivar: '净皮甜', traits: [], reportedHealth: null },
]

/**
 * 把种子的 "MM-DD" 变成时间戳。
 *
 * ⚠️ **年份平移到今年**：数据集是 2023 年拍的，原样用会让**所有记录都变成"3 年前"**，
 * 首页只会显示"期别可能已经变了"，演示什么都看不出来。
 * **月日是真的，年份是平移的** —— 这条写在 fixtures/demoSeed.ts 里。
 */
function seedAt(mmdd: string): number {
  const [mm, dd] = mmdd.split('-').map(Number)
  return new Date(new Date().getFullYear(), mm - 1, dd, 9, 0, 0).getTime()
}

/**
 * 载入演示数据。**检测结果和日期都是真的**（真模型在公开数据集上的原始输出）。
 *
 * 每张照片挂到"株"这一层 —— 演示的是 §十一 的**第 ② 种用法**
 * （片区为主，还有几株重点树）。
 */
/**
 * 载入演示数据（检测结果来自真模型，年份平移到今年）。
 * @sideEffect 覆写 store 的 trees / shots / scans / operations 与当前选中项
 */
export function restoreDemoData(): void {
  store.trees = SEED_TREES.map((t) => ({ ...t }))
  store.shots = []
  store.scans = []
  store.operations = []
  store.currentBlockId = 'b1'
  store.currentTreeId = 't1'
  for (const row of DEMO_SEED) {
    const shot = addShot({
      scope: { level: 'tree', id: row.tree },
      // ⚠️ **模式来自种子**，不许写死：成片走生长期检测器、近景走病害分类器，
      // 两个模型的输入分辨率都不一样（640 / 320），写死了后面接原生时会串。
      mode: row.mode,
      stage: null,
      confidence: null,
      source: 'model',
      at: seedAt(row.date),
      image: `${DEMO_SEED_IMAGES}${row.id}.jpg`,
    })
    const scan = addScan({
      shotId: shot.id,
      at: shot.at,
      detected: row.fruits.map((f) => ({ ...f, box: { ...f.box } })),
    })
    // ⚠️ shot 的期别要跟结果页**同一个口径**（多数果的期别、打平就是 null），
    // 自己另算一套的话，首页和结果页会打架
    const sum = summarize(scan.fruits)
    shot.stage = sum.dominantStage
    shot.confidence =
      scan.fruits.length > 0
        ? scan.fruits.reduce((a, f) => a + f.confidence, 0) / scan.fruits.length
        : null
  }
  // 几条**片区级**的农事记录。
  // ⚠️ 这几条是**演示编排**的（跟照片一样，归属是编的），但"浇水记在片区上"
  // 这个**做法本身是真实的** —— 一片地一次浇完，不会一棵一棵浇。
  // 有了它们，单株视图才能演示"从片区继承下来、标着「来自片区」"。
  for (const [blockId, daysAgo] of [
    ['b1', 6],
    ['b1', 34],
    ['b2', 12],
  ] as [string, number][]) {
    addOperation({ kind: 'irrigation', scope: { level: 'block', id: blockId }, daysAgo })
  }
  // 一条**园子级**的：整园统一打药。用来演示"来自园子"这一档继承
  addOperation({ kind: 'spray', scope: { level: 'plot', id: store.plot.id }, daysAgo: 20 })
  store.demo.cleared = false
}

/** 清空演示数据，把空态露出来 */
/**
 * 清空演示数据，把空态露出来。
 * @sideEffect 清空 store 的照片/批次/农事/树，并把 demo.cleared 置真
 */
export function clearDemoData(): void {
  store.shots = []
  store.scans = []
  store.operations = []
  store.trees = []
  store.currentTreeId = null
  store.demo.cleared = true
}

// 启动就载入演示数据（改造前是"预置数据"，现在改成从真种子生成）
restoreDemoData()

