/**
 * 后端 DTO → store 形状的**纯转换**。
 *
 * ⚠️ **这里不许 import `@/store`** —— `services` 是层 20，`store` 是层 30，
 *    向上依赖会被 `check-layers.mjs` 判红（实测踩到过一次）。
 *
 *    所以职责这么分：
 *      · **本文件（services）**：只做"形状转换"，输入 DTO、输出 store 形状，**不碰全局状态**
 *      · **`store/backend.ts`（store 层）**：调接口、调这里的转换、写进 store
 *
 *    这么分还有个好处：转换函数是**纯函数**，能单独测（给个 DTO 断言输出），
 *    不用起后端也不用造 store。
 */
import type { Block } from '@/domain/plot'
import type { OperationRecord } from '@/domain/operation'
import type { Scope } from '@/domain/scope'
import type { TreeRecord } from '@/domain/plot'
import type { FruitScan, Fruit } from '@/domain/fruits'
import { posFromBox } from '@/domain/fruits'
import type { ShotRecord } from '@/domain/shot'
import type { ShotMode, StageId } from '@/domain/stages'

import type { ObservationDto, OperationDto, ScopeDto } from './entities'
import { operationOf, scopeOf, treeOf } from './mappers'

/** 后端返回的一整套数据 → store 的三份数组 */
export interface StoreShape {
  blocks: Block[]
  trees: TreeRecord[]
  operations: OperationRecord[]
  /**
   * 拍摄记录（后端叫 `observations`）。
   *
   * ⚠️ **以前这里没有它** —— 于是"拍了照、也存进后端了，但一刷新果园页就全空"。
   *    写入路径早就通了，**读回来的路径一直缺**。
   */
  shots: ShotRecord[]
  /**
   * 果实批次（一次识别一批）。
   * ⚠️ 归属从 `shotId` 推，**不在这里再存一份 scope**（见 `domain/fruits.ts`）。
   */
  scans: FruitScan[]
  /** ⚠️ 有多少条因为**映射不出 scope** 被跳过。要如实报出来，不能静默丢 */
  skippedOperations: number
  /** ⚠️ 同上：映射不出 scope 的拍摄记录条数 */
  skippedObservations: number
}

/**
 * 后端 `observations` → `ShotRecord`。
 *
 * ⚠️ **scope 的层级要靠 `blocks`/`trees` 现查** —— 后端只给 `scopeId`，
 *    不告诉你那是片区还是树。查不到就**跳过并计数**，不猜一个层级出来
 *    （猜错的话这条记录会挂到错误的归属上，比丢掉更难查）。
 */
function mapObservations(
  observations: ObservationDto[],
  blocks: Block[],
  trees: TreeRecord[]
): { shots: ShotRecord[]; scans: FruitScan[]; skipped: number } {
  const shots: ShotRecord[] = []
  const scans: FruitScan[] = []
  let skipped = 0
  for (const o of observations) {
    const inTree = trees.some((t) => t.id === o.scopeId)
    const inBlock = blocks.some((b) => b.id === o.scopeId)
    if (!inTree && !inBlock) {
      skipped += 1
      continue
    }
    const at = Date.parse(o.capturedAt)
    /**
     * ⚠️ 时间解析不出来就跳过 —— 不能给 `NaN`。
     *    `NaN` 进排序会让整份列表的顺序变成未定义，比少一条严重得多。
     */
    if (Number.isNaN(at)) {
      skipped += 1
      continue
    }
    shots.push({
      id: o.id,
      scope: inTree ? { level: 'tree', id: o.scopeId } : { level: 'block', id: o.scopeId },
      // ⚠️ 病害分类 = 近景模式，其余（物候识别、人工判期别）= 整树
      mode: (o.task === 'disease_classification' ? 'close' : 'tree') as ShotMode,
      // ⚠️ **拒答要给 null**（abstained 就是"没给结论"），不能把库里的 stage 当结论返回
      stage: (o.status === 'abstained' ? null : (o.stage as StageId | null)),
      confidence: o.confidence === null ? null : Number(o.confidence),
      source: o.source === 'manual' ? 'manual' : 'model',
      at,
      /**
       * ⚠️ **这里只给 `mediaId`，不给 `image`** —— 映射是**纯同步**函数，
       *    而把 mediaId 换成可显示地址要发请求（见 `store/backend.ts` 的 `hydrateShotImages`）。
       *    在这里 await 会让整个加载卡住，而且映射函数就不纯了。
       */
      mediaId: o.mediaId,
    })

    /**
     * ⚠️ **一颗果都没有就**不建批次 —— 建了空批次的话，
     *    界面会出现"这次识别有 0 颗果"的记录，跟"没识别"混在一起。
     */
    if (o.fruits.length > 0) {
      const scanId = `scan-${o.id}`
      const fruits: Fruit[] = o.fruits
        .slice()
        .sort((a, b) => a.idx - b.idx)
        .map((f) => ({
          id: `${scanId}-f${f.idx}`,
          scanId,
          // ⚠️ `index` 用库里的 `idx`（**1 起**），不要用数组下标（0 起）——
          //    界面显示「第 N 颗」时会差 1
          index: f.idx,
          stage: (f.stage as StageId | null),
          sizeGrade: (f.sizeGrade as Fruit['sizeGrade']),
          diameterMm: f.diameterMm,
          defects: (f.defects as Fruit['defects']),
          box: f.box,
          confidence: f.confidence,
          // 画面位置由检测框算，**不是树上真实方位**（UI 上要照实说）
          pos: posFromBox(f.box),
        }))
      scans.push({ id: scanId, shotId: o.id, at, fruits })
    }
  }
  return { shots, scans, skipped }
}

