<script setup lang="ts">
/**
 * 果园管理页。六块：片区热切换 / 生长进度卡 / 概览 / 农事时间线 /
 * 树与果 / 记一笔（7 类预设 + 自定义）。
 *
 * ⚠️ 农事记录用 `operationsAt`，它会把上级的记录带下来并标 `inherited` ——
 *    一片地浇的水每棵树都该看见，这是 farmOS 继承模型的核心。
 */
import {computed, onMounted, ref} from 'vue'

import Icon from '@/components/Icon.vue'
import { useExit } from '@/components/useExit'
import { useCollapse } from '@/components/useCollapse'
import V2Offline from '@/components/V2Offline.vue'
import { refreshAndReload } from '@/store/session'
import type { IconName } from '@/components/icons'
import SeasonRibbon from '@/components/SeasonRibbon.vue'
import { adviceView, weatherRisks, adviceEmptyReason } from '@/domain/rules'
import { sourceHost } from '@/domain/advice'
import { STAGES, stageName, type StageId } from '@/domain/stages'
import V2Nav from '@/components/V2Nav.vue'
import V2TabBar from '@/components/V2TabBar.vue'
import ZonePicker from '@/components/ZonePicker.vue'
import type { TreeRecord } from '@/domain/plot'
import { conditions, store, operationsAt, refreshWeather, scanOf, setCurrentBlock, removeTree, lastObservation, farmLastObservation } from '@/store'
import { saveOperation } from '@/store/operation-actions'
import { saveTreeDetail, healthFromBackend, type HealthLabel } from '@/store/tree-actions'
import { QUICK_OPS, operationName, CUSTOM_LABEL_MAX } from '@/domain/operation'
import type { OperationKind, OperationRecord } from '@/domain/operation'
import { dayText } from '@/domain/time'
import { onShow } from '@dcloudio/uni-app'

/**
 * ⚠️ **进页面时探一次**。
 *    这几页原来**从不主动加载** —— 数据是启动时进 store 的。
 *    于是后端中途挂掉时，页面照样显示上次的数字、也不出"连不上"的提示（实测）。
 *    ⚠️ 用 `onShow` 不用 `onMounted`：切回来时也要重新探，
 *       而 uni 的页面实例是**留着不销毁**的，`onMounted` 只跑一次。
 */
onShow(() => {
  void refreshAndReload()
})

/**
 * 重试加载（`V2Offline` 的 `retry` 事件）。⚠️ 失败要**说出来**，不能静默（项目规矩：失败必须是失败）
 * @returns 无
 * @sideEffect 调 `refreshAndReload` 重拉整份后端数据；失败 toast 出原因，不静默
 */
async function retryLoad(): Promise<void> {
  const r = await refreshAndReload()
  if (!r.ok) uni.showToast({ title: r.message, icon: 'none' })
}


// ⚠️ 跟天气页一样进页面拉一次（5 分钟缓存），否则天气相关的判断全空
onMounted(() => {
  void refreshWeather()
})

/** 底部菜单栏四格。果园页固定高亮第 1 格 */
const TABS: { t: string; key: string; to: string }[] = [
  { t: '首页', key: 'home', to: '/pages/v2-home/index' },
  { t: '果园', key: 'orchard', to: '/pages/v2-orchard/index' },
  { t: '资讯', key: 'market', to: '/pages/v2-news/index' },
  { t: '我的', key: 'mine', to: '/pages/v2-mine/index' },
]

/**
 * 切页签。
 * ⚠️ 之前 `@change` 只改了本地 `active`，**点了根本不跳** —— 用户反馈"跳不到果园"。
 * ⚠️ 用 `reLaunch` 不用 `navigateTo`：这四个是平级主页面，
 *    navigateTo 会把它们堆成栈，点几次就得按几次返回。
 * @param i 目标格下标，来自 `V2TabBar` 的 `change` 事件
 * @returns 无
 * @sideEffect reLaunch 到目标页；已经在这一页就直接返回
 */
function goTab(i: number) {
  const t = TABS[i]
  if (!t) return
  const pages = getCurrentPages()
  const cur = pages[pages.length - 1]
  if (cur && `/${cur.route ?? ''}` === t.to) return
  uni.reLaunch({ url: t.to })
}

/** 底部菜单栏高亮格（果园 = 1），传给 `V2TabBar` */
const active = ref(1)

/** 右上角片区下拉开没开 */
const menuOn = ref(false)

/**
 * 切片区。**热切换**：改这一个，下面全部跟着变。
 * 顺手把 store 的当前片区也改掉 —— 不然"记一笔"挂的还是旧片区。
 */
function pickBlock(id: string) {
  // ⚠️ **只改 store，不再单独改 `blockId`** ——
  //    它现在是 `computed`，跟着 store 走。
  //    两处都改的话，一旦不一致就会出现"显示的是 A 片区、记的挂到 B 片区"。
  // 关菜单已归 `ZonePicker` 管（原来这里有一句 `menuOn.value = false`）。
  setCurrentBlock(id)
}

/** 当前选中的片区。**热切换**：改这一个，下面全跟着变 */
/**
 * ⚠️ 必须用 `computed` 跟随 store，不能用 `ref(...)` 只在页面创建时取一次 ——
 *    页面先创建、数据后到达，那样 `blockId` 永远是演示数据的旧值 `'b1'`，
 *    拼出来的 scopeId 发给后端就是 400「找不到这个地块」。
 */
const blockId = computed(() => store.currentBlockId || store.blocks[0]?.id || '')
const block = computed(() => store.blocks.find((b) => b.id === blockId.value) ?? null)

/** 当前片区下的树。片区一换它就变（`blockId` 是跟着 store 走的 computed） */
const trees = computed(() => store.trees.filter((t) => t.blockId === blockId.value))

/** 这个片区下所有拍摄（含挂在片区上的） */
const shots = computed(() =>
  store.shots.filter(
    (s) => s.mode && (s.scope.id === blockId.value || trees.value.some((t) => t.id === s.scope.id))
  )
)

/** 期别：取最近一次有结论的拍摄 */
const stage = computed(() => {
  const s = [...shots.value].sort((a, b) => b.at - a.at).find((x) => x.stage)
  return s?.stage ?? null
})
/** 这个片区最近一次拍摄的时间戳。null = 一次都没拍过，卡片写「还没有拍摄记录」 */
const lastShotAt = computed(() => {
  const s = [...shots.value].sort((a, b) => b.at - a.at)[0]
  return s?.at ?? null
})

/** 概览 */
/**
 * 概览三格（株树 / 个果 / 要处理）。
 * 输入：`trees` + `shots`，每张拍摄用 `scanOf` 取果子，缺陷非空算「要处理」。
 * 输出：`{ trees, fruits, need }`，全部实算，没有就 0。
 */
const summary = computed(() => {
  let fruits = 0
  let need = 0
  for (const s of shots.value) {
    const f = scanOf(s.id)?.fruits ?? []
    fruits += f.length
    for (const x of f) if (x.defects && x.defects.length) need++
  }
  return { trees: trees.value.length, fruits, need }
})

/** 农事时间线：**带继承**（片区级记录会出现在树上） */
/**
 * 农事时间线。
 *
 * ⚠️ **要往下走，不能只用 `operationsAt(片区)`** —— 那个是往**上**找祖先，
 *    只能看到片区和园子的记录。**挂在树和果实上的看不见。**
 *    所以这里把片区的、每棵树的、每个果实的记录都收上来。
 * @returns 按时间倒序的最多 20 条，每条带 `from`（哪一层）与 `inherited`（是否从上级继承）
 */
const timeline = computed(() => {
  const out: { item: OperationRecord; from: string; inherited: boolean }[] = []
  for (const r of operationsAt({ level: 'block', id: blockId.value })) {
    out.push({ item: r.item, from: r.from, inherited: r.inherited })
  }
  for (const t of trees.value) {
    for (const r of operationsAt({ level: 'tree', id: t.id })) {
      // 只收**真正挂在这棵树上**的，别把它从片区继承来的又算一遍
      if (r.item.scope.level === 'tree') out.push({ item: r.item, from: 'tree', inherited: false })
    }
    for (const x of fruitsOf(t.id)) {
      const fid = `${x.shot.id}:${x.idx}`
      for (const r of operationsAt({ level: 'fruit', id: fid })) {
        if (r.item.scope.level === 'fruit') out.push({ item: r.item, from: 'fruit', inherited: false })
      }
    }
  }
  return out.sort((a, b) => b.item.at - a.item.at).slice(0, 20)
})

/** 农事类别 → 图标 */
const OP_ICON: Record<OperationKind, IconName> = {
  irrigation: 'drop',
  spray: 'flask',
  fertilize: 'bag',
  prune: 'scissors',
  weed: 'grass',
  bagging: 'bag',
  thinning: 'thin',
  custom: 'plus',
}

/* ── 记一笔（目标可以是片区、某株树、某个果实） ── */
const sheetOn = ref(false)
/** 这一笔记到谁头上 */
/**
 * 这一笔记到谁头上。**只有 block / tree 两种**（规格 02）。
 *
 * ⚠️ 不能有 `'fruit'`：果实是识别的产物不是容器层，`shotId:idx` 也不是 UUID，
 *    发出去必然 400，而用户看到的是"说我填的内容有问题"（他什么都没填错）。
 *    收窄类型是为了让这种写法**编译期就过不去**。
 */
const target = ref<{ level: 'block' | 'tree'; id: string; label: string } | null>(null)
/** 某株树的 ⋯ 菜单开着没 */
const menuTree = ref<string | null>(null)
/** 某株树的详细信息弹窗 */
const detailOn = ref<string | null>(null)

/**
 * 三个弹层的离场状态。⚠️ **共用一个 `useExit` 的实现**，只是各要一份 `leaving` ——
 * 关的时候先把 `v-if` 留着播动画，播完再卸载（原来一点就"啪"地没了）。
 */
const { leaving: detailLeaving, withExit: exitDetail } = useExit()
const { leaving: fruitLeaving, withExit: exitFruit } = useExit()
const { leaving: sheetLeaving, withExit: exitSheet } = useExit()

/** 关详细信息弹窗（先播离场动画，播完再卸载） */
function closeDetail() {
  exitDetail(() => { detailOn.value = null })
}
/** 关果实详情弹窗（同上，动画播完才卸载） */
function closeFruit() {
  exitFruit(() => { fruitOn.value = null })
}
/** 关「记一笔」面板（同上） */
function closeSheetOp() {
  exitSheet(() => { sheetOn.value = false })
}
// 详情弹窗里的编号 / 品种 / 备注。打开弹窗时从这株树回填，保存时原样提交
const dLabel = ref('')
const dCultivar = ref('')
const dNote = ref('')
/** 种植时间（YYYY-MM 或 YYYY-MM-DD）。空 = 没填，不编 */
const dPlanted = ref('')
/**
 * 描述词条词表。**唯一出处** —— 建树页和详情弹窗都用它，别各写一份
 * （原来建树页自己写死 8 个，详情页没有；两处漂了没人发现）。
 */
