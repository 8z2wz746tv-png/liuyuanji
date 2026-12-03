/**
 * 后端接入层。放在 store 层（层 30）因为它要读写 `store`。
 *
 * ⚠️ 单独一个文件而不是塞进 `store/index.ts`：那个文件在模块加载时就灌演示数据，
 *  混在一起的话"演示数据"和"真数据"两条路会交织，看不清哪条在生效。
 *
 * ⚠️ 最重要的规矩：**失败就是失败，不许拿演示数据顶上**。
 *  "后端没数据"（→ 空态）和"连不上"（→ 出错 + 重试）是两件事。
 *  混成一个的话，农户会在假界面上记账，而那些记录根本没进后端。
 */
import { reactive } from 'vue'

import { HAS_BACKEND } from '@/services/backend/config'
import { loadMediaObjectUrl, revokeMediaUrls } from '@/services/backend/media-url'
import { listObservations, listOperations, listScopes, type ObservationDto, type OperationDto, type ScopeDto } from '@/services/backend/entities'
import { toStoreShape } from '@/services/backend/to-store-shape'

import { store } from './index'

export type LoadState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; treeCount: number; operationCount: number; skipped: number }
  | { kind: 'empty' }
  | { kind: 'error'; message: string; hint: string }

/**
 * 最近一次加载的结果。**页面据此决定显示数据、空态还是错误**。
 *
 * ⚠️ **必须是 `reactive`**。用普通对象的话，赋值不会触发 Vue 重新渲染 ——
 *    界面会一直停在"加载中"。症状是"页面没反应"，
 *    很容易被当成"请求没发出去"，查半天。
 */
export const loadState = reactive({ value: { kind: 'idle' } as LoadState })

/** 当前账号的园子 id。**建记录时要用它拼 scopeId** */
export const backendFarmId = reactive({ value: null as string | null })

/**
 * 现在能不能往后端写。**唯一出处**。
 *
 * ⚠️ 原来在 `tree-actions.ts` 和 `operation-actions.ts` 里**各写了一份一模一样的**
 *  （还都 `export` 了，但外面没人 import）—— 改一处忘另一处就会出现
 *  "一边能写、一边不能写"。
 */
/**
 * @returns 现在能不能往后端写（配了后端 + 已经知道 farmId）。
 *   tree-actions / operation-actions / garden-actions 写之前都先问它
 */
export function canWriteBackend(): boolean {
  return HAS_BACKEND && backendFarmId.value !== null
  }

/**
 * 园子的**版本号**等。
 *
 * ⚠️ **改园子要知道它现在是第几版**（乐观锁）——
 *    不知道的话只能"盲写"，那会覆盖掉别的设备上刚做的修改。
 * ⚠️ 单独一个对象而不是塞进 `store.plot`：`Plot` 是**界面形状**，
 *    `version` 是**同步元数据**，混在一起会让"渲染用的数据"和
 *    "调接口用的数据"分不清。
 */
export const plotMeta = reactive({
  version: 0,
  note: null as string | null,
  cultivar: null as string | null,
})

/**
 * 每株树当前的**后端版本号**（乐观锁用）。
 *
 * ⚠️ 跟 `plotMeta` 同一个口径：`version` 是同步元数据，不塞进 `TreeRecord`
 *    （那是界面形状，混在一起会让"渲染用的数据"和"调接口用的数据"分不清）。
 * ⚠️ 没有版本号的树 = 还在本地（或后端没返回），**不许拿 0 去盲写** ——
 *    那会把别的设备刚改的覆盖掉。
 */
const treeVersions = reactive<Record<string, number>>({})

/**
 * @param id 树的 id，来自 store.trees 里当前操作的那株
 * @returns 这株树在后端的版本号；null = 还没同步过，**不许拿 0 去盲写**
 */
export function treeVersionOf(id: string): number | null {
  return treeVersions[id] ?? null
}

/**
 * @param id 树的 id；来自建树/改树的响应
 * @param v 后端返回的新版本号
 * @sideEffect 写进模块内的 treeVersions
 */
export function setTreeVersion(id: string, v: number): void {
  treeVersions[id] = v
}

/**
 * 清空所有树的版本号（重新加载前调，免得删掉的树留着旧版本号）。
 * @sideEffect 清空模块内的 treeVersions
 */
export function clearTreeVersions(): void {
  for (const k of Object.keys(treeVersions)) delete treeVersions[k]
}

/**
 * 从后端加载。
 *
 * ⚠️ **两个请求并发发**，别串行 —— 串行会让首屏慢一倍。
 */
/**
 * 从后端整批拉数据并灌进 store（scopes / operations / observations 并发发）。
 *
 * @param farmId 当前园子 id，来自 me() 的 farmId 或登录响应
 * @returns LoadState：ready（带条数）/ empty / error；页面据此显示数据、空态还是报错
 * @sideEffect 覆写 store.blocks / trees / operations / shots / scans、版本号与当前选中项
 */
