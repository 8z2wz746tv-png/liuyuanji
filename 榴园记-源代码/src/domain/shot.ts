/**
 * 一次拍摄记录的形状。
 *
 * ⚠️ **为什么放在 domain 而不是 `store/index.ts`**：
 *    后端的 `observations` 要映射成这个形状，而映射器在 `services`（层 20）——
 *    `services` **不能向上引 `store`（层 30）**，`check-layers.mjs` 会判红。
 *    放进 domain（层 10）两边都引得到。
 *    （跟 `Block` / `OperationRecord` 一个待遇，它们本来也在 domain。）
 */
import type { BoxHit } from './fruits'
import type { Scope } from './scope'
import type { ShotMode, StageId } from './stages'

// 装配点：services/backend/to-store-shape.ts（后端 observations → 这里）、
// store/index.ts（运行时状态）；页面 result / v2-orchard / v2-browse 只读不改形状
export interface ShotRecord {
  id: string
  /**
   * 这次记录挂在哪一层。**必填** —— 每张照片都得有个归属，
   * 但**归属可以是片区**，不一定是树（没建树时就是片区）。
   */
  scope: Scope
  mode: ShotMode
  /** null = 这次没给结论（拒答）。**拒答记录也要留**，它进拒答率统计 */
  stage: StageId | null
  confidence: number | null
  /** manual = 农户自己选的期别，永不进评测集（docs/前端设计.md §3.3 第 4 条） */
  source: 'model' | 'manual'
  at: number
  /**
   * 后端那张照片的 media id。
   *
   * ⚠️ **跟 `image` 是两件事**：
   *    · `mediaId` 是**事实** —— 这次识别的依据图在后端是哪一条 media
   *    · `image`  是**能直接塞给 `<image src>` 的地址** —— 它是取完字节后的
   *      临时地址（H5 是 blob URL、App 是临时文件），**要异步换**
   *
   *    ⚠️ 从后端读回来的记录**一开始只有 `mediaId`**，`image` 是后面异步补上的。
   *       不补的话果园页的缩略图全是空的（用户报"能记上了但没图片了"）。
   */
  mediaId?: string | null
  /**
   * 这张照片在哪。
   * ⚠️ 本地拍的（示例照片）是一个静态资源路径；
   *    从后端读回来的（`mediaId` 有值）是 `uni.downloadFile` 取的
   *    **blob URL / 临时文件路径** —— 鉴权走 `Authorization` 头，
   *    接口地址不能直接当 `src`（见 `services/backend/media-url.ts`）。
   */
  image?: string
  /**
   * 这张照片上检测到的框（整树模式才有；近景分类器不出框）。
   *
   * ⚠️ **只用来在照片上画框**，不是果子明细 —— 果明细在 `FruitScan.fruits`，
   *    两者混用会把"检出 4 个框"读成"4 颗果"。
   * ⚠️ 坐标已经是**原图归一化 0~1**：服务端换算过（它才有 letterbox 参数），
   *    前端只管乘 100% 定位，不许再拿 640 画布坐标直接画。
   * ⚠️ 只活在内存里（不随 observations 落库）：刷新后画不出来，这是当前口径。
   */
  detections?: BoxHit[]
}