const TRAITS = ['生长良好', '需施肥', '有病虫害', '待修剪', '果实饱满', '土壤湿润', '需浇水', '叶片发黄']
/** 健康状态选项。⚠️ 后端词表是 normal/needs_attention/unknown，中文只在这一层 */
const HEALTH_CHOICES: HealthLabel[] = ['健康', '一般', '需关注']

/** 描述词条（跟建树页同一份词表，见 `TRAITS`） */
const dTraits = ref<string[]>([])
/** 健康状态（界面中文；写后端时才映射） */
const dHealth = ref<HealthLabel | null>(null)

/**
 * 树龄。**只按填了的种植时间算**，没填返回 null（界面写"没填种植时间"）。
 * ⚠️ 不许拿"建树时间"顶 —— 那是录入时间，不是栽下去的日子。
 * @param treeId 树 id，详情弹窗当前打开的那株
 * @returns 中文时长的字符串（「3 年」/「不满 1 年」/「种植时间填得比今天还晚」），
 *   没填或填坏了返回 null，界面写「没填种植时间」
 */
function treeAge(treeId: string): string | null {
  const t = store.trees.find((x) => x.id === treeId)
  const p = t?.plantedAt
  if (!p) return null
  const d = new Date(p.length === 7 ? `${p}-01` : p)
  if (Number.isNaN(d.getTime())) return null
  const now = new Date()
  let years = now.getFullYear() - d.getFullYear()
  const m = now.getMonth() - d.getMonth()
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) years -= 1
  if (years < 0) return '种植时间填得比今天还晚'
  if (years === 0) return '不满 1 年'
  return `${years} 年`
}

/** 详情里的词条点选。⚠️ 上限 12 条（后端 CHECK），到顶就不再加 */
function toggleDTrait(t: string): void {
  const cur = dTraits.value
  if (cur.includes(t)) dTraits.value = cur.filter((x) => x !== t)
  else if (cur.length < 12) dTraits.value = [...cur, t]
  else uni.showToast({ title: '最多选 12 个', icon: 'none' })
}

/**
 * 打开详细信息弹窗：把这株树当前的值回填进各输入框。
 * @param t 树记录，来自 `trees` 循环项
 * @sideEffect 写 `detailOn`（弹窗开）和 `dLabel/dCultivar/dNote/dPlanted/dTraits/dHealth`
 */
function openDetail(t: TreeRecord) {
  menuTree.value = null
  detailOn.value = t.id
  dLabel.value = t.label
  dCultivar.value = t.cultivar ?? ''
  dNote.value = t.note ?? ''
  dPlanted.value = t.plantedAt ?? ''
  dTraits.value = [...t.traits]
  dHealth.value = healthFromBackend(t.reportedHealth)
}

/**
 * 改树的信息。
 *
 * ⚠️ **必须写后端**：原来只调内存里的 `updateTree`，提示"改好了"，
 *    一刷新全回来 —— 用户以为存上了，其实什么都没落库。
 */
/** 保存中。防连点 —— 连点两次会发两次 PATCH，第二次可能撞版本冲突 */
const detailSaving = ref(false)
/**
 * 保存详细信息。
 * @returns 无
 * @sideEffect 调 `saveTreeDetail`（写后端 → 刷新版本号 → 改 store）；失败 toast 且弹窗不关
 */
async function saveDetail() {
  if (!detailOn.value || detailSaving.value) return
  detailSaving.value = true
  const r = await saveTreeDetail({
    id: detailOn.value,
    label: dLabel.value,
    cultivar: dCultivar.value.trim() || null,
    plantedAt: dPlanted.value.trim(),
    note: dNote.value.trim(),
    traits: dTraits.value,
    health: dHealth.value,
  })
  detailSaving.value = false
  if (!r.ok) {
    uni.showToast({ title: r.message ?? '没改成', icon: 'none' })
    return
  }
  detailOn.value = null
  uni.showToast({ title: '改好了', icon: 'none' })
}

/**
 * 删一株树。
 * @param id 树 id；`label` 只用来拼提示语
 * @sideEffect 调 `removeTree`：**有拍摄或农事记录时它抛错**，那里抛的话术直接展示给用户
 */
function delTree(id: string, label: string) {
  try {
    removeTree(id)
    detailOn.value = null
    uni.showToast({ title: `已删除「${label}」`, icon: 'none' })
  } catch (e) {
    // ⚠️ 有拍摄或农事记录时会抛 —— 那句话就是给用户看的
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none' })
  }
}

/** 果实详情弹窗 */
const fruitOn = ref<{
  treeId: string
  treeLabel: string
  shotId: string
  /** 这张照片**内部**的序号 —— 用来从 scanOf().fruits 取果 */
  idx: number
  /** 在这株树的**扁平列表**里的位置 —— 用户在缩略图条上看到的号 */
  pos: number
  image: string
} | null>(null)
// 「记一笔」里选中的农事类别。默认浇水；选 `custom` 时必须填名字（`canSave` 拦）
const opKind = ref<OperationKind>('irrigation')
// 自定义农事的名字。只有 `kind === 'custom'` 会提交
const opCustom = ref('')
// 备注。空串就不提交这个字段
const opNote = ref('')

/** 去建一株。把当前片区带过去，用户不用再选一次 */
function newTree() {
  uni.navigateTo({ url: `/pages/v2-tree-create/index?blockId=${blockId.value}` })
}

/**
 * 打开「记一笔」面板。
 * @param t 记到谁头上：`level` 只能是 block / tree，`id` 是该层 id，`label` 是面板上显示的名字
 * @sideEffect 写 `target` 并重置三个输入项，然后把 `sheetOn` 置真
 */
function openSheet(t: { level: 'block' | 'tree'; id: string; label: string }) {
  target.value = t
  opKind.value = 'irrigation'
  opCustom.value = ''
  opNote.value = ''
  sheetOn.value = true
}

/** 片区级：顶部「记一笔」按钮 */
function openBlockSheet() {
  openSheet({ level: 'block', id: blockId.value, label: block.value?.name ?? '这个片区' })
}

/** 树级：卡片右上角 ⋯ → 农事 */
function openTreeSheet(t: { id: string; label: string }) {
  menuTree.value = null
  openSheet({ level: 'tree', id: t.id, label: t.label })
}

/**
 * 果实详情里「记一笔」：挂到**这颗果所属的那株树**，不是果实本身。
 * 标签里保留果子序号是因为用户是在这颗果上点的，但落库的归属是那株树。
 */
function openFruitSheet() {
  const f = fruitOn.value
  if (!f) return
  openSheet({ level: 'tree', id: f.treeId, label: `${f.treeLabel} · ${f.idx} 号果` })
}

/** 能不能提交这一笔：选的是自定义就必须写名字，其余类别一律可以 */
const canSave = computed(() => opKind.value !== 'custom' || opCustom.value.trim().length > 0)

/**
 * 记一笔农事。
 *
 * ⚠️ **顺序改了**：原来先 `addOperation`（改内存）再弹「记好了」。
 *    接后端之后那样是错的 —— 请求失败时界面**已经说记好了**，
 *    而农户的记录根本没进后端，刷新就没了。
 *    现在：**先写后端，成功了才关面板、才弹提示**。
 * @returns 无。成功关面板 + toast「记好了」；失败**不关面板**，让用户改完再交
 */
async function saveOp() {
  if (!canSave.value) {
    uni.showToast({ title: '自定义操作要写个名字', icon: 'none' })
    return
  }
  const t = target.value
  if (!t) return
  try {
    const r = await saveOperation({
      kind: opKind.value,
      scope: { level: t.level, id: t.id },
      ...(opKind.value === 'custom' ? { label: opCustom.value.trim() } : {}),
      ...(opNote.value.trim() ? { note: opNote.value.trim() } : {}),
    })
    if (!r.ok) {
      // ⚠️ **失败就不关面板** —— 让用户能改了再提交。
      //    关上再让他重开一遍是白费事
      uni.showToast({ title: r.message ?? '没记上', icon: 'none' })
      return
    }
    sheetOn.value = false
    fruitOn.value = null
    uni.showToast({ title: '记好了', icon: 'none' })
  } catch (e) {
    uni.showToast({ title: e instanceof Error ? e.message : String(e), icon: 'none' })
  }
}

/** 当前期别在九期里的序号（卡片里那个 08 / 09） */
const stageIdx = computed(() => (stage.value ? STAGES.findIndex((x) => x.id === stage.value) : -1))

/** 某株树上**直接记的**农事条数（不含继承来的） */
function treeOpCount(treeId: string): number {
  return operationsAt({ level: 'tree', id: treeId }).filter((r) => r.item.scope.level === 'tree').length
}

/* ── 树卡上要用的 ── */

/**
 * 展开时选中第几号果。**按树记**（`treeId → 序号`），
 * 不按"全局一个"，否则展开第二株时还停在上株选的号上。
 */
const pickIdx = ref<Record<string, number>>({})


/** 这株最近一张照片，用来当卡片缩略图。没有返回 null（不编图） */
function treeCover(treeId: string): string | null {
  const s = store.shots
    .filter((x) => x.scope.level === 'tree' && x.scope.id === treeId && x.image)
    .sort((a, b) => b.at - a.at)[0]
  return s?.image ?? null
}

/**
 * 这株现在的期别：取**它自己**拍摄记录里最近一次有结论的。
 * ⚠️ 不能用当前片区的期别 —— 同一片区可能混栽，各株期别不一样。
 */
function treeStage(treeId: string): StageId | null {
  const s = store.shots
    .filter((x) => x.scope.level === 'tree' && x.scope.id === treeId && x.stage)
    .sort((a, b) => b.at - a.at)[0]
  return s?.stage ?? null
}

/**
 * 这株挂在哪片地。**读树自己的 `blockId`**，不是"当前选中的片区" ——
 * 卡片上要显示的是它真实的归属。
 */
function treeBlockName(treeId: string): string {
  const t = store.trees.find((x) => x.id === treeId)
  return store.blocks.find((b) => b.id === t?.blockId)?.name ?? '没写片区'
}

/* ── 果实弹窗要用的派生值 ── */
/** 这颗果挂在哪（片区的名字）。从**树自己的 blockId** 推，不是"当前片区" */
const fruitPlace = computed(() => {
  const f = fruitOn.value
  if (!f) return '—'
  const t = store.trees.find((x) => x.id === f.treeId)
  return store.blocks.find((b) => b.id === t?.blockId)?.name ?? '—'
})


/** 弹窗里那颗果 */
const curFruit = computed(() => {
  const f = fruitOn.value
  if (!f) return null
  return scanOf(f.shotId)?.fruits[f.idx - 1] ?? null
})
/** 天气事实。`null` = 没拿到，界面写"天气没拿到"，不编无雨 */
const wxFacts = computed(() => {
  const w = conditions.value.weather
  if (!w) return null
  return { rain: w.rainNext48h, tempMax: w.tempMaxC }
})

/**
 * 天气影响的两行（照设计图）。
 * ⚠️ **只陈述真实数字，不编病害因果** —— 设计图写"未来3天有降雨，湿度升高，
 *    易引发炭疽病"，但"雨→炭疽病"要有出处（知识库规范 §1）。
 */