export async function loadFromBackend(farmId: string): Promise<LoadState> {
  if (!HAS_BACKEND) {
    const s: LoadState = { kind: 'error', message: '还没接后端', hint: '这个版本用的是本机数据' }
    loadState.value = s
    return s
  }
  loadState.value = { kind: 'loading' }

  /**
   * ⚠️ **`obsR` 是 2026-10-15 补的** —— 原来只拉 scopes + operations，
   *    **拍摄记录压根没读回来**。
   *    后果：拍照/示例明明存进后端了（写路径是通的），
   *    但一刷新果园页，树卡片上的期别、缩略图、果实数**全变空** ——
   *    用户看到的就是"示例挂上去了但果园页不显示"。
   */
  const [scopesR, opsR, obsR] = await Promise.all([
    listScopes(),
    listOperations({ limit: 500 }),
    listObservations(),
  ])

  // ⚠️ **任何一个失败就整体失败**。只装一半的话，
  //    界面会显示"有地块但没农事" —— 而用户分不清那是真的空还是加载挂了
  if (!scopesR.ok) {
    const s: LoadState = { kind: 'error', message: scopesR.message, hint: scopesR.hint }
    loadState.value = s
    return s
  }
  if (!opsR.ok) {
    const s: LoadState = { kind: 'error', message: opsR.message, hint: opsR.hint }
    loadState.value = s
    return s
  }

  if (!obsR.ok) {
    const s: LoadState = { kind: 'error', message: obsR.message, hint: obsR.hint }
    loadState.value = s
    return s
  }

  const shape = toStoreShape(
    scopesR.data.items as ScopeDto[],
    opsR.data.items as OperationDto[],
    farmId,
    obsR.data as ObservationDto[]
  )

  // ⚠️ **一次性替换**，不是"往上加"。加的话重新加载会越加越多
  store.blocks = shape.blocks
  store.trees = shape.trees as typeof store.trees
  // ⚠️ 树的版本号也要同步（改树要用它做乐观锁）；先清掉旧的，
  //    否则删掉的树会留着版本号，重建同 id 时用到错的版本
  clearTreeVersions()
  for (const s of scopesR.data.items as ScopeDto[]) {
    if (s.kind === 'tree') setTreeVersion(s.id, s.version)
  }
  store.operations = shape.operations as typeof store.operations
  // ⚠️ **一次性替换**，跟上面两块一样 —— 往上加的话重新加载会越加越多
  store.shots = shape.shots
  store.scans = shape.scans
  /**
   * ⚠️ **异步把 `mediaId` 换成可显示的图片地址**。
   *
   *    `toStoreShape` 是纯同步映射，只能给出 `mediaId`（事实）；
   *    而 `<image src>` 需要的是**取完字节后的临时地址**（H5 blob URL / App 临时文件）——
   *    鉴权走 `Authorization` 头，接口地址直接当 src 会 401（见 `media-url.ts`）。
   *
   *    ⚠️ **不能 await**：那会让整页加载卡在图片请求上（照片多的时候尤其明显）。
   *       先让界面出来、图随后补 —— 空缩略图是暂时的，不是"没数据"。
   *    ⚠️ 不补的话现象就是用户报的"能记上了但没图片了"。
   */
  void hydrateShotImages()
  backendFarmId.value = farmId

  /**
   * ⚠️ **必须同步 `currentBlockId` / `currentTreeId`**。
   *
   *    它们是**演示数据的 id**（`'b1'`/`'t1'`），而后端给的是 UUID。
   *    不同步的话，页面拿 `store.currentBlockId` 拼出来的 scopeId 是 `'b1'`，
   *    发给后端就是 `找不到这个地块` —— **400，而且前端当时没把原因显示出来**，
   *    表现成"点保存没反应"。实测在这卡了两轮。
   *
   *    做法：**只在这一处改**（`store/index.ts` 里那两处 `?? 'b1'` 的兜底别动，
   *    它们是"旧数据兼容"，不是"应该指向 b1"）。
   */
  /**
   * ⚠️ **同步 `store.plot`** —— 它原来是写死的演示值 `{id:'qin3', name:'秦园 3 号地'}`。
   *
   *    不同步的话：
   *      · 「我的」页顶部显示的还是「秦园 3 号地」（假名字）
   *      · 建园引导改完名字，回来一看还是旧的
   *      · **`plot.id` 是 `qin3`，拿它调接口会 404**
   */
  const plotDto = (scopesR.data.items as ScopeDto[]).find((x) => x.kind === 'plot')
  if (plotDto) {
    store.plot = {
      id: plotDto.id,
      name: plotDto.label,
      ...(plotDto.lat !== null ? { lat: plotDto.lat } : {}),
      ...(plotDto.lon !== null ? { lon: plotDto.lon } : {}),
    } as typeof store.plot
    plotMeta.version = plotDto.version
    plotMeta.note = plotDto.note
    plotMeta.cultivar = plotDto.cultivar
  }

  /**
   * ⚠️ **先把合成的占位片区去掉**。
   *    顺序很重要：必须在挑"当前片区"**之前** ——
   *    否则占位片区占着 `blocks[0]`，`currentBlockId` 会被设成 plot 的 id，
   *    建株时后端拒绝（"tree 的上级必须是 block"）。
   */
  const realBlocks = shape.blocks.filter((b) => b.isPlaceholder !== true)
  if (realBlocks.length > 0) shape.blocks = realBlocks

  const firstBlock = shape.blocks[0]?.id ?? ''
  if (!shape.blocks.some((b) => b.id === store.currentBlockId)) {
    store.currentBlockId = firstBlock
  }
  const firstTree = shape.trees[0]?.id ?? ''
  if (store.currentTreeId !== null && !shape.trees.some((t) => t.id === store.currentTreeId)) {
    store.currentTreeId = firstTree === '' ? null : firstTree
  }

  // ⚠️ **空**要单独一个状态，不能跟"就绪"混 ——
  //    空的时候界面该说"还没有记录，点这里记一笔"，
  //    而不是显示一堆 0
  const isEmpty = shape.blocks.length === 0 && shape.trees.length === 0 && shape.operations.length === 0
  const s: LoadState = isEmpty
    ? { kind: 'empty' }
    : {
        kind: 'ready',
        treeCount: shape.trees.length,
        operationCount: shape.operations.length,
        skipped: shape.skippedOperations,
      }
  loadState.value = s
  return s
}

