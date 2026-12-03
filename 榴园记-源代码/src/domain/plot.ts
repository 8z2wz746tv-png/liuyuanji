/**
 * 园子和片区的形状。**纯形状，放低层**（原来这几个 interface 挤在 store 里，是分层的味道不对）。
 *
 * 层级（docs/管理改造方案.md §十一）：
 *   园子 Plot → 片区 Block → 株 Tree
 *
 * 这些形状的装配点：services/backend/to-store-shape.ts（后端实体 → 这里）、
 * store/index.ts（运行时状态）、services/backend/mappers.ts（建/改请求体）
 *
 * ⚠️ **片区是必有的，株是可选的。** 没建树的农户只用前两层；
 * 想细管的农户再往下建。粒度由用户定，不是我们定死的。
 */

export interface Plot {
  id: string
  name: string
  /**
   * 园子的中心点（WGS84 十进制度）。
   *
   * ⚠️ 2026-10-14 新增。原来 `Plot` 只有 `{id,name}` ——
   *    「新增果园」页两个经纬度输入框**根本存不进去**，填了等于白填。
   * ⚠️ **null = 没定过位**。不许填 0 —— (0,0) 是几内亚湾，不是"没有位置"。
   */
  lat?: number | null
  lon?: number | null
}

export interface Block {
  id: string
  plotId: string
  /** 显示名，例如"东片区"、"3 号地南" */
  name: string
  /** 片区中心点（WGS84）。null = 没定过位，不许填 0 */
  lat?: number | null
  lon?: number | null
  /** 这片地主栽品种。null = 没说，**不许拿园区默认值顶上** */
  cultivar: string | null
  /** 备注。例如"老树，去年裂果重" */
  note?: string
  /**
   * **这是前端合成的占位片区，不是后端真的 block**。
   *
   * ⚠️ 园子里一个片区都没有时，映射层会拿 **plot 冒充一个片区**放进
   *    `blocks`，好让"记一笔"这类**挂园子级合法**的操作有地方可挂。
   *
   * ⚠️ 但它**不能当真片区用** —— 建树的上级必须是 `kind='block'`，
   *    挂到 plot 上后端会拒绝（`tree 的上级必须是 block`）。
   *    实测新用户点「建一株」必失败，根因是：
   *    存了真片区之后**占位项没被替换掉**，`blocks[0]` 还是 plot 的 id。
   */
  isPlaceholder?: boolean
}

export interface TreeRecord {
  id: string
  /** ⚠️ 树挂在**片区**下，不是直接挂园子 */
  blockId: string
  /** 显示名，例如"第 01 株" */
  label: string
  /** null = 没说，不许拿片区的品种顶上（同一片区可能混栽） */
  cultivar: string | null
  /**
   * 种植时间（`YYYY-MM` 或 `YYYY-MM-DD`）。
   *
   * ⚠️ 2026-10-14 新增：用户要在**果树详细信息**里填这个，
   *    后面「树龄」「预计成熟」都能从它推。
   * ⚠️ **null = 没填**。不许拿片区的、也不许按「建树时间」顶 ——
   *    建树只是录入时间，跟实际栽下去的日子是两回事。
   */
  plantedAt?: string | null
  note?: string
  /**
   * 描述词条（"生长良好 / 需施肥 / 有病虫害"这类）。
   *
   * ⚠️ 后端 `scopes.traits` 一直都在（≤12 条、每条 ≤40 字），
   *    但前端一直没接 —— 建树页那 8 个词条只存在内存里，刷新就没了。
   * ⚠️ 空数组 = 没填，跟 `null` 同义；**不写 `undefined`**（那样序列化时会丢键）。
   */
  traits: string[]
  /**
   * 健康状态。
   *
   * ⚠️ 后端是词表（`normal` / `needs_attention` / `unknown`），
   *    界面上说的是「健康 / 一般 / 需关注」—— **映射只在一处做**（见 `HEALTH_TO_BACKEND`）。
   * ⚠️ `null` = 没说，不许填成 `normal` 冒充"健康"。
   */
  reportedHealth: 'normal' | 'needs_attention' | 'unknown' | null
}