const wxRows = computed(() => {
  const w = conditions.value.weather
  if (!w) return [] as { warn: boolean; s: string }[]
  const rows: { warn: boolean; s: string }[] = []
  if (w.rainNext48h === true) rows.push({ warn: true, s: '未来 48 小时有降雨，湿度会升高。裂果高发期要留意水分骤变。' })
  else if (w.rainNext48h === false) rows.push({ warn: false, s: '未来 48 小时无降雨，按当前土壤墒情安排灌溉。' })
  if (w.tempMaxC != null) {
    rows.push({ warn: w.tempMaxC >= 32, s: `今日最高 ${w.tempMaxC}°C，${w.tempMaxC >= 32 ? '高温会加速果实膨大，注意补水和遮阴。' : '温度在适宜区间。'}` })
  }
  return rows
})

/**
 * 天气风险：**八条一起算**（裂果、日灼、霜冻、连阴雨、花期雨、大风、干旱、冰雹）。
 *
 * ⚠️ 原来这里只有裂果 —— 规则层扩充后漏接了这页。
 * ⚠️ 期别优先取当前这颗果；这颗没判就用本园最近一次（否则卡片永远空）。
 */
const wxRisks = computed(() => {
  const st = curFruit.value?.stage ?? lastObservation.value?.stage ?? farmLastObservation.value?.stage
  if (!st) return null
  return weatherRisks(st, conditions.value, Date.now()).filter(
    (r) => r.level === 'high' || r.level === 'medium'
  )
})

/** 农事四宫格：每类取最近一次。没记过就是 null，不编"0 天前" */
const opGrid = computed(() => {
  const f = fruitOn.value
  const rows = f ? operationsAt({ level: 'fruit', id: `${f.shotId}:${f.idx}` }) : []
  return GRID_OPS.map((g) => {
    const hit = rows.filter((o) => o.item.kind === g.kind)
    return { ...g, at: hit.length ? hit[0].item.at : null }
  })
})

/** 这个果最近一次打药 */
const lastSpray = computed(() => {
  const f = fruitOn.value
  if (!f) return null
  const hit = operationsAt({ level: 'fruit', id: `${f.shotId}:${f.idx}` }).filter((o) => o.item.kind === 'spray')
  return hit.length ? hit[0].item.at : null
})

/** 生长记录：按**这株**的拍摄记录推，日期是真实拍摄日 */
const growthTl = computed(() => {
  const f = fruitOn.value
  if (!f) return []
  return store.shots
    .filter((s) => s.scope.level === 'tree' && s.scope.id === f.treeId && s.stage)
    .sort((a, b) => a.at - b.at)
    .map((s) => ({ stage: s.stage as StageId, at: s.at }))
})

/**
 * 空态要说**真实原因**。
 * ⚠️ 原来一律显示「还没接知识库」——但包明明在（v21 有 17 条），
 *    真实情况是"这颗果还没判出期别"或"这个期别没录入"。把两种混成一句
 *    "没接知识库"，用户会以为整个知识库是空的（实测：就是这个问题）。
 */
const tipsEmptyText = computed(() =>
  adviceEmptyReason({
    kbCount: store.kb.entries.length,
    hasFruit: curFruit.value !== null,
    stage: curFruit.value?.stage ?? null,
  })
)

/**
 * 果实小贴士：本地知识库，按期别+产区筛。
 *
 * ⚠️ 用 `adviceView` 而不是 `adviceFor`：期别判不出来时**退回通用注意事项**，
 *    这块不再整块空掉（用户要求"任何时候都显示建议"）。
 * ⚠️ 必须传 `store.kb.entries`：不传会退回包里自带那份，后台新发布的永远看不到。
 */
const tipsView = computed(() =>
  adviceView({ stage: curFruit.value?.stage ?? null, region: store.region }, store.kb.entries)
)
const tips = computed(() => tipsView.value.items)

/** 打开某株当前选中那颗果的详情 */
/**
 * 双击缩略图 = **选中 + 直接开弹窗**。
 * ⚠️ 单击只选中（用于下面那张果实卡），双击才进详情 —— 两者不冲突：
 *    双击时浏览器会先派发一次 click（选中），再派发 dblclick（开弹窗），正好是想要的顺序。
 */
function pickFruit(t: { id: string; label: string }, pos: number) {
  pickIdx.value[t.id] = pos
  openFruit(t)
}

/**
 * 开果实详情弹窗：按当前选中的**扁平位置**找到那颗果。
 * @param t 树（`id`/`label`），来自树卡或果实缩略图条
 * @sideEffect 写 `fruitOn`，带上树、照片 id、**照片内部序号 `idx`** 和**扁平位置 `pos`**
 */
function openFruit(t: { id: string; label: string }) {
  // ⚠️ 按**列表位置**取，不是按 f.idx —— f.idx 是那张照片内部的序号，会重复
  const pos = pickIdx.value[t.id] ?? 1
  const x = fruitsOf(t.id)[pos - 1]
  if (!x) return
  // ⚠️ **这里必须换算**：`pos` 是**跨照片的扁平位置**（这株所有照片的果子排一条），
  //    弹窗要的是**那一张照片内部**的序号。直接用 pos 会越界 ——
  //    实测 23 个果的树点第 23 格，落到只有 9 个果的照片上，计数显示成「23/9」。
  const within = (scanOf(x.shot.id)?.fruits ?? []).findIndex((f) => f.id === x.f.id) + 1
  if (within <= 0) return
  // ⚠️ 2026-10-14 改回**弹窗**（用户明确：不做成新页面）。
  fruitOn.value = {
    treeId: t.id,
    treeLabel: t.label,
    shotId: x.shot.id,
    idx: within,
    // ⚠️ **两个编号要分开存**：
    //    `idx` = 这张照片**内部**的序号，弹窗要用它去 `scanOf().fruits` 取果；
    //    `pos` = 在这株树的**扁平列表**里的位置，也就是用户在缩略图条上看到的号。
    //    混用会串号：双击第 2 格，弹窗显示"第 1 号果"。
    pos,
    image: x.shot.image ?? '',
  }
}

/** 农事四宫格要显示的四类（照设计图：浇水/打药/施肥/修剪） */
const GRID_OPS: { kind: OperationKind; icon: IconName; label: string }[] = [
  { kind: 'irrigation', icon: 'drop', label: '浇水' },
  { kind: 'spray', icon: 'flask', label: '打药' },
  { kind: 'fertilize', icon: 'bag', label: '施肥' },
  { kind: 'prune', icon: 'scissors', label: '修剪' },
]

/** 某个果实上记的农事条数 */
function fruitOpCount(shotId: string, idx: number): number {
  return operationsAt({ level: 'fruit', id: `${shotId}:${idx}` }).filter((r) => r.item.scope.level === 'fruit').length
}

/* ── 树展开 ── */
/**
 * 展开的树。⚠️ `single=true` —— 同时只展开一株（原来就是这个行为）。
 * ⚠️ 用 `useCollapse` 而不是裸 ref：**收起也要有动画**（原来是硬切）。
 */
const treeOpen = useCollapse(true)
/**
 * 某株树下的果实。**带上 shot 和序号** —— 果实作用域的 id 是 `<shotId>:<序号>`，
 * 少了这两个就没法给果实记账。
 */
/**
 * 某株树下的全部果子，**扁平成一串**（跨照片，按拍摄时间倒序）。
 * @param treeId 树 id
 * @returns `{ f, shot, idx }[]`：`idx` 是**那张照片内部**的序号（果实作用域 id 是 `<shotId>:<idx>`）
 */
function fruitsOf(treeId: string) {
  return store.shots
    .filter((s) => s.scope.id === treeId && scanOf(s.id))
    .sort((a, b) => b.at - a.at)
    .flatMap((s) => (scanOf(s.id)?.fruits ?? []).map((f, idx) => ({ f, shot: s, idx: idx + 1 })))
}


</script>