/**
 * 把后端一次拉回的几份数据整批转成 store 的形状（纯函数，不碰全局状态）。
 *
 * @param scopes 后端 /scopes 全量（plot + block + tree），来自 store/backend.ts
 * @param ops 后端 /operations 全量
 * @param farmId 当前园子 id，来自 me() 的 farmId；片区/占位片区的 plotId 都填它
 * @param observations 后端 /observations 全量，不传按空处理
 * @returns { blocks, trees, operations, shots, scans, skippedOperations, skippedObservations }；
 *   两个 skipped 是"映射不出归属"的条数，如实上报不静默丢
 */
export function toStoreShape(
  scopes: ScopeDto[],
  ops: OperationDto[],
  farmId: string,
  observations: ObservationDto[] = []
): StoreShape {
  const blocks: Block[] = []
  for (const s of scopes) {
    if (s.kind !== 'block') continue
    blocks.push({
      id: s.id,
      plotId: farmId,
      name: s.label,
      // ⚠️ 缺就是 null（AC16）
      cultivar: s.cultivar,
      ...(s.traits.length > 0 ? { note: s.traits.join('、') } : {}),
    } as Block)
  }

  /**
   * ⚠️ 园子还没有片区时，把根 plot 自己当成默认片区。
   *
   *    后端建园只建一个 plot（"要不要分片区"是农户自己的决定，
   *    替他建一个「区域 1」是自作主张），而前端 `store.blocks` 下面才挂树和农事 ——
   *    没有片区的话果园页一片空白，**连「记一笔」都挂不上去**（scopeId 是空串，后端报格式错）。
   *    只在前端映射层合成，不动后端模型。
   * ⚠️ 用 plot 自己的 id：这样「记到园子级」和「记到默认片区」是同一件事。
   * ⚠️ 名字用 plot 的 label，**不编"区域 1"** —— 用户没分过片区，就该显示园子的名字。
   */
  if (blocks.length === 0) {
    const plot = scopes.find((s) => s.kind === 'plot')
    if (plot) {
      blocks.push({
        id: plot.id,
        plotId: farmId,
        name: plot.label,
        // ⚠️ 标记成"合成的" —— 有真片区之后要被换掉
        isPlaceholder: true,
        cultivar: plot.cultivar,
        ...(plot.traits.length > 0 ? { note: plot.traits.join('、') } : {}),
      } as Block)
    }
  }

  const trees: TreeRecord[] = []
  for (const s of scopes) {
    const t = treeOf(s)
    if (t !== null) trees.push(t)
  }

  const operations: OperationRecord[] = []
  let skipped = 0
  for (const dto of ops) {
    const sc = scopes.find((s) => s.id === dto.scopeId)
    const scope: Scope | null = sc ? scopeOf(sc) : null
    // ⚠️ 映射不出的**跳过并计数**（比如挂在 fruit 上的）。
    //    硬塞一个 scope 会显示成"挂在不存在的地块上"；
    //    静默丢则会让用户以为"有条记录不见了"
    if (scope === null) { skipped++; continue }
    operations.push(operationOf(dto, scope))
  }

  const obs = mapObservations(observations, blocks, trees)
  return {
    blocks,
    trees,
    operations,
    shots: obs.shots,
    scans: obs.scans,
    skippedOperations: skipped,
    skippedObservations: obs.skipped,
  }
}