/**
 * 启动/登录后决定用哪套数据。**这是"演示模式"与"真模式"唯一的分岔点**。
 *
 * ⚠️ 三种情况**必须分开**（混起来最坏的结果是"农户以为在记账，其实没存"）：
 *    · **没配后端** → 演示模式，保留本机数据
 *    · **配了后端但没登录** → **清空**，显示"要登录"。
 *      ⚠️ 显示演示数据的话，用户会以为"我的数据还在" —— 那是**最坏的一种误导**
 *    · **登录了** → 从后端加载
 */
/**
 * 启动/登录后决定用哪套数据：演示模式、清空（未登录）、还是从后端加载。
 *
 * @param farmId 已知园子 id；null = 还没登录（这时会清空 store）
 * @returns LoadState，交回给调用方（session.ts）判断要不要提示登录
 * @sideEffect 未登录时清空 store 的实体数组与 plotMeta
 */
export async function bootstrapFromBackend(farmId: string | null): Promise<LoadState> {
  if (!HAS_BACKEND) {
    // 演示模式：`restoreDemoData()` 已经在 store 模块加载时跑过了
    const s: LoadState = {
      kind: 'ready',
      treeCount: store.trees.length,
      operationCount: store.operations.length,
      skipped: 0,
    }
    loadState.value = s
    return s
  }
  if (farmId === null) {
    store.blocks = []
    store.trees = []
    store.operations = []
    backendFarmId.value = null
    plotMeta.version = 0
    plotMeta.note = null
    plotMeta.cultivar = null
    const s: LoadState = { kind: 'error', message: '还没有登录', hint: '登录后就能看到你的果园' }
    loadState.value = s
    return s
  }
  return loadFromBackend(farmId)
}

/**
 * 把后端记录的 `mediaId` 换成能塞进 `<image src>` 的地址。
 *
 * ⚠️ **只在 `image` 还空着的时候补** —— 本地刚拍的那条已经有图了
 *    （示例是静态资源路径），再覆盖一次是白费一次请求。
 * ⚠️ **补之前先核对这条还在 store 里**：加载可能被下一次刷新打断，
 *    给一条已经不在数组里的旧记录写 image 没有意义（还会拖住 blob URL 不释放）。
 */
async function hydrateShotImages(): Promise<void> {
  const pending = store.shots.filter(
    (x) => (x.image === undefined || x.image === '') && typeof x.mediaId === 'string' && x.mediaId !== ''
  )
  if (pending.length === 0) return
  // ⚠️ 换一批就先把上一批的 blob URL 撤销，不然反复刷新会累积泄漏
  revokeMediaUrls()
  for (const shot of pending) {
    const url = await loadMediaObjectUrl(shot.mediaId as string)
    if (url === null) continue
    // ⚠️ 加载可能已经被下一次刷新换掉了 —— 只写还在当前数组里的那条
    const live = store.shots.find((x) => x.id === shot.id)
    if (live === undefined) continue
    live.image = url
  }
}