<template>
  <view class="page">
    <!-- 片区切换挪到右上角下拉 -->
    <V2Nav overlay title="果园">
      <template #right>
        <!-- ⚠️ 2026-10-15 抽成共用件 `ZonePicker`（与首页同一份）。
             原来这里是手写的 `.picker` + `.menu`，取值和首页不一致：
             背景 0.62（首页 0.38）、字色 --primary-dark（首页 --ink）、
             字号 15（首页 18）、gap 4（首页 3）。
             下拉的 `top` 仍是 62px：果园的触发器在 `V2Nav` 插槽里、下拉挂在模板根级，
             定位基准与首页不同 —— 但**实际间距两页都是 14px**。 -->
        <ZonePicker
          v-model:open="menuOn"
          :blocks="store.blocks"
          :current-id="blockId"
          @change="pickBlock"
        />
      </template>
    </V2Nav>

    <scroll-view class="scroll" scroll-y>
      <!-- ⚠️ `enter-list`：直接子块依次出现（40ms 一条，见 App.vue）。标题→时间线→标题→树卡片，依次出现；只有一株树时也就是一次淡入，不会显慢 -->
      <view class="body enter-list">
        <!--
          ⚠️ 连不上后端时的提示（见 `components/V2Offline.vue`）。
             实测：停掉后端再打开这页，原来显示的是「0 株树 | 0 个果」——
             **看着像"你没有树"**，农户会以为账本没了。
             首页早就做了这件事（它的注释写着"没连上却显示一份有数据的界面，
             是最坏的一种误导"），但只有首页做了。
        -->
        <V2Offline @retry="retryLoad" />

        <!-- ② 生长进度卡（复用 SeasonRibbon） -->
        <view class="card growth">
          <!-- 右下角果园插画（用户给的 CSS：翻转 + 降饱和 + 提亮 + 双向渐隐） -->
          <view class="card-art" />
          <view class="growth-brand">
            <view class="gb-ic"><Icon name="leaf" :size="16" /></view>
            <text class="gb-t">果园物候 · 生长记录</text>
          </view>
          <view class="growth-row">
            <!--
              ⚠️ **「还没拍到」和「没判出期别」是两件事**。
              原来不管有没有照片，没期别就写「还没拍到」——
              而实测出现过「还没拍到」跟下面那行「上次拍摄 173 天前」**同时显示**，
              自相矛盾。真实情况是：**拍到过，但那条记录是拒答（stage 为 null）**。
              ⚠️ 拒答是**正确答案**不是错误（docs/前端设计.md §3.3），
                 所以这里不能写得像"没拍成"，要说清是"没判出来"。
            -->
            <text class="growth-t">{{ stage ? stageName(stage) : (lastShotAt ? '还没判出期别' : '还没拍到') }}</text>
            <text v-if="block" class="growth-badge">{{ block.cultivar ?? '没写品种' }}</text>
          </view>
          <view class="growth-shot">
            <Icon name="camera" :size="16" />
            <text class="growth-s">{{ lastShotAt ? `上次拍摄 ${dayText(lastShotAt)}` : '这个片区还没有拍摄记录' }}</text>
          </view>
          <view v-if="stage" class="growth-div" />
          <view v-if="stage" class="stage-h">
            <text class="stage-l">生长阶段</text>
            <text class="stage-n">{{ String(stageIdx + 1).padStart(2, '0') }} / {{ String(STAGES.length).padStart(2, '0') }}</text>
          </view>
          <SeasonRibbon v-if="stage" :stage="stage" />
          <text v-else class="growth-empty">拍一张整树照，这里就会显示在一年中的位置</text>

          <!-- ⚠️ 概览原来是**单独一张卡**（③），2026-10-14 用户要求
               挪到"原来那行色块说明文字"的位置 —— 也就是九色块下面。
               搬进来后它不再需要自己的卡片底/阴影（已经在 growth 卡里了），
               所以 .sum 去掉了 background / box-shadow / border-radius，
               改成一条上边线分隔的横排，否则卡里套卡。 -->
          <view class="sum">
            <view class="sum-i"><text class="sum-n">{{ summary.trees }}</text><text class="sum-l">株树</text></view>
            <view class="sum-i"><text class="sum-n">{{ summary.fruits }}</text><text class="sum-l">个果</text></view>
            <view class="sum-i"><text class="sum-n warn">{{ summary.need }}</text><text class="sum-l">要处理</text></view>
            <view class="sum-i"><text class="sum-n">{{ timeline.length }}</text><text class="sum-l">条农事</text></view>
          </view>
        </view>

        <!-- ④ 农事时间线 -->
        <view class="head">
          <text class="h2"><text class="h2-f">农</text>事记录</text>
          <view hover-class="pressed-shrink" class="addbtn" @click="openBlockSheet"><Icon name="plus" :size="16" /><text>记一笔</text></view>
        </view>
        <view v-if="!timeline.length" class="empty">这个片区还没有农事记录</view>
        <view v-else class="tl">
          <view v-for="r in timeline" :key="r.item.id" class="tl-i">
            <view class="tl-dot" :class="{ inh: r.inherited }">
              <Icon :name="OP_ICON[r.item.kind]" :size="16" />
            </view>
            <view class="tl-b">
              <view class="tl-top">
                <text class="tl-t">{{ operationName(r.item) }}</text>
                <!-- ⚠️ 继承来的要标出来：这是"整片地干的"，不是专门对这棵树 -->
                <text v-if="r.inherited" class="tl-inh">来自{{ r.from === 'plot' ? '园子' : r.from === 'block' ? '片区' : '上级' }}</text>
              </view>
              <text class="tl-s">{{ dayText(r.item.at) }}<text v-if="r.item.note"> · {{ r.item.note }}</text></text>
            </view>
          </view>
        </view>

        <!-- ⑤ 树与果 -->
        <view class="head">
          <text class="h2"><text class="h2-f">树</text>与果实</text>
          <!-- 建一株：把当前片区带过去，用户不用再选一次 -->
          <view hover-class="pressed-shrink" class="addbtn" @click="newTree">
            <Icon name="plus" :size="16" /><text>建一株</text>
          </view>
        </view>
        <view v-if="!trees.length" class="empty">这片地还没建树</view>
        <!-- ══ 树与果实
             每株一张卡：缩略图 + 第N株 + 品种·个数 + 期别胶囊 + 片区胶囊 + 展开箭头。
             展开后：横向果实缩略图条（带 1/6 计数）→「· 该果实 ·」→ 果实卡 + 查看详情。 -->
        <view v-for="t in trees" :key="t.id" class="tree">
          <view hover-class="pressed" class="tree-h" @click="treeOpen.toggle(t.id)">
            <!-- 缩略图：这株最近一张照片。没有就画个占位，不编图 -->
            <image v-if="treeCover(t.id)" class="tree-photo" :src="treeCover(t.id)!" mode="aspectFill" />
            <view v-else class="tree-photo tree-photo-na"><Icon name="image" :size="22" /></view>

            <view class="tree-n">
              <text class="tree-t">{{ t.label }}</text>
              <text class="tree-s">{{ t.cultivar ?? '没写品种' }} · {{ fruitsOf(t.id).length }} 个果</text>
              <view class="tree-pills">
                <text v-if="treeStage(t.id)" class="pill-stage"><Icon name="leaf" :size="12" />{{ stageName(treeStage(t.id)!) }}</text>
                <text class="pill-loc"><Icon name="grid" :size="12" />{{ treeBlockName(t.id) }}</text>
              </view>
            </view>

          </view>

          <!-- ⚠️ ⋯ 和展开箭头**放进同一行**。
               原来是两套定位（⋯ 绝对定位、箭头在 flex 流里），垂直中心差 13px，
               看起来就是歪的。现在整行绝对定位到右上角，两个图标共用一条基线。 -->
          <view class="tree-tools">
            <view class="tool-btn" @click.stop="menuTree = menuTree === t.id ? null : t.id">
              <Icon name="more" :size="20" />
            </view>
            <view class="tool-btn" @click.stop="treeOpen.toggle(t.id)">
              <Icon name="chevron-down" :size="20" class="caret" :class="{ open: treeOpen.isOpen(t.id) }" />
            </view>
          </view>

          <view v-if="menuTree === t.id" class="tmenu">
            <view class="tmenu-i" @click.stop="openTreeSheet(t)"><Icon name="flask" :size="16" /><text>农事</text></view>
            <view class="tmenu-i" @click.stop="openDetail(t)"><Icon name="info" :size="16" /><text>详细信息</text></view>
          </view>

          <view
              v-if="treeOpen.isOpen(t.id)"
              class="tree-b"
              :class="treeOpen.isLeaving(t.id) ? 'expand-out' : 'expand-in'"
            >
            <view v-if="!fruitsOf(t.id).length" class="empty">这株还没拍到果子</view>
            <template v-else>
              <!-- 横向果实缩略图条。⚠️ 外层要 inline-flex，不然 scroll-view 横滚不动 -->
              <scroll-view class="fstrip" scroll-x>
                <view class="fstrip-in">
                  <view
                    v-for="(x, i) in fruitsOf(t.id)"
                    :key="i"
                    class="fcell"
                    :class="{ on: (pickIdx[t.id] ?? 1) === i + 1 }"
                    hover-class="pressed"
                    :hover-start-time="0"
                    :hover-stay-time="120"
                    @click="pickIdx[t.id] = i + 1"
                    @dblclick="pickFruit(t, i + 1)"
                  >
                    <!--
                  ⚠️ **没照片时要画一个说得清的占位**。
                  原来无条件画 `<image>`，`src` 是空的时候就是个**空白灰框** ——
                  看着像图挂了，用户会以为"我的照片丢了"。
                  ⚠️ 真实原因通常是：那条识别记录建于**加照片上传之前**，
                  后端里压根没有照片（只有识别结论和果实明细）。补不出来，只能如实说。
                -->
                <image v-if="x.shot.image" class="fcell-img" :src="x.shot.image" mode="aspectFill" />
                <view v-else class="fcell-na"><Icon name="image" :size="18" /></view>
                    <text class="fcell-i">{{ x.idx }}</text>
                    <text v-if="fruitOpCount(x.shot.id, x.idx)" class="fcell-op">{{ fruitOpCount(x.shot.id, x.idx) }}</text>
                  </view>
                </view>
              </scroll-view>
              <text class="fcount">{{ pickIdx[t.id] ?? 1 }}/{{ fruitsOf(t.id).length }}</text>

              <!-- 果实卡。⚠️ 「预计成熟」现在**没有数据源**，如实标出来，不编日期 -->
              <view class="fcard" hover-class="pressed" :hover-start-time="0" :hover-stay-time="120" @click="openFruit(t)">
                <view class="fcard-ic"><Icon name="fruit" :size="26" /></view>
                <view class="fcard-b">
                  <text class="fcard-t">第 {{ pickIdx[t.id] ?? 1 }} 号果</text>
                  <text class="fcard-s">预计成熟：<text class="na">要等积累够记录</text></text>
                </view>
                <view class="fcard-go"><text>查看详情</text><Icon name="arrow-right" :size="15" /></view>
              </view>
            </template>
          </view>
        </view>
      </view>
    </scroll-view>

    <!-- ══ 果树详细信息（⋯ → 详细信息） ══
         字段跟「建一株」对齐：编号 / 品种 / 备注，另加**只读的统计**
         （挂在哪片地、几个果、几条农事）—— 那是可追溯要用的。 -->
    <view
      v-if="detailOn"
      class="mask"
      :class="detailLeaving ? 'sheet-mask-out' : 'sheet-mask-in'" @click="closeDetail">
      <view class="sheet" :class="detailLeaving ? 'sheet-out' : 'sheet-in'" @click.stop>
        <view class="grip" />
        <view class="sheet-h">
          <text class="sheet-t">果树详细信息</text>
          <view hover-class="pressed-shrink" class="sheet-x" @click="closeDetail"><Icon name="close" :size="22" /></view>
        </view>
        <!-- ⚠️ 用普通 view 而不是 <scroll-view>：实测 uni 那层没打开滚动
             （.uni-scroll-view 的 overflow-y 是 visible，高度还比父级高），
             内容被外层裁掉。普通 view + overflow-y:auto 在 H5 / WebView 都原生生效。 -->
        <view class="sheet-b">
<view class="sheet-pad">
          <view class="d-card">
            <text class="fl">果树编号</text>
            <input v-model="dLabel" class="input" placeholder="例如：第 01 株" placeholder-class="ph" />
          </view>
          <view class="d-card">
            <text class="fl">果树品种</text>
            <input v-model="dCultivar" class="input" placeholder="没填就是空着，不拿片区品种顶" placeholder-class="ph" />
          </view>
          <view class="d-card">
            <text class="fl">种植时间</text>
            <input v-model="dPlanted" class="input" placeholder="例如：2019-03 或 2019-03-15" placeholder-class="ph" />
          </view>
          <view class="d-card">
            <text class="fl">备注</text>
            <input v-model="dNote" class="input" placeholder="例如：老树，去年裂果重" placeholder-class="ph" />
          </view>
          <!-- 描述词条：跟建树页同一份词表（`TRAITS` 在 domain 里）。点一下选/取消 -->
          <view class="d-card">
            <text class="fl">详情描述</text>
            <view class="d-opts">
              <view
                hover-class="pressed"
                v-for="t in TRAITS"
                :key="t"
                class="d-opt"
                :class="{ on: dTraits.includes(t) }"
                @click="toggleDTrait(t)"
              ><text>{{ t }}</text></view>
            </view>
          </view>
          <!-- 健康状态：界面中文，写后端时才映射成 normal / needs_attention / unknown -->
          <view class="d-card">
            <text class="fl">健康状态</text>
            <view class="d-opts">
              <view
                hover-class="pressed"
                v-for="h in HEALTH_CHOICES"
                :key="h"
                class="d-opt"
                :class="{ on: dHealth === h }"
                @click="dHealth = dHealth === h ? null : h"
              ><text>{{ h }}</text></view>
            </view>
          </view>

          <!-- 只读统计：追溯用 -->
          <view class="d-card">
            <text class="fl">这株的情况</text>
            <view class="d-stat"><text class="d-k">所属片区</text><text class="d-v">{{ block?.name ?? '—' }}</text></view>
            <view class="d-stat"><text class="d-k">果实</text><text class="d-v">{{ fruitsOf(detailOn).length }} 个</text></view>
            <view class="d-stat"><text class="d-k">直接记的农事</text><text class="d-v">{{ treeOpCount(detailOn) }} 条</text></view>
            <!-- ⚠️ 树龄从这里推。没填就写"没填"，不按"建树时间"顶 -->
            <view class="d-stat">
              <text class="d-k">树龄</text>
              <text class="d-v">{{ treeAge(detailOn) ?? '没填种植时间' }}</text>
            </view>
          </view>

          <view class="btn" @click="saveDetail"><text>保存</text></view>
          <!-- 删除单独放：有拍摄或农事记录时会被拦下并说明原因 -->
          <view hover-class="pressed" class="del-btn" @click="delTree(detailOn, dLabel)"><text>删除这株</text></view>
          <text class="d-hint">有拍摄或农事记录的树删不掉 —— 那些记录会变成悬空的，宁可先处理记录。</text></view>

        </view>
      </view>
    </view>

    <!-- ══ 果实详情（点果实弹出） ══
         注意：这是**果实级**的台账 —— 记在这里的农事只跟这个果有关，
         不会算到整株树头上。树上的记录它也能看到（继承）。 -->
    <!-- ══ 果实详情
         用户明确：不做成新页面，也不用一张张卡片 —— **用细线分隔**。
         版式照设计图：大图 → 果实卡 → 天气卡 → 农事四宫格(细线) →
                       打药提醒 → 生长记录 → 小贴士。 -->
    <view
      v-if="fruitOn"
      class="mask"
      :class="fruitLeaving ? 'sheet-mask-out' : 'sheet-mask-in'" @click="closeFruit">
      <!-- ⚠️ **没有 grip 把手**（用户指出"图片顶部有白线"就是它）。
           设计图里大图是**顶到弹窗上沿**的，多一条把手就是一条白线。 -->
      <view class="sheet" :class="fruitLeaving ? 'sheet-out' : 'sheet-in'" @click.stop>
        <!-- ⚠️ 左上角返回键：用**全站那颗毛玻璃圆钮**，
             跟页眉左上角同一套（40px 圆 + blur(16px) + 细白边）。

             ⚠️ **两个位置要求，都别破坏**：
             ① 定位基准是**弹窗**（`.sheet` 有 `position: relative`），不是屏幕；
             ② 必须在**滚动区外面** —— 它现在挂在 `.sheet` 下、`<view class="sheet-b">`
                之前，所以内容上下滚的时候它**不动**。挪进 sheet-b 就会跟着滚。 -->
        <view class="sheet-back" hover-class="pressed" :hover-start-time="0" :hover-stay-time="120" @click="closeFruit">
          <Icon name="chevron-left" :size="20" />
        </view>
        <!-- ⚠️ 用普通 view 而不是 <scroll-view>：实测 uni 那层没打开滚动
             （.uni-scroll-view 的 overflow-y 是 visible，高度还比父级高），
             内容被外层裁掉。普通 view + overflow-y:auto 在 H5 / WebView 都原生生效。 -->
        <view class="sheet-b">
          <view class="sheet-pad0">
            <!-- ① 大图：期别角标右上、计数左下 -->
            <view class="fhero">
              <image class="fhero-img" :src="fruitOn.image" mode="aspectFill" />
              <text v-if="curFruit?.stage" class="fhero-stage">{{ stageName(curFruit.stage) }}</text>
              <!-- ⚠️ 徽标用**扁平位置**（跟下面卡片一个编号），不用"这张照片里的第几个"。
                 原来显示 `idx/照片内总数`，跟卡片标题的编号是两套 ——
                 实测出现"第 5 号果"旁边写"3/6"，用户没法理解。
                 现在两边都是"这株树的第几个 / 这株树一共几个"。 -->
              <text class="fhero-count">{{ fruitOn.pos }}/{{ fruitsOf(fruitOn.treeId).length }}</text>
            </view>

            <!-- ② 果实卡：图标 + 名字（大小分级已砍掉）| 预计成熟 -->
            <view class="fmain">
              <view class="fmain-ic"><Icon name="fruit" :size="26" /></view>
              <view class="fmain-b">
                <view class="fmain-row">
                  <text class="fmain-t">第 {{ fruitOn.pos }} 号果</text>
                </view>
              </view>
              <!-- ⚠️ 预计成熟现在没有数据源（缺物候历），如实标出，不编日期 -->
              <text class="fmain-m">预计成熟：<text class="na">要等积累够记录</text></text>
            </view>

            <!-- ③ 天气卡：左天气右影响 -->
            <view class="fwx">
              <view class="fwx-l">
                <view class="fwx-temp"><Icon name="w-partly" :size="26" /><text class="fwx-t">{{ wxFacts?.tempMax != null ? wxFacts.tempMax + '°' : '—' }}</text></view>
                <text class="fwx-sub">18° / 26°</text>
                <text class="fwx-loc">{{ fruitPlace }} · {{ wxFacts ? (wxFacts.rain ? '有雨' : '晴转多云') : '天气没拿到' }}</text>
              </view>
              <view class="fwx-r">
                <text class="fwx-h">天气对果实的影响</text>
                <view v-for="(r, i) in wxRows" :key="i" class="fwx-line">
                  <text class="fwx-dot" :class="r.warn ? 'warn' : 'info'">{{ r.warn ? '!' : 'i' }}</text>
                  <text class="fwx-t2">{{ r.s }}</text>
                </view>
                <text v-if="!wxRows.length" class="fwx-dot-na">天气没拿到，算不出来</text>
                <!-- ⚠️ 八条天气风险（规则层）：「没有明显风险」也要说，不能整块消失 -->
                <template v-if="wxRisks !== null">
                  <text v-for="r in wxRisks" :key="r.id" class="fwx-risk" :class="'lv-' + r.level">
                    {{ r.name }} · {{ r.reasons[0] }}
                  </text>
                  <text v-if="wxRisks.length === 0" class="fwx-dot-na">天气风险：没有明显的一条</text>
                </template>
                <text v-else class="fwx-dot-na">期别还没判出来，天气风险算不了</text>
              </view>
            </view>

            <!-- ④ 农事记录：**浅底 + 细线分隔**，不是一张张卡片 -->
            <view class="fhead">
              <text class="fh2"><text class="h2-f">农</text>事记录</text>
              <view hover-class="pressed-shrink" class="fadd" @click="openFruitSheet"><Icon name="plus" :size="14" /><text>添加记录</text></view>
            </view>
            <view class="fgrid">
              <view v-for="(g, i) in opGrid" :key="g.kind" class="fgrid-c" :class="{ sep: i > 0 }">
                <view class="fgrid-ic"><Icon :name="g.icon" :size="24" /></view>
                <text class="fgrid-t">{{ g.label }}</text>
                <text class="fgrid-s" :class="{ na: !g.at }">{{ g.at ? dayText(g.at) : '还没记过' }}</text>
              </view>
            </view>

            <!-- ⑤ 打药提醒 -->
            <view class="fhead">
              <text class="fh2"><text class="h2-f">打</text>药提醒</text>
              <text class="fmore">查看全部 ›</text>
            </view>
            <view class="fremind">
              <view class="fremind-ic"><Icon name="flask" :size="22" /></view>
              <view class="fremind-b">
                <view class="fremind-row">
                  <text class="fremind-t">下一次打药</text>
                  <text class="fremind-pill">缺用药间隔</text>
                </view>
                <text class="fremind-s">
                  <template v-if="lastSpray">{{ dayText(lastSpray) }} · 这个果最近一次打药</template>
                  <template v-else>这个果还没有打药记录</template>
                </text>
              </view>
            </view>

            <!-- ⑥ 生长记录：横向时间线，> 分隔 -->
            <view class="fhead"><text class="fh2"><text class="h2-f">生</text>长记录</text></view>
            <scroll-view v-if="growthTl.length" class="ftl" scroll-x>
              <view class="ftl-in">
                <template v-for="(t, i) in growthTl" :key="i">
                  <view v-if="i > 0" class="ftl-arrow">›</view>
                  <view class="ftl-i">
                    <view class="ftl-ic"><Icon name="leaf" :size="18" /></view>
                    <view class="ftl-b">
                      <text class="ftl-s">{{ stageName(t.stage) }}</text>
                      <text class="ftl-d">{{ dayText(t.at) }}</text>
                    </view>
                  </view>
                </template>
              </view>
            </scroll-view>
            <text v-else class="fna">这株还没有带期别的拍摄记录</text>
            <!-- ⚠️ 删掉了"时间线按真实拍摄日排，不是排期表"那句：技术口径，占位置还乱 -->

            <!-- ⑦ 果实小贴士 -->
            <view class="ftips">
              <Icon name="help" :size="18" />
              <text class="ftips-t">果实小贴士</text>
              <text v-if="!tips.length" class="ftips-na na">{{ tipsEmptyText }}</text>
              <Icon name="chevron-down" :size="18" class="ftips-c" />
            </view>
            <!-- ⚠️ 期别未知时上面那批是**全期别通用注意事项**，必须写明来源，
                 否则会被当成"按这颗果的期别挑的" -->
            <text v-if="tips.length > 0 && !tipsView.stageKnown" class="ftip-note">
              这颗果还没判出期别，下面是通用注意事项；拍一张整树照会给到该期的具体建议
            </text>
            <view v-for="a in tips" :key="a.id" class="ftip">
              <text class="ftip-t">{{ a.text }}</text>
              <text class="ftip-src">来源 {{ sourceHost(a.source.ref) }} · {{ a.source.date }}</text>
            </view>

            <!-- 记一笔（保留原来的入口） -->
            <view class="btn" @click="openFruitSheet"><text>给这个果记一笔</text></view>
          </view>
        </view>
      </view>
    </view>

    <!-- ⑥ 记一笔 -->
    <view
      v-if="sheetOn"
      class="mask"
      :class="sheetLeaving ? 'sheet-mask-out' : 'sheet-mask-in'" @click="closeSheetOp">
      <view class="sheet" :class="sheetLeaving ? 'sheet-out' : 'sheet-in'" @click.stop>
        <view class="grip" />
        <view class="sheet-h">
          <text class="sheet-t">记一笔 · {{ target?.label ?? '' }}</text>
          <view hover-class="pressed-shrink" class="sheet-x" @click="closeSheetOp"><Icon name="close" :size="22" /></view>
        </view>
        <!-- ⚠️ 用普通 view 而不是 <scroll-view>：实测 uni 那层没打开滚动
             （.uni-scroll-view 的 overflow-y 是 visible，高度还比父级高），
             内容被外层裁掉。普通 view + overflow-y:auto 在 H5 / WebView 都原生生效。 -->
        <view class="sheet-b">
<view class="sheet-pad">
          <text class="fl">做了什么</text>
          <view class="grid">
            <view hover-class="pressed"
              v-for="k in QUICK_OPS"
              :key="k"
              class="op"
              :class="{ on: opKind === k }"
              @click="opKind = k"
            >
              <Icon :name="OP_ICON[k]" :size="22" />
              <text class="op-t">{{ operationName({ kind: k, label: null } as never) }}</text>
            </view>
            <view hover-class="pressed" class="op" :class="{ on: opKind === 'custom' }" @click="opKind = 'custom'">
              <Icon name="plus" :size="22" />
              <text class="op-t">其他</text>
            </view>
          </view>

          <view v-if="opKind === 'custom'" class="field">
            <text class="fl">叫什么</text>
            <input v-model="opCustom" class="input" :maxlength="CUSTOM_LABEL_MAX" placeholder="例如：疏花、拉枝" placeholder-class="ph" />
          </view>

          <view class="field">
            <text class="fl">备注（可不写）</text>
            <input v-model="opNote" class="input" placeholder="例如：3 桶水" placeholder-class="ph" />
          </view>

          <view class="btn" :class="{ dim: !canSave }" @click="saveOp"><text>记到「{{ target?.label ?? '—' }}」</text></view></view>

        </view>
      </view>
    </view>

    <V2TabBar :tabs="TABS" :active="active" mode="tree" @change="goTab" />
  </view>
</template>

<style scoped>
.page {
  position: relative;
  height: 100vh;
  display: flex;
  flex-direction: column;
  /* 透明 —— 让 App.vue 里 page::before 的底图透上来 */
  background: transparent;
}
.scroll {
  flex: 1;
  overflow: hidden;
}
.body {
    /* ⚠️ 2026-10-14 统一页边距：横向 16、上 8、下 24。
     原来是 0/6/14/18/40 各写各的，切页时第一张卡片的位置会跳。 */
  /* ⚠️ 底边 120px：底部导航栏是**悬浮**的（不占文档流），
     不留白的话最后一条内容永远压在玻璃下面滚不上来。 */
  padding: calc(var(--nav-h) + 8px) 16px 120px;
}

/* 右上角片区下拉 */
/* 箭头朝下：转 90° */

/* ② 生长卡 */
.card {
  background: var(--card);
  border-radius: 16px;
  box-shadow: var(--shadow-soft);
}
/* ⚠️ 果园插画：用用户给的 CSS 原样。图是 wallpaper 那张（石榴园日落），
   放右下角、往左和往上淡出，不压住文字。
   ⚠️ `pointer-events:none` 不能省，不然会吃掉卡片的点击。 */
/* ⚠️ 果园插画。
   **渐隐是烘进图片 alpha 通道的**，这里不再用 CSS mask。
   原因：用户给的 CSS 里有 `-webkit-mask-composite: source-in` + 两层渐变，
   实测浏览器里**不生效** —— 插画渲染成一个**硬边矩形**，
   左边一条直线切下来（用户截图指出来的）。PIL 里把两层渐变乘进 alpha，
   换成一张带透明度的 PNG，不依赖任何 mask 支持，哪个端都一样。 */
/* ⚠️ 卡片里的文字必须**压在插画之上**。
   原因：`.card-art` 是 `position: absolute`，而绝对定位元素会**画在普通流内容之上**
   （页面内容是普通流、没有定位）—— 实测数字和标签全被插画压成半透明。
   跟之前 `page::after` 白滤镜压住整页是**同一类坑**。
   这里给除插画外的所有直接子元素加 `position: relative; z-index: 1`。 */
.growth > *:not(.card-art) {
  position: relative;
  z-index: 1;
}
.card-art {
  /* ⚠️ 锚点是**右下角**：right/bottom 都是 0，插画的右下角永远贴住卡片边界。
     往左上扩就靠加大 width / height —— 这样右边和下边不会跑位。 */
  position: absolute;
  z-index: 0;
  right: 0;
  bottom: 0;
  width: 68%;
  height: 100%;
  background-image: url('/static/bg-art.png');
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
  pointer-events: none;
}

.growth-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}
.gb-ic {
  width: 30px;
  height: 30px;
  border-radius: var(--r-pill);
  background: var(--primary-soft);
  color: var(--primary);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.gb-t {
  font-size: 14px;
  color: var(--muted);
}
.growth-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.growth-shot {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-top: 8px;
  color: var(--muted);
}
.growth-div {
  height: 1px;
  background: var(--line);
  margin: 14px 0 12px;
}
.stage-h {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 10px;
}
.stage-l {
  font-size: 17px;
  font-weight: 700;
  color: var(--ink);
}
.stage-n {
  font-size: 16px;
  font-weight: 700;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}
/* ⚠️ 卡片要 relative + hidden，插画才能贴右下角又不溢出圆角 */
.growth {
  /* ⚠️ relative + hidden：插画靠绝对定位贴右下角，超出圆角的部分要裁掉 */
  position: relative;
  overflow: hidden;
  padding: 16px;
}
.growth-t {
  display: block;
  font-size: 24px;
  font-weight: 800;
  color: var(--ink);
  letter-spacing: -0.01em;
}
.growth-s {
  display: block;
  font-size: 14px;
  color: var(--muted);
  margin-top: 2px;
}
.growth-badge {
  font-size: 13px;
  color: var(--primary-dark);
  background: var(--primary-soft);
  padding: 4px 10px;
  border-radius: var(--r-pill);
  flex: none;
}
.growth-empty {
  display: block;
  font-size: 14px;
  color: var(--muted);
}

/* ③ 概览 */
.sum {
  display: flex;
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
}
.sum-i {
  flex: 1;
  text-align: center;
}
.sum-n {
  display: block;
  font-size: 22px;
  font-weight: 700;
  color: var(--primary);
  font-variant-numeric: tabular-nums;
}
.sum-n.warn {
  color: var(--cta);
}
.sum-l {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-top: 2px;
}

/* 区块头 */
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  /* ⚠️ 2026-10-14 用户要求：区块之间的间距**缩小 50%** */
  margin: var(--sec-title-gap-up) 0 var(--sec-title-gap-down);
}
.h2 {
  font-size: 18px;
  font-weight: 700;
  color: var(--ink);
}
.more {
  font-size: 14px;
  color: var(--muted);
}
.addbtn {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 15px;
  color: var(--primary);
  min-height: 36px;
  padding: 0 12px;
  border-radius: var(--r-pill);
  background: var(--primary-soft);
}
.empty {
  background: var(--card);
  border-radius: var(--r-btn);
  padding: 18px 16px;
  font-size: 14px;
  color: var(--muted);
  box-shadow: var(--shadow-soft);
}

/* ④ 时间线 */
.tl {
  background: var(--card);
  border-radius: 16px;
  padding: 6px 16px;
  box-shadow: var(--shadow-soft);
}
.tl-i {
  display: flex;
  gap: 12px;
  padding: 13px 0;
  border-bottom: 1px solid var(--line2);
}
.tl-i:last-child {
  border-bottom: none;
}
.tl-dot {
  width: 36px;
  height: 36px;
  border-radius: var(--r-pill);
  background: var(--primary-soft);
  color: var(--primary-dark);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
/* 继承来的用虚线边区分：不是直接对这棵树做的 */
.tl-dot.inh {
  background: var(--line2);
  color: var(--muted);
}
.tl-b {
  flex: 1;
  min-width: 0;
}
.tl-top {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tl-t {
  font-size: 16px;
  font-weight: 600;
  color: var(--ink);
}
.tl-inh {
  font-size: 12px;
  color: var(--muted);
  background: var(--line2);
  padding: 2px 8px;
  border-radius: var(--r-pill);
}
.tl-s {
  display: block;
  font-size: 14px;
  color: var(--muted);
  margin-top: 3px;
}

/* ⑤ 树 */
.tree {
  position: relative;
  background: var(--card);
  border-radius: 16px;
  box-shadow: var(--shadow-soft);
  margin-bottom: 10px;
  overflow: hidden;
  /* ⚠️ 合并自后面那条同名规则—— 见文件末尾说明 */
  padding: 12px;}
.tree-h {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 14px;
  min-height: 56px;
}
.tree-n {
  flex: 1;
  min-width: 0;
}
.tree-t {
  display: block;
  font-size: 19px;
  font-weight: 700;
  color: var(--ink);
}
.tree-s {
  display: block;
  font-size: 14px;
  color: var(--muted);
  margin-top: 3px;
}
.tree-b {
  padding: 0 14px 10px;
}
.fruits {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  padding-top: 4px;
}
.fruit {
  width: 30%;
}
.thumb {
  position: relative;
  width: 100%;
  height: 84px;
  border-radius: 12px;
  overflow: hidden;
  background: var(--primary-soft);
}
.thumb-img {
  width: 100%;
  height: 100%;
}
.thumb-i {
  position: absolute;
  left: 5px;
  top: 5px;
  background: var(--cta);
  color: #fff;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 6px;
}
.fruit-l {
  display: block;
  font-size: 12px;
  color: var(--muted);
  margin-top: 5px;
  text-align: center;
}

/* ⑥ 记一笔弹窗 */
.mask {
  position: fixed;
  left: 0;
  right: 0;
  top: 0;
  bottom: 0;
  background: rgba(19, 78, 74, 0.45);
  /* ⚠️ **必须高过底部菜单栏（50）**。原来两边都是 50，菜单栏在 DOM 后面
     → 菜单栏压在弹窗上，弹窗最底下那颗按钮永远被盖住（用户截图指出来的）。
     弹窗本来就该盖住导航栏，60 是对的。 */
  z-index: 60;
  display: flex;
  align-items: flex-end;
}
.sheet {
  width: 100%;
  max-height: 88vh;
  /* ⚠️ **必须是 relative** —— 返回键是 `position: absolute` 的，
     没有它就会相对**视口**定位，跑到屏幕左上角去
     （用户截图指出"位置不对，我说的是弹窗的左上角"）。 */
  position: relative;
  background: var(--card);
  border-radius: 22px 22px 0 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.grip {
  width: 38px;
  height: 4px;
  border-radius: var(--r-pill);
  background: var(--line);
  margin: 8px auto 0;
  flex: none;
}
.sheet-h {
  flex: none;
  display: flex;
  align-items: center;
  padding: 12px 16px;
  border-bottom: 1px solid var(--line2);
}
.sheet-t {
  flex: 1;
  font-size: 18px;
  font-weight: 700;
  color: var(--ink);
}
/* ⚠️ 2026-10-14：改成跟首页右上角**同款的毛玻璃圆钮**（用户要求）。
   原来是个没有底的裸图标。 */
.sheet-x {
  width: 40px;
  height: 40px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--r-pill);
  color: var(--ink);
  background: rgba(255, 252, 244, 0.62);
  -webkit-backdrop-filter: blur(16px) saturate(1.7);
  backdrop-filter: blur(16px) saturate(1.7);
  border: 1px solid rgba(255, 255, 255, 0.5);
  box-shadow:
    0 6px 14px rgba(72, 66, 48, 0.08),
    0 1px 3px rgba(72, 66, 48, 0.05),
    inset 0 1px 2px rgba(255, 255, 255, 0.85);
}
.sheet-b {
  flex: 1;
  /* ⚠️ 普通 view 承载滚动（不再是 scroll-view），必须给**确定高度**才滚得动 */
  -webkit-overflow-scrolling: touch;
  /* ⚠️ **要给滚动区自己一个高度上限** —— 父级只有 `max-height` 时，
     flex 子项仍会按内容撑开，scroll-view 就不滚（用户反馈"没法下滑"）。
     `88vh` 是父级 .sheet 的上限，这里留一点余量。 */
  /* ⚠️ **用 height 不用 max-height** —— 实测 max-height 时
     `.uni-scroll-view` 的 clientHeight 等于 scrollHeight（805=805），
     uni 自带的滚动不激活，内容被外层 overflow:hidden 裁掉，用户"没法下滑"。
     确定高度才能让滚动容器真正生效。 */
  height: 78vh;
  /* ⚠️ **`min-height: 0` 不能省** —— flex 子项默认 `min-height: auto`，
     不肯缩到内容高度以下，scroll-view 就永远滚不动（用户反馈"没法下滑"）。 */
  min-height: 0;
  /* ⚠️ 底边 70px：底部菜单栏是**悬浮**的（53 高 + 离底 5 + 余量），
     不留白的话最后一颗按钮永远压在玻璃下面滚不上来（用户截图指出来的）。 */
  /* ⚠️ **横向 0**，由 `.sheet-pad`（和列表卡片自己）管横向内边距。
     这里再给 16 会跟它们叠加（实测正文到过 32）。
     ⚠️ 只给**底边 70px** —— 底部菜单栏是悬浮的，不留白最后一颗按钮会被玻璃压住。 */
  padding: 0 0 70px;
  /* ⚠️ **`overflow` 必须写在最后** —— 之前块里有条 `overflow: hidden;`
     排在 `overflow-y: auto` 后面，简写把它整个覆盖回 hidden，
     结果只有程序 `scrollTop` 能动、**手指滑不动**（用户反馈两次）。
     这是普通 view 承载滚动，不是 scroll-view。 */
  overflow-x: hidden;
  overflow-y: auto;
}
.fl {
  display: block;
  font-size: 15px;
  color: var(--ink2);
  margin-bottom: 10px;
}
.grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.op {
  width: calc((100% - 24px) / 4);
  box-sizing: border-box;
  padding: 12px 4px;
  border-radius: var(--r-btn);
  background: var(--surface);
  color: var(--ink2);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}
.op.on {
  background: var(--primary-soft);
  color: var(--primary-dark);
}
.op-t {
  font-size: 13px;
}
.field {
  margin-top: 18px;
}
.ph {
  color: var(--faint);
}
/* 结构（高 54 / 圆角 14 / 字号 18 / 字重 700 / 占满宽）由 App.vue 的全局 .btn 提供。
   2026-10-15 统一：本页原来自己写了 min-height / border-radius / font-size / font-weight / display / align-items / justify-content。
   其中 init/login 的按钮高 47 还低于 docs/前端设计.md §5 的 48dp 最小点击区。
   这里只留本页真正专属的：margin-top / background / color */
.btn {
  margin-top: 20px;
}
.btn.dim {
  opacity: 0.5;
}

/* ⚠️ 2026-10-13 新增：树卡片的 ⋯ 菜单、果实角标、果实详情 */
.more-btn {
  width: 40px;
  height: 40px;
  border-radius: var(--r-pill);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  flex: none;
  margin: -8px -6px -8px 0;
}
.tree-ops {
  color: var(--primary);
}
/* ⋯ 的下拉：贴在卡片右上、树名那一行下面 */
.tmenu {
  position: absolute;
  right: 14px;
  margin-top: -44px;
  z-index: 20;
  min-width: 120px;
  background: var(--card);
  border-radius: 12px;
  box-shadow: var(--shadow-soft-lg);
  padding: 5px;
}
.tmenu-i {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 9px;
  color: var(--ink);
  font-size: 15px;
}
.tmenu-i:active {
  background: var(--surface);
}
/* 果实角标：有农事记录的标个小圆点 */
.thumb-op {
  position: absolute;
  right: 5px;
  top: 5px;
  min-width: 18px;
  height: 18px;
  border-radius: var(--r-pill);
  background: var(--primary);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  line-height: 18px;
  text-align: center;
  padding: 0 5px;
  box-sizing: border-box;
}
/* 果实详情 */
.f-photo {
  /* ⚠️ **正方形**（用户要求）。走过两版弯路：
     ① widthFix 不限高 → 竖构图撑满整屏，把按钮顶出可视区
     ② 固定 110px 高、宽 468 → 4:1 长条，果子裁成一条看不清 */
  width: 200px;
  height: 200px;
  margin: 16px auto 0;
  border-radius: var(--r-btn);
  overflow: hidden;
  border: 2px solid var(--cta);
}
.f-img {
  width: 100%;
  display: block;
}
.f-ops {
  padding: 18px 0 0;
}
.f-h {
  display: block;
  font-size: 16px;
  font-weight: 700;
  color: var(--ink);
  margin-bottom: 8px;
}
.empty2 {
  font-size: 14px;
  color: var(--muted);
  padding: 4px 0 8px;
}
.f-op {
  display: flex;
  gap: 10px;
  padding: 10px 0;
  border-bottom: 1px solid var(--line2);
}
.f-op:last-child {
  border-bottom: none;
}
.f-op-b {
  flex: 1;
  min-width: 0;
}
.f-op-t {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
}
.f-op-s {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-top: 2px;
}
.f-note {
  display: block;
  font-size: 13px;
  line-height: 1.55;
  color: var(--muted);
  padding: 12px 0 0;
}
.f-inh {
  padding: 4px 0 0;
}
.em {
  font-weight: 700;
  color: var(--ink2);
}

/* 详细信息弹窗 */
.d-card {
  margin: 0 0 12px;
}
/* 详情弹窗里的词条/健康选项：跟建树页的 .opt 同款，但小一号（弹窗里更窄） */
.d-opts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}
.d-opt {
  padding: 7px 13px;
  border-radius: var(--r-pill);
  background: var(--surface);
  border: 1px solid var(--line);
  font-size: 14px;
  color: var(--ink2);
  transition: background var(--dur-state) var(--ease), border-color var(--dur-state) var(--ease);
}
.d-opt.on {
  background: var(--primary-soft);
  border-color: var(--primary);
  color: var(--primary-dark);
  font-weight: 600;
}
.d-stat {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 11px 0;
  border-bottom: 1px solid var(--line2);
}
.d-stat:last-child {
  border-bottom: none;
}
.d-k {
  font-size: 15px;
  color: var(--muted);
}
.d-v {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
}
/* ⚠️ 横向 0：横向内边距由 `.sheet-pad` 给（见 `.sheet-b` 的说明） */
.sheet-b .btn {
  margin: 6px 0 0;
}
.del-btn {
  margin: 10px 0 0;
  min-height: 50px;
  border-radius: var(--r-btn);
  background: var(--danger-bg);
  color: var(--danger);
  font-size: 16px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
}
.d-hint {
  display: block;
  font-size: 13px;
  line-height: 1.55;
  color: var(--muted);
  padding: 10px 18px 20px;
}

/* ══ 弹窗（sheet）横向对齐 —— 覆盖前面所有零散的 padding/margin ══
   ⚠️ 起因：用户要求"这个页面的左右上下页边距跟主页面一致"。
   实测的三个坑：
     ① 嵌套内边距叠加 → 标题 16 / 正文 32 / 按钮 16，左右不齐
     ② uni-app 的 scroll-view **不认横向 padding** → 文字右边缘超出屏幕 16px 被切
     ③ scroll-view 内容层被撑宽（实测 532，而 sheet 只有 500）
   做法：横向内边距**只在 `.sheet-pad` 给一次**，并把两层的宽度都钉死。 */
.sheet-b,
.sheet-pad {
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
}
/* ⚠️ `.sheet-b` 的横向内边距**只能在上面那一条里给**。
   原来这里又独立写了一条 `.sheet-b { padding: 0 0 70px }` ——
   同文件内两条同名规则，**后写的那条整条覆盖前面的**，
   于是上面那条的 `padding: 0 16px 70px` 被悄悄改成了横向 0。
   ⚠️ 而当时的守门**根本没实现"同文件重复定义"这条检查**（是个假实现），
      所以它一直没被报出来 —— 是修好守门之后才浮出来的。
   合并后**以后来那次重排的意图为准**：横向 0，由 `.sheet-pad` / 卡片自己管内边距。 */
.sheet-pad {
  padding: 0 16px;        /* ← 唯一的横向内边距 */
}
/* 里层一律不留横向内边距，否则跟 .sheet-pad 叠加 */
.f-ops,
.f-note,
.f-inh,
.d-card {
  padding-left: 0;
  padding-right: 0;
  margin-left: 0;
  margin-right: 0;
}
.sheet-b .btn,
.del-btn {
  margin-left: 0;
  margin-right: 0;
}

/* ══ 树与果实 ══ */
/* 卡片要 relative：⋯ 按钮和下拉都靠它定位 */
/* 缩略图 76×76，圆角 12。没有照片时画个浅底占位 */
.tree-photo {
  width: 76px;
  height: 76px;
  border-radius: 12px;
  flex: none;
  display: block;
  background: var(--primary-soft);
}
.tree-photo-na {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--faint);
}
/* 两个胶囊：期别 + 片区 */
.tree-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.pill-stage,
.pill-loc {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 9px;
  border-radius: var(--r-pill);
  font-size: 12px;
  box-sizing: border-box;
}
.pill-stage {
  background: var(--primary-soft);
  color: var(--primary-dark);
}
.pill-loc {
  background: var(--soft);
  color: var(--muted);
}
/* 展开箭头：收起朝下，展开朝上 */
.caret {
  color: var(--faint);
  flex: none;
  margin-top: 4px;
  transition: transform 280ms ease-out;
}
.caret.open {
  transform: rotate(180deg);
}
/* ⋯ 绝对定位到右上角，跟树名同一行 */
/* ⋯ 跟展开箭头同一行、靠左一点（设计图里右上角那一排）。
   ⚠️ 原来写死 top:84px —— 展开后卡片变高，它就跑到中间去了。 */
/* 右上角工具行：⋯ 和箭头同一条水平线，整行绝对定位 */
.tree-tools {
  position: absolute;
  right: 6px;
  top: 10px;
  display: flex;
  align-items: center;
  gap: 2px;
}
.tool-btn {
  width: 34px;
  height: 34px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--faint);
}

/* 展开区 */
.tree-b {
  margin-top: 12px;
}
/* ⚠️ 横滚必须靠内层 inline-flex，直接给 scroll-view 设 flex 横滚不动 */
.fstrip {
  width: 100%;
  white-space: nowrap;
}
.fstrip-in {
  display: inline-flex;
  gap: 8px;
  padding: 2px;
}
/* 果实缩略图：选中的描红框（跟设计图一致） */
.fcell {
  position: relative;
  width: 84px;
  height: 84px;
  border-radius: 12px;
  overflow: hidden;
  flex: none;
  border: 2px solid transparent;
  box-sizing: border-box;
}
.fcell.on {
  border-color: var(--garnet);
}
.fcell-img {
  width: 100%;
  height: 100%;
  display: block;
}
  /* ⚠️ 没照片的占位：**跟树缩略图占位同一个做法**（灰底 + image 图标）——
     两处一致，才不会让人以为是两种不同的毛病 */
  .fcell-na {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--faint);
  }
.fcell-i {
  position: absolute;
  left: 4px;
  top: 4px;
  min-width: 18px;
  height: 18px;
  line-height: 18px;
  text-align: center;
  border-radius: var(--r-pill);
  background: var(--garnet);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
}
.fcell-op {
  position: absolute;
  right: 4px;
  top: 4px;
  min-width: 18px;
  height: 18px;
  line-height: 18px;
  text-align: center;
  border-radius: var(--r-pill);
  background: var(--primary);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
}
/* 1/6 计数：靠右 */
.fcount {
  display: block;
  text-align: right;
  font-size: 13px;
  color: var(--muted);
  margin-top: 4px;
  font-variant-numeric: tabular-nums;
}
/* 「· 该果实 ·」分隔 */
.fdiv {
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 12px 0;
}
.fdiv text {
  font-size: 13px;
  color: var(--muted);
}
/* 果实信息卡 */
.fcard {
  display: flex;
  align-items: center;
  gap: 12px;
  background: var(--surface);
  border-radius: var(--r-btn);
  padding: 10px 12px;
  /* ⚠️ 原来是 12px 上边距（缩略图条 + 计数之后还有一截空白），
     用户要求"往上挪" —— 收到 4px。 */
  margin-top: 4px;
}
.fcard-ic {
  width: 46px;
  height: 46px;
  border-radius: var(--r-pill);
  background: #fff;
  color: var(--garnet);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.fcard-b {
  flex: 1;
  min-width: 0;
}
.fcard-t {
  display: block;
  font-size: 17px;
  font-weight: 700;
  color: var(--ink);
}
.fcard-s {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-top: 3px;
}
/* ⚠️ 「预计成熟」现在没有数据源，如实标出来，不编日期 */
.fcard-s .na {
  color: var(--attn);
}
.fcard-go {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 9px 14px;
  border-radius: var(--r-pill);
  background: var(--primary);
  color: #fff;
  font-size: 14px;
  flex: none;
}

/* ══ 果实弹窗 ══ */
/* 左上角返回键：跟页眉那颗同一套毛玻璃 */
.sheet-back {
  position: absolute;
  left: 12px;
  top: 12px;
  z-index: 5;
  width: 40px;
  height: 40px;
  border-radius: var(--r-pill);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--ink);
  background: rgba(255, 252, 244, 0.62);
  -webkit-backdrop-filter: blur(16px) saturate(1.7);
  backdrop-filter: blur(16px) saturate(1.7);
  border: 1px solid rgba(255, 255, 255, 0.5);
  box-shadow:
    0 6px 14px rgba(72, 66, 48, 0.08),
    0 1px 3px rgba(72, 66, 48, 0.05),
    inset 0 1px 2px rgba(255, 255, 255, 0.85);
}
/* 弹窗里的横向内边距只给这一层（scroll-view 不认横向 padding，外面套一层） */
.sheet-pad0 {
  width: 100%;
  box-sizing: border-box;
  padding: 0 16px 70px;
}
/* ① 大图：满宽出血（弹窗内），期别右上、计数左下 */
.fhero {
  position: relative;
  /* ⚠️ 负边距顶到弹窗两边 —— 大图出血是设计图的做法，跟下面的卡片形成层次 */
  margin: 0 -16px 0;
  height: 200px;
}
.fhero-img {
  width: 100%;
  height: 100%;
  display: block;
}
.fhero-stage,
.fhero-count {
  position: absolute;
  padding: 4px 10px;
  border-radius: var(--r-pill);
  font-size: 12px;
  color: #fff;
  background: rgba(0, 0, 0, 0.42);
}
.fhero-stage {
  right: 12px;
  top: 12px;
}
.fhero-count {
  left: 12px;
  bottom: 12px;
  font-variant-numeric: tabular-nums;
}
/* ② 果实卡：压在 hero 下沿 */
.fmain {
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--card);
  border-radius: 16px;
  /* ⚠️ 2026-10-15 用户："过于紧凑" —— 卡片内边距 12/14 → 16/18 */
  padding: 16px 18px;
  margin-top: -18px;
  position: relative;
  z-index: 1;
}
.fmain-ic {
  width: 46px;
  height: 46px;
  border-radius: var(--r-pill);
  background: var(--garnet-s);
  color: var(--garnet);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.fmain-b {
  flex: 1;
  min-width: 0;
}
.fmain-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.fmain-t {
  font-size: 19px;
  font-weight: 800;
  color: var(--ink);
}
.qbadge {
  font-size: 12px;
  padding: 3px 9px;
  border-radius: var(--r-pill);
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.fmain-m {
  font-size: 13px;
  color: var(--muted);
  flex: none;
}
/**
 * 暂时没有的数据（如"预计成熟"要等累积记录）。
 * ⚠️ 用弱化灰、不用警示黄：这是"还没到时候"，不是"出问题了" ——
 *    整页散着黄字会让界面看着像故障（用户反馈）。
 */
.na {
  color: var(--faint);
}

/* ③ 天气卡：左天气 右影响，中间一条竖线 */
.fwx {
  display: flex;
  background: var(--card);
  border-radius: 16px;
  padding: var(--card-pad-y);
  /* ⚠️ 区块之间 8 → 14：原来两块卡片几乎贴在一起 */
  margin-top: 14px;
}
.fwx-l {
  width: 108px;
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
}
.fwx-temp {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--ink);
}
.fwx-t {
  font-size: 30px;
  font-weight: 800;
  letter-spacing: -0.02em;
}
.fwx-sub {
  font-size: 13px;
  color: var(--muted);
}
.fwx-loc {
  font-size: 12px;
  color: var(--muted);
  margin-top: 6px;
  text-align: center;
}
.fwx-r {
  flex: 1;
  min-width: 0;
  border-left: 1px solid var(--line);
  padding-left: 12px;
}
.fwx-h {
  display: block;
  font-size: 15px;
  font-weight: 700;
  color: var(--ink);
  margin-bottom: 6px;
}
.fwx-line {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}
/* 圆点提示符：！= 要注意，i = 一般提示（照设计图的红色/绿色圆点） */
.fwx-dot {
  width: 16px;
  height: 16px;
  border-radius: var(--r-pill);
  font-size: 11px;
  font-weight: 700;
  line-height: 16px;
  text-align: center;
  flex: none;
  color: #fff;
}
.fwx-dot.warn {
  background: var(--garnet);
}
.fwx-dot.info {
  background: var(--primary);
}
.fwx-t2 {
  flex: 1;
  font-size: 13px;
  line-height: 1.5;
  color: var(--ink2);
}
.fwx-dot-na {
  font-size: 13px;
  color: var(--attn);
}
.fwx-risk {
  display: block;
  font-size: 13px;
  margin-top: 8px;
}
.lv-low { color: var(--primary); }
.lv-mid { color: var(--accent-ink); }
.lv-high { color: var(--garnet); }
.lv-unknown { color: var(--attn); }

/* ④ 区块标题行（照设计图：左边标题带首字下划线，右边一个动作） */
.fhead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  /* ⚠️ 标题上 14→20、下 8→12：标题贴着上一块、也贴着下面那张卡 */
  margin: 20px 0 12px;
}
.fh2 {
  font-size: 18px;
  font-weight: 700;
  color: var(--ink);
}
.fadd {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 12px;
  border-radius: var(--r-pill);
  background: var(--primary-soft);
  color: var(--primary-dark);
  font-size: 13px;
}
.fmore {
  font-size: 13px;
  color: var(--muted);
}
/* ⚠️ **浅底 + 细线分隔**，不是一张张卡片（用户明确要求） */
.fgrid {
  display: flex;
  background: var(--surface);
  border-radius: var(--r-btn);
  padding: 16px 0;
}
.fgrid-c {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}
/* 细线分隔：只给非第一格加左边框 */
.fgrid-c.sep {
  border-left: 1px solid var(--line);
}
.fgrid-ic {
  color: var(--primary);
}
.fgrid-t {
  font-size: 13px;
  color: var(--ink2);
}
.fgrid-s {
  font-size: 12px;
  color: var(--muted);
}

/* ⑤ 打药提醒：一行，细线隔开图标和文字 */
.fremind {
  display: flex;
  align-items: center;
  gap: 12px;
  background: var(--surface);
  border-radius: var(--r-btn);
  padding: 16px 18px;
}
.fremind-ic {
  width: 40px;
  height: 40px;
  border-radius: 12px;
  background: var(--primary-soft);
  color: var(--primary);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.fremind-b {
  flex: 1;
  min-width: 0;
}
.fremind-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.fremind-t {
  font-size: 15px;
  font-weight: 700;
  color: var(--ink);
}
.fremind-pill {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: var(--r-pill);
  background: var(--accent-soft);
  color: var(--attn);
}
.fremind-s {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-top: 3px;
}

/* ⑥ 生长记录：横向时间线，> 分隔 */
.ftl {
  width: 100%;
  white-space: nowrap;
}
.ftl-in {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.ftl-i {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: var(--surface);
  border-radius: 12px;
  padding: 8px 10px;
}
.ftl-ic {
  width: 30px;
  height: 30px;
  border-radius: var(--r-pill);
  background: var(--primary-soft);
  color: var(--primary);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.ftl-b {
  display: flex;
  flex-direction: column;
}
.ftl-s {
  font-size: 13px;
  color: var(--ink);
}
.ftl-d {
  font-size: 11px;
  color: var(--muted);
}
.ftl-arrow {
  color: var(--faint);
  font-size: 16px;
  flex: none;
}
.fna {
  display: block;
  font-size: 13px;
  color: var(--muted);
  padding: 8px 0;
}
.fnote {
  display: block;
  font-size: 12px;
  line-height: 1.5;
  color: var(--muted);
  margin-top: 8px;
}

/* ⑦ 小贴士 */
.ftips {
  display: flex;
  align-items: center;
  gap: 8px;
  background: var(--surface);
  border-radius: var(--r-btn);
  padding: 16px 18px;
  margin-top: 20px;
  color: var(--primary);
}
.ftips-t {
  flex: 1;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
}
.ftips-na {
  font-size: 13px;
}
.ftips-c {
  color: var(--faint);
}
.ftip {
  background: var(--card);
  border-radius: var(--r-btn);
  padding: 16px 18px;
  margin-top: 12px;
}
.ftip-t {
  display: block;
  font-size: 14px;
  line-height: 1.6;
  color: var(--ink);
}
.ftip-note {
  display: block;
  margin: 0 2px 8px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--faint);
}
.ftip-src {
  display: block;
  font-size: 12px;
  color: var(--muted);
  margin-top: 6px;
}

/* ⚠️ **强制打开 uni scroll-view 的滚动**。
   实测：`.uni-scroll-view` 的 clientHeight 805 > 父级 758，而且 `overflow-y: visible`
   —— uni 自带那层没生效，内容被外层 `.sheet { overflow: hidden }` 裁掉，
   用户反馈"没法往下滑动"。
   翻遍 CSS 都没找到原因，直接用 :deep 把滚动打开；同时钉住高度，
   不然它还会按内容撑到 805。 */
.sheet-b :deep(.uni-scroll-view) {
  height: 100%;
  overflow-y: auto !important;
  -webkit-overflow-scrolling: touch;
}
</style>
