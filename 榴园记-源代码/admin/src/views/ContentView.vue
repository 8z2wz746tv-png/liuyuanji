<script setup lang="ts">
/**
 * 内容管理主界面（农事建议）。
 *
 * ⚠️ **这个界面的重点不是"能编辑"，是"能拦住"** ——
 *    见 docs/后台管理系统清单.md §〇。所以：
 *    · 违规不在提交后才说，而是**边填边提示**（本地跑同一份守门）
 *    · 服务端还会再拦一次（绕过前端也拦得住）
 *    · 审定时**必须写谁签的字**，界面上不给默认值
 */
// 读：listContent() → GET /admin/content?kind=…，数据在 content_items 表。
// 写：createContent / updateContent（存草稿）、submitContent（待审定）、reviewContent（审定并给剂量）、deprecateContent（作废并指向替代条目）。
import { computed, nextTick, onMounted, ref, watch } from 'vue'

import {
  createContent,
  deprecateContent,
  listContent,
  reviewContent,
  submitContent,
  updateContent,
  type ContentRow,
  type ContentKind,
  type ContentPayload,
} from '../api'
import UnpublishedBar from '../components/UnpublishedBar.vue'
import { todayLocal } from '../composables'

/**
 * ⚠️ **守门规则从 `@shiliu/contracts` 来**（跟后端、跟发布打包**同一份**）。
 *    自己在前端再写一遍的话，改了后端忘了前端，就会出现
 *    "界面说没问题、提交后报错"—— 让人摸不着头脑。
 *
 *    ⚠️ 期别词表同理。这里原来手抄了一份，把萌芽写成了 `bud_break`
 *       （正确是 `bud_burst`）—— 存进去的建议挂在词表里没有的 id 上，
 *       在**任何期别都不显示**，而且不报错。
 */
import { lintAdvice, sourceHost } from '@shiliu/contracts'

import {
  ADVICE_KIND_IDS,
  ADVICE_KIND_LABELS,
  ADVICE_KIND_SHORT,
  SOURCE_TYPE_IDS,
  SOURCE_TYPE_LABELS,
  STAGE_OPTIONS,
  stageNames,
  stageText,
} from '../labels'

/**
 * ⚠️ **同一个界面服务三种内容**（建议 / 政策 / 资讯）。抄三份的话，
 *    守门提示、审定流程、抽屉这些都会漂 —— 而它们本来就该完全一样。
 *    差别只在**字段**：建议要期别/产区/类型，政策资讯要摘要/标签/日期。
 */
/**
 * 组件入参。
 * @param kind 这一屏管哪类内容；由 App.vue 从 nav.ts 的 CONTENT_KIND_OF 推出来传进来
 *   （advice / policy / article），同一个组件按它切换字段与按钮。
 * 切换 kind 时组件不会重建，所以下面有一个 watch 盯着它重新取数。
 */
const props = defineProps<{ kind: ContentKind }>()
const isAdvice = computed(() => props.kind === 'advice')
/** 三种内容在界面上的名字。⚠️ 不要在各处写死"建议"两个字 */
const NOUN: Record<ContentKind, string> = { advice: '建议', policy: '政策', article: '资讯' }

const items = ref<ContentRow[]>([])
const loading = ref(true)
const loadError = ref('')

/** 正在编辑的那条。`null` = 没在编辑 */
const editing = ref<ContentRow | null>(null)
const creating = ref(false)

const form = ref({
  title: '',
  body: '',
  /** ⚠️ 数组。端上按 `stages.includes(当前期别)` 取建议 —— **空数组等于这条永远不显示** */
  stages: [] as string[],
  region: 'xx',
  sourceRef: '',
  sourceDate: '',
  sourceType: 'manual' as string,
  /** ⚠️ 没给默认值：默认成「作业」会把一条预警标成作业，而端上靠它选图标。
   *  ⚠️ 显式 `as string`：ref 的字面量宽化会让这里推成 string，
   *     而 `row.advice_kind ?? ''` 在编辑已发布行时可能给 undefined → 发请求时类型对不上。 */
  adviceKind: '' as string,
  /* ── 政策 / 资讯专用 ── */
  summary: '',
  tag: '',
  publishedOn: '',
})

const toast = ref('')
const saving = ref(false)
/** 标题输入框，打开抽屉时把光标放进去 */
const titleInput = ref<HTMLInputElement | null>(null)

/**
 * ⚠️ **服务端拦下的形状问题**（标题空、太长…）。
 *
 *    本地守门查的是"内容合规"（剂量、来源），查不了长度这类形状 ——
 *    形状由 schema 管。分开显示是让人一眼看出**两条防线哪一条响了**：
 *    本地响了 = 内容问题，只有服务端响了 = 字段格式问题。
 */
const serverErrors = ref<string[]>([])


const STATUS_NAME: Record<ContentRow['status'], string> = {
  draft: '草稿',
  unreviewed: '待审定',
  expert_approved: '已审定',
  deprecated: '已作废',
}

/** 状态筛选。`all` 是默认那一档 */
const FILTERS = [
  { id: 'all', n: '全部' },
  { id: 'draft', n: '草稿' },
  { id: 'unreviewed', n: '待审定' },
  { id: 'expert_approved', n: '已审定' },
  { id: 'deprecated', n: '已作废' },
] as const
type FilterId = (typeof FILTERS)[number]['id']

/**
 * ⚠️ **筛选做在本地**：列表接口一次最多给 500 条，全在内存里。
 *    为了筛一下就去改接口（加 query 参数）会多一次往返，而数据本来就在手上。
 *    ⚠️ 但**不能说谎**：如果真到了 500 上限，要如实提示"只筛了前 500 条"。
 */
const q = ref('')
const statusFilter = ref<FilterId>('all')
const LIST_LIMIT = 500

// 搜索 + 状态筛选都在这里合流；关键字匹配标题、正文、来源、条目编号四列
const filtered = computed(() => {
  const kw = q.value.trim().toLowerCase()
  return items.value.filter((row) => {
    if (statusFilter.value !== 'all' && row.status !== statusFilter.value) return false
    if (kw === '') return true
    return (
      row.title.toLowerCase().includes(kw) ||
      row.body.toLowerCase().includes(kw) ||
      row.source_ref.toLowerCase().includes(kw) ||
      row.kb_id.toLowerCase().includes(kw)
    )
  })
})

/** 每一档有多少条。⚠️ 计数**不受搜索影响**（不然一点搜索其它档就全变 0，看着像数据没了） */
const counts = computed(() => {
  // ⚠️ 先只把**状态**那几档清零，`all` 单独赋值 ——
  //    原来写成"先给 all 赋值、再循环 FILTERS 清零"，而 FILTERS 里**含 all**，
  //    于是"全部"永远显示 0（实测，界面上看着像数据没加载）
  const c: Record<string, number> = {}
  for (const f of FILTERS) if (f.id !== 'all') c[f.id] = 0
  for (const row of items.value) c[row.status] = (c[row.status] ?? 0) + 1
  c.all = items.value.length
  return c
})

/**
 * 标题是不是正文的开头。
 *
 * ⚠️ 内置那 17 条的标题就是"正文前 20 字"（种子没编一个概括性标题 ——
 *    编了就等于替专家写标题）。列表里两行几乎一模一样，看着像渲染出了 bug。
 *    所以这类只显示标题那一行，完整正文挂在单元格的 `title` 上。
 */
/**
 * 标题是不是正文的开头（内置种子数据就是这样）。
 * @param row 来自 listContent 的一行
 * @returns true 时列表不再重复显示正文那行，完整正文挂在单元格 title 上
 */
function titleIsBodyHead(row: ContentRow): boolean {
  return row.body.startsWith(row.title)
}

/** 来源短写 + 日期。⚠️ 口径来自 `@shiliu/contracts`，不在这里再写一份正则 */
// 来源列：只显示域名/短写（完整值放 title）；日期列取 reviewed_at 的前 10 位
const srcShort = (ref: string): string => sourceHost(ref)
const dayOf = (iso: string | null): string => (iso === null ? '' : iso.slice(0, 10))
/**
 * ⚠️ **边填边跑守门**（本地，不发请求）。
 *
 *    这只是"提前告诉人哪里不对"，**不是安全边界** ——
 *    服务端还会用同一份规则再拦一次。所以这里算错也不影响安全，
 *    只会让人多试一次。
 *
 *    `dosage` 恒为 null：这个表单**根本填不了剂量**（剂量只在审定时给），
 *    所以规则②在这里永远不会响 —— 而它仍然在服务端拦着绕过前端的请求。
 */
const localErrors = computed(() => {
  // ⚠️ 只有农事建议跑那套规则：政策/资讯没有期别、剂量，拿它量会误报
  if (!isAdvice.value) return []
  if (!creating.value && editing.value === null) return []
  return lintAdvice([
    {
      id: '(这条)',
      text: form.value.body,
      // ⚠️ 编辑中的条目按**它当前的状态**判：已审定的改完会退回草稿，
      //    所以这里一律按 `unreviewed`（最严）算 —— 宁可多提示，不可漏提示
      reviewed: 'unreviewed',
      dosage: null,
      source: { ref: form.value.sourceRef, date: form.value.sourceDate },
    },
  ])
})

/** 本地守门有意见就**不让点保存** —— 服务端一样会拒，省一次往返 */
const blocked = computed(() => localErrors.value.length > 0)

/**
 * ⚠️ 必须 `clearTimeout`：快速连续操作时，上一条的定时器会把新提示提前清掉
 *    （共用 hook `useToast` 已经修过这个，这里当时漏了）。
 */
let toastTimer: ReturnType<typeof setTimeout> | null = null
/**
 * 抽屉/列表用的飘条。
 * @param msg 结果句，由各操作拼好传进来（失败时通常是 message + hint）
 * @sideEffect 6 秒后自动清空；重复调用会重置上一条的定时器
 */
function flash(msg: string): void {
  toast.value = msg
  if (toastTimer !== null) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toast.value = ''
    toastTimer = null
  }, 6000)
}

// 取列表：GET /admin/content?kind=<props.kind>。失败写进 loadError 显示在列表位置，
// 并保留旧数据（不清空），避免操作完页面闪白
async function reload(): Promise<void> {
  loading.value = true
  loadError.value = ''
  const r = await listContent(props.kind)
  loading.value = false
  if (!r.ok) {
    loadError.value = `${r.message}。${r.hint}`
    return
  }
  items.value = r.data.items
}

onMounted(reload)
// ⚠️ 模块之间切换时组件**不会被销毁**（同一个 ContentView 实例换了 kind），
//    所以得盯着 kind 重新拉一次，不然切过去还是上一个模块的列表
watch(() => props.kind, () => void reload())

/**
 * 打开抽屉后把光标放进标题。
 *
 * ⚠️ 原来这里是 `scrollIntoView`（当时编辑区在列表上方，点了「改」可能在视口外）。
 *    改成抽屉之后它**固定在那儿**，不需要滚 —— 该做的是把焦点放进去，
 *    这样打开就能直接打字，不用先点一下输入框。
 */
// 抽屉打开后把焦点放进标题输入框（抽屉位置固定，不需要滚动），等 DOM 更新一帧再 focus
async function focusTitle(): Promise<void> {
  await nextTick()
  titleInput.value?.focus()
}

/** 打开抽屉那一刻的表单快照：用来判断"有没有没保存的改动" */
let formSnapshot = ''

// 打开新建抽屉：清空 editing、重置表单（日期默认今天）、留快照，然后把光标放进标题
function startCreate(): void {
  creating.value = true
  editing.value = null
  serverErrors.value = []
  form.value = {
    title: '', body: '', stages: [], region: 'xx',
    sourceRef: '', sourceDate: '', sourceType: 'manual', adviceKind: '',
    summary: '', tag: '', publishedOn: today(),
  }
  formSnapshot = JSON.stringify(form.value)
  void focusTitle()
}

/**
 * 打开"改这一条"抽屉。
 * @param row 来自表格行（已审定/已作废的行不给这个按钮）；可空字段补成空串给 input
 * @sideEffect 改 creating/editing/form，并记快照给 isDirty() 判断
 */
function startEdit(row: ContentRow): void {
  creating.value = false
  editing.value = row
  serverErrors.value = []
  form.value = {
    title: row.title,
    body: row.body,
    stages: row.stages ?? [],
    region: row.region ?? '',
    sourceRef: row.source_ref,
    sourceDate: row.source_date,
    sourceType: row.source_type ?? 'manual',
    adviceKind: row.advice_kind ?? '',
    summary: row.summary ?? '',
    tag: row.tag ?? '',
    publishedOn: row.published_on ?? today(),
  }
  formSnapshot = JSON.stringify(form.value)
  void focusTitle()
}

/** 期别打勾/取消。⚠️ **至少留一个** —— 空数组在端上等于"这条永远不显示" */
/**
 * 期别多选：点一下加/去掉一个。
 * @param id 来自 STAGE_OPTIONS 的 s.id（与 @shiliu/contracts 期别词表同一份）
 * @sideEffect 改 form.stages；空数组在端上等于"永不显示"，保存前没有拦截靠提示语
 */
function toggleStage(id: string): void {
  const cur = form.value.stages
  form.value.stages = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]
}

/**
 * 抽屉里有没有"填了但没保存"的内容。
 * ⚠️ 政策/资讯正文能到 20000 字、rows=8 —— 不是"表单短"，点遮罩直接丢不合适。
 */
/**
 * 抽屉里有没有"填了但没保存"。
 * @returns true 时 cancel() 会先 confirm 一次
 */
function isDirty(): boolean {
  return formSnapshot !== '' && JSON.stringify(form.value) !== formSnapshot
}

// 关抽屉：填过又没存先问一句，然后清空 editing/creating 与服务端错误列表
function cancel(): void {
  if (isDirty() && !window.confirm('表单里还有没保存的改动，确定丢掉吗？')) return
  creating.value = false
  editing.value = null
  serverErrors.value = []
}

const today = todayLocal

/**
 * ⚠️ **只发这个 kind 用得上的字段**：建议不带摘要/标签（后端会拒），
 *    政策资讯不带期别（后端也会拒 —— 它们没有期别这回事）。
 *    两边都塞的话，服务端报的那句"期别不能留空"会让人莫名其妙，
 *    因为界面上根本没让他填。
 */
/**
 * 把表单拼成接口要的 ContentPayload。
 * @returns 只带这个 kind 用得上的字段：建议带 stages/region/adviceKind，
 *   政策资讯带 summary/tag/publishedOn —— 两边都塞会被后端 schema 拒
 */
function payload(): ContentPayload {
  /**
   * ⚠️ 两个分支形状不同：建议带 stages/region/adviceKind，政策资讯带 summary/tag/publishedOn。
   *    `ContentPayload` 把建议的字段设为必填，所以这里**显式收窄**（`as` 收窄到两个分支之一），
   *    而不是把类型改成全 optional —— 那会让"建议必须选期别"这个约束在类型上消失。
   */
  const base = {
    kind: props.kind,
    title: form.value.title.trim(),
    body: form.value.body.trim(),
    sourceRef: form.value.sourceRef.trim(),
    sourceDate: form.value.sourceDate.trim(),
    // ⚠️ 表单里是 string（select 绑定），发之前收窄到词表联合类型
    sourceType: form.value.sourceType === '' ? null : (form.value.sourceType as ContentPayload['sourceType']),
  }
  if (!isAdvice.value) {
    return {
      ...base,
      kind: props.kind,
      summary: form.value.summary.trim() === '' ? null : form.value.summary.trim(),
      tag: form.value.tag.trim() === '' ? null : form.value.tag.trim(),
      publishedOn: form.value.publishedOn.trim() === '' ? null : form.value.publishedOn.trim(),
    } as ContentPayload
  }
  return {
    ...base,
    kind: 'advice' as const,
    stages: form.value.stages,
    region: form.value.region.trim() === '' ? null : form.value.region.trim(),
    adviceKind: form.value.adviceKind === '' ? null : (form.value.adviceKind as NonNullable<ContentPayload['adviceKind']>),
  }
}

/**
 * 保存：creating 走新建，否则改当前 editing 那条。
 * @sideEffect 打 POST/PUT /admin/content；失败把 service 的 fieldErrors 全列出来，
 * 成功关抽屉 + 飘一句"状态是草稿"+ reload
 */
async function save(): Promise<void> {
  if (saving.value) return
  saving.value = true
  serverErrors.value = []
  const r = creating.value ? await createContent(payload()) : await updateContent(editing.value!.id, payload())
  saving.value = false
  if (!r.ok) {
    // ⚠️ 把**全部**问题一次列出来（守门会返回多条）——
    //    只显示第一条的话，要来回改好几轮
    serverErrors.value = r.fieldErrors ?? []
    flash(serverErrors.value.length > 0 ? '服务端拦下了，看编辑区上面' : `${r.message}。${r.hint}`)
    return
  }
  cancel()
  flash('存好了（状态是草稿，还要提交和审定）')
  await reload()
}

/**
 * 执行一个"改状态"类动作并统一处理结果。
 * @param fn 真正的写操作（submit/review/deprecate），绑在当前行上
 * @param okMsg 成功时飘的那句话
 * @sideEffect 成功才 reload；失败只飘 message+hint
 */
async function act(fn: () => Promise<{ ok: boolean; message?: string; hint?: string }>, okMsg: string): Promise<void> {
  const r = await fn()
  if (!r.ok) {
    flash(`${r.message ?? '出错了'}${r.hint ? '。' + r.hint : ''}`)
    return
  }
  flash(okMsg)
  await reload()
}

/**
 * ⚠️ 审定必须写谁签的字。用一个 prompt 问出来，**不给默认值**。
 *
 *    剂量也在这问：**只有审定人能给出剂量**（数据库约束是
 *    "剂量非空 ⇒ 必须已审定"，而新建/修改一律落草稿）。
 *    问到留空就是"这条没有剂量"，写进正文里是不行的（守门规则①）。
 */
/**
 * 审定一条：弹两次 prompt 要审定人和单位（都不给默认值），建议类再多问一次剂量。
 * @param row 来自表格里点「审定」的那一行（只有 unreviewed 才有这个按钮）
 * @sideEffect 打 POST /admin/content/:id/review，成功后 reload
 */
async function doReview(row: ContentRow): Promise<void> {
  const name = window.prompt(`这条${NOUN[props.kind]}是谁审定的？（要写真实姓名，出事要能追到人）`)
  if (name === null) return
  if (name.trim() === '') {
    flash('审定人不能留空')
    return
  }
  const org = window.prompt('审定人是哪个单位的？（发出去的包要带这个，出事才追得到人）')
  if (org === null) return
  if (org.trim() === '') {
    flash('审定人单位不能留空')
    return
  }
  /**
   * ⚠️ **政策和资讯没有"剂量"这一栏**（数据库那条 `content_items_advice_only_ck`
   *    就是这么规定的：非建议类不许有 dosage）。
   *    原来这里不分内容类型一律弹剂量框 —— 用户在政策上填了东西，
   *    服务端就撞 CONSTRAINT → 500「服务端出错了」，而真正的原因是"这东西不该有剂量"。
   */
  let dosageText = ''
  if (isAdvice.value) {
    const asked = window.prompt('这条有剂量吗？（没有就留空。⚠️ 剂量不能写进正文，只能填在这里）', '')
    if (asked === null) return
    dosageText = asked.trim()
  }
  const by = `${name.trim()}（${org.trim()}）`
  await act(
    () => reviewContent(row.id, name.trim(), org.trim(), dosageText === '' ? undefined : dosageText),
    dosageText === '' ? `已审定为「${by}」` : `已审定为「${by}」，剂量「${dosageText}」`
  )
}

/** ⚠️ 作废必须指路。列出其它条目让人选 */
/**
 * 作废：选一条"替代条目"。
 *
 * ⚠️ 原先是 `window.prompt` 里列一串带序号的标题 —— prompt 不能滚动、
 *    靠数序号，条目一多就没法用（还容易被当成"输入框"填错东西）。
 *    改成页面内的抽屉式选择：标题可滚动、点谁选谁。
 */
const deprecating = ref<ContentRow | null>(null)

/**
 * 点「作废」：先看有没有可指的替代条目，有就打开选择抽屉。
 * @param row 来自表格行；一条替代都没有时直接飘提示，不打开抽屉
 * @sideEffect 改 deprecating（控制抽屉显隐）
 */
function doDeprecate(row: ContentRow): void {
  const others = items.value.filter((x) => x.id !== row.id && x.status !== 'deprecated')
  if (others.length === 0) {
    flash('没有别的条目可以指 —— 先建一条替代的')
    return
  }
  deprecating.value = row
}

/**
 * 在抽屉里选定替代条目后确认作废。
 * @param target 被选中的那条（从 items 里点出来的），它的 id 会写进 superseded_by
 * @sideEffect 打 POST /admin/content/:id/deprecate，成功后 reload
 */
async function confirmDeprecate(target: ContentRow): Promise<void> {
  const row = deprecating.value
  if (row === null) return
  deprecating.value = null
  await act(() => deprecateContent(row.id, target.id), `已作废，指向「${target.title}」`)
}
</script>

<template>
  <!-- ⚠️ 标题和那句说明由**外壳**统一渲染（模块表是唯一出处），这里不再重复一遍 -->
  <UnpublishedBar />

  <div class="bar">
    <span class="cnt">{{ items.length }} 条</span>
    <button class="primary" @click="startCreate">新建一条{{ NOUN[props.kind] }}</button>
  </div>

  <!-- ⚠️ toast 用**固定定位**：原来它插在文档流里，出现时把整页往下顶一截，
       点完保存页面会跳一下。固定定位不动布局 -->
  <Transition name="pop">
    <p v-if="toast" class="toast">{{ toast }}</p>
  </Transition>

  <!-- 编辑区：**抽屉**。
       ⚠️ 原来是内联在列表上方的：一个表单 740px 高，一打开列表和发布面板全被推到
          下面去了，而且列表自己还有滚动条 —— 两块滚动叠在一起很难用。
          抽屉固定住，列表和发布面板原地不动。
       ⚠️ 点遮罩 = 取消（等于丢弃）。表单短，而且有显式的「取消」按钮，
          所以不额外加二次确认。 -->
  <!-- 作废：选替代条目（可滚动、点选） -->
  <Transition name="drawer">
    <div v-if="deprecating !== null" class="drawer">
      <div class="scrim" @click="deprecating = null" />
      <section class="edit">
        <h2>作废「{{ deprecating.title.slice(0, 16) }}…」，农户以后看哪一条？</h2>
        <div class="pick-list">
          <button
            v-for="x in items.filter((y) => y.id !== deprecating!.id && y.status !== 'deprecated')"
            :key="x.id"
            class="pick-item"
            @click="confirmDeprecate(x)"
          >
            {{ x.title }}
          </button>
        </div>
        <div class="acts">
          <button @click="deprecating = null">取消</button>
        </div>
      </section>
    </div>
  </Transition>

  <Transition name="drawer">
    <div v-if="creating || editing !== null" class="drawer">
      <div class="scrim" @click="cancel" />
      <section class="edit">
      <h2>{{ creating ? '新建一条建议' : '改这一条' }}</h2>

        <!-- 表单主体：标题/正文 + 建议专属（类型/期别/产区）或政策资讯专属（摘要/标签/日期） -->
      <div class="grid">
        <label class="full">
          <span>标题<em>必填</em></span>
          <input ref="titleInput" v-model="form.title" placeholder="例如：膨大期怎么控水" />
        </label>

        <label class="full">
          <span v-if="isAdvice">正文（一句话讲清该干什么）<em>必填</em></span>
          <span v-else>正文<em>必填。换行分段，手机上按段显示</em></span>
          <textarea
            v-model="form.body"
            :rows="isAdvice ? 3 : 8"
            :placeholder="isAdvice ? '土表发白了再浇，别大水漫灌。' : '一段一行。空行和换行都会分段。'"
          />
        </label>

        <!-- ⚠️ 下面这四块**只有农事建议**才有：政策/资讯没有期别、产区、建议类型，
             也没有剂量那回事。用 v-if 而不是隐藏，免得录政策时白填一堆用不上的 -->
        <label v-if="isAdvice">
          <span>建议类型<em>必填</em></span>
          <select v-model="form.adviceKind">
            <option value="">（选一个）</option>
            <option v-for="k in ADVICE_KIND_IDS" :key="k" :value="k">{{ ADVICE_KIND_LABELS[k] }}</option>
          </select>
        </label>
        <label>
          <span>来源类型<em>必填</em></span>
          <select v-model="form.sourceType">
            <option v-for="t in SOURCE_TYPE_IDS" :key="t" :value="t">{{ SOURCE_TYPE_LABELS[t] }}</option>
          </select>
        </label>

        <div v-if="isAdvice" class="full">
          <span class="lbl">期别<em>必填，可以多选</em></span>
          <div class="picks">
            <button
              v-for="s in STAGE_OPTIONS"
              :key="s.id"
              type="button"
              class="pick"
              :class="{ on: form.stages.includes(s.id) }"
              :title="s.full"
              @click="toggleStage(s.id)"
            >
              {{ s.short }}
            </button>
          </div>
        </div>

        <label v-if="isAdvice">
          <span>产区<em>必填</em></span>
          <input v-model="form.region" placeholder="xx" />
        </label>
        <!-- 政策 / 资讯：摘要（列表上显示的那一句）、标签、文件日期 -->
        <label v-if="!isAdvice" class="full">
          <span>摘要（列表上显示的那一句）<em>必填</em></span>
          <input v-model="form.summary" maxlength="200" placeholder="一句话说清这条讲什么" />
        </label>
        <label v-if="!isAdvice">
          <span>标签</span>
          <input v-model="form.tag" maxlength="20" placeholder="政策解读 / 种植技巧 / 市场动态" />
        </label>
        <label v-if="!isAdvice">
          <span>文件日期<em>必填</em></span>
          <input v-model="form.publishedOn" type="date" />
        </label>
        <label>
          <span>来源（要指得到）<em>必填</em></span>
          <input v-model="form.sourceRef" placeholder="《xx石榴栽培手册》2023 版 p42" />
        </label>
        <label>
          <span>来源日期<em>必填</em></span>
          <input v-model="form.sourceDate" type="date" />
        </label>
      </div>

      <p v-if="isAdvice" class="hint">
        剂量不在这里填 —— <strong>只有审定人能给出剂量</strong>。正文里写浓度一律发不出去。
      </p>

      <!-- ⚠️ 边填边提示：本地跑**同一份**守门 -->
      <div v-if="localErrors.length > 0" class="gate">
        <div class="gate-t">这样发不出去：</div>
        <ul>
          <li v-for="e in localErrors" :key="e">{{ e }}</li>
        </ul>
        <div class="gate-h">上面每一条都是硬规则（来源要指得到、正文不许有剂量…）</div>
      </div>

      <!-- ⚠️ 服务端拦下的（本地守门覆盖不到的形状问题）。分开显示是为了
           一眼看出**是哪一条防线响的** —— 只有这条响，说明内容合规、格式不对 -->
      <div v-if="serverErrors.length > 0" class="srv">
        <div class="gate-t">服务端没通过：</div>
        <ul>
          <li v-for="e in serverErrors" :key="e">{{ e }}</li>
        </ul>
        <div class="gate-h">这些是字段格式问题（必填、长度），改完再存一次</div>
      </div>

      <div class="acts">
        <button class="primary" :disabled="saving || blocked" @click="save">{{ saving ? '保存中…' : '保存' }}</button>
        <button @click="cancel">取消</button>
        <span v-if="blocked" class="acts-h">上面那几条改完才能存</span>
      </div>
      </section>
    </div>
  </Transition>

  <!-- 工具栏：搜索 + 状态分档。⚠️ 19 条时靠滚动还能忍，500 条时不行 -->
  <div class="bar enter">
    <div class="search">
      <svg class="mag" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="6.8" cy="6.8" r="4.3" />
        <path d="M10.1 10.1 14 14" />
      </svg>
      <input v-model="q" placeholder="搜标题、正文、来源" aria-label="搜索内容" />
      <button v-if="q !== ''" class="clr" title="清除搜索" @click="q = ''">✕</button>
    </div>

    <div class="seg" role="group" aria-label="按状态筛选">
      <button
        v-for="f in FILTERS"
        :key="f.id"
        class="seg-b"
        :class="{ on: statusFilter === f.id }"
        @click="statusFilter = f.id"
      >
        {{ f.n }}<span class="n">{{ counts[f.id] ?? 0 }}</span>
      </button>
    </div>
  </div>

  <!-- 列表区：加载中 / 出错 / 空 / 筛选后为空 / 表格 五态；表格自己滚，页头不跟着走 -->
  <section class="list">
    <p v-if="loading" class="muted">读取中…</p>
    <p v-else-if="loadError" class="err">{{ loadError }}</p>
    <p v-else-if="items.length === 0" class="muted">还没有内容。点右上角「新建一条」。</p>
    <p v-else-if="filtered.length === 0" class="muted">这个条件下没有内容。换个筛选或清掉搜索。</p>

    <template v-else>
      <!-- ⚠️ 表格**自己滚**（高度封顶）而不是让整页滚 2900px：
           表头能吸顶、工具栏和发布面板不会跑到好几屏之外，鼠标滚轮也不会把页面带飞 -->
      <div class="wrap">
        <!-- ⚠️ `class="ct"`（content table）：页面上还有一张发布记录表，
             选择器写 `tbody tr` 会把两张表的行混在一起 —— 用 `tr.innerText.includes(标题)`
             找行时，发布说明里正好含标题就会找错行（实测踩到过） -->
        <table class="ct">
          <colgroup>
            <!-- ⚠️ 固定列宽（`table-layout: fixed`）：不固定的话"来源"那种长内容
                 会把列撑开，别的列被挤成竖排（实测："待审定"被拆成三行） -->
            <col style="width: 300px" />
            <col style="width: 70px" />
            <col style="width: 118px" />
            <col style="width: 84px" />
            <col style="width: 124px" />
            <col style="width: 140px" />
            <col style="width: 138px" />
            <col style="width: 172px" />
          </colgroup>
          <thead>
            <tr>
              <th>标题</th>
              <th>{{ isAdvice ? '类型' : '标签' }}</th>
              <th>{{ isAdvice ? '期别' : '文件日期' }}</th>
              <th>状态</th>
              <th>审定人</th>
              <th>{{ isAdvice ? '剂量' : '摘要' }}</th>
              <th>来源</th>
              <th class="op">操作</th>
            </tr>
          </thead>
          <tbody>
            <!-- ⚠️ 逐行入场。**行号用 `--i` 传给 CSS**，不在这里拼 "40ms" ——
                 时长是令牌（`--dur-stagger`），在组件里写死数字的话改节奏要翻遍所有列表。
                 ⚠️ 封顶到 8：20 行时最后一行要等 800ms 才出现，而那时用户早就看完了 -->
            <tr v-for="(row, i) in filtered" :key="row.id" :style="{ '--i': Math.min(i, 8) }">
              <td :title="row.body">
                <div class="t">{{ row.title }}</div>
                <div v-if="!titleIsBodyHead(row)" class="b">{{ isAdvice ? row.body : (row.summary ?? row.body) }}</div>
              </td>
              <td class="nowrap">
                {{ isAdvice ? (row.advice_kind ? ADVICE_KIND_SHORT[row.advice_kind] : '—') : (row.tag ?? '—') }}
              </td>
              <td class="nowrap stg" :title="isAdvice ? stageNames(row.stages) : (row.published_on ?? '')">
                {{ isAdvice ? stageText(row.stages) : (row.published_on ?? '—') }}
              </td>
              <td>
                <span class="st" :class="row.status">{{ STATUS_NAME[row.status] }}</span>
                <div v-if="row.superseded_by" class="sup">已指向替代条目</div>
              </td>
              <td>
                <div class="rv">{{ row.review ?? '—' }}</div>
                <div v-if="row.review_org" class="ro">{{ row.review_org }}</div>
                <div v-else-if="row.status === 'expert_approved'" class="ro warn">缺单位</div>
              </td>
              <!-- ⚠️ 剂量是**最敏感的那一栏**，允许折两行也不要截断成「0.3% 磷酸…」 -->
              <!-- ⚠️ 截断必须放在**内层 div**：把 `display:-webkit-box` 直接加到 `<td>` 上，
                   它就不再是 table-cell，行高也不再被拉齐 → 这一格的底边框比同行矮一截，
                   整张表看起来"断层"（用户截图指出）。 -->
              <td v-if="isAdvice" class="dose" :title="row.dosage ?? ''">
                <div class="clamp2">{{ row.dosage ?? '—' }}</div>
              </td>
              <!-- 政策/资讯这一栏放摘要（列表上没地方展开全文）
                   ⚠️ 截断放内层 `.clamp2`：`-webkit-box` 加在 td 上会让它不再是
                   table-cell，行高拉不齐 → 底边框错位（"断层"）。 -->
              <td v-else class="sum" :title="row.summary ?? ''">
                <div class="clamp2">{{ row.summary ?? '—' }}</div>
              </td>
              <!-- ⚠️ 来源只显示**域名/短写**，完整值放 title。
                   展开整条 URL 的话一条就占 5 行 —— 19 条撑出 2900px 的滚动（实测） -->
              <td class="src nowrap" :title="row.source_ref">
                {{ srcShort(row.source_ref) }}
                <span class="day">{{ dayOf(row.reviewed_at) }}</span>
              </td>
              <td class="op">
                <div class="op-in">
                <!-- ⚠️ 已作废的不给「改」：改完落回草稿会撞"作废必须指向替代条目"的 CHECK，
                     点了保存必失败（实测死路）。要改就新建一条。 -->
                <button v-if="row.status !== 'expert_approved' && row.status !== 'deprecated'" class="mini" @click="startEdit(row)">改</button>
                <button v-if="row.status === 'draft'" class="mini" @click="act(() => submitContent(row.id), '已提交，等审定')">
                  提交审定
                </button>
                <button v-if="row.status === 'unreviewed'" class="mini ok" @click="doReview(row)">审定</button>
                <button v-if="row.status !== 'deprecated'" class="mini warn" @click="doDeprecate(row)">作废</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- ⚠️ 到上限要**如实说**：不能说"共 19 条"然后就只让筛这 19 条 -->
      <p v-if="items.length >= LIST_LIMIT" class="more">
        只显示最近 {{ LIST_LIMIT }} 条 —— 搜索和筛选都只作用在这些里面
      </p>
    </template>
  </section>

  <!-- ⚠️ 发布单独一块：它是另一个进程（worker）干的，语义是"排队"不是"立刻生效" -->
</template>

<style scoped>
.pick-list {
  max-height: 52vh;
  overflow-y: auto;
  margin: 6px 0 4px;
}
.pick-item {
  display: block;
  width: 100%;
  text-align: left;
  margin-bottom: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--line2);
  background: var(--card);
  font-size: 14px;
  cursor: pointer;
}
.pick-item:hover {
  border-color: var(--primary);
}

  /* ── 页头 ──
     ⚠️ 原来是 `position: absolute` 把按钮钉在右上角：副标题一长就压上去，
        而且窄屏必撞。改成 flex 一行，谁也不压谁 */
  .hd {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 24px;
    margin-bottom: 16px;
  }
  h1 {
    display: flex;
    align-items: baseline;
    gap: 10px;
    margin: 0 0 4px;
    font-size: 20px;
  }
  .cnt {
    font-size: 13px;
    font-weight: 400;
    color: var(--ink2);
  }
  .hd-sub {
    max-width: 660px;
    margin: 0;
    font-size: 13px;
    color: var(--ink2);
  }
  .primary {
    flex: none;
    padding: 9px 18px;
    border: 0;
    border-radius: 8px;
    background: var(--primary);
    color: #fff;
    font-weight: 600;
  }
  .primary:hover:not(:disabled) {
    background: var(--primary-dark);
  }

  /* ── toast：固定定位，不顶布局 ── */
  .toast {
    position: fixed;
    top: 18px;
    left: 50%;
    z-index: 50;
    max-width: 620px;
    margin: 0;
    padding: 10px 16px;
    background: var(--primary-dark);
    color: #fff;
    border-radius: 8px;
    box-shadow: 0 6px 20px rgb(0 0 0 / 18%);
    font-size: 13px;
    transform: translateX(-50%);
  }

  /* ── 编辑区：右侧抽屉 ──
     ⚠️ 抽屉比内联表单更省地方：它是**浮层**，列表和发布面板原地不动，
        页面高度也不会因为打开表单而变化（内联那版一开就 740px，下面全被推走） */
  .drawer {
    position: fixed;
    inset: 0;
    z-index: 40;
  }
  .scrim {
    position: absolute;
    inset: 0;
    background: rgb(22 32 26 / 32%);
  }
  .edit {
    position: absolute;
    top: 0;
    right: 0;
    width: min(560px, 92vw);
    height: 100%;
    overflow-y: auto;
    padding: 20px 22px 0;
    background: var(--card);
    border-left: 1px solid var(--line);
    box-shadow: -10px 0 34px rgb(0 0 0 / 14%);
  }
  .edit h2 {
    margin: 0 0 16px;
    font-size: 16px;
  }
  /* 抽屉里两列就够：560px 排三列，下拉框会窄到看不清选项 */
  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px 14px;
  }
  .full {
    grid-column: 1 / -1;
  }
  label span,
  .lbl {
    display: block;
    margin-bottom: 4px;
    font-size: 12px;
    color: var(--ink2);
  }
  label em,
  .lbl em {
    margin-left: 6px;
    font-style: normal;
    color: var(--garnet);
  }
  /* ⚠️ 期别是**多选**：一条建议真的会跨期（内置 17 条里有 3 条挂两个期别），
     下拉单选存不下，硬发会掉一个期别 */
  .picks {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .pick {
    padding: 5px 12px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: #fff;
    font-size: 12px;
    color: var(--ink2);
  }
  .pick:hover {
    border-color: var(--primary);
    color: var(--primary-dark);
  }
  .pick.on {
    border-color: var(--primary);
    background: var(--primary-soft);
    color: var(--primary-dark);
    font-weight: 600;
  }
  .hint {
    margin: 12px 0 0;
    font-size: 12px;
    color: var(--ink2);
  }
  input,
  select,
  textarea {
    width: 100%;
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: #fff;
    transition: border-color var(--dur-state) var(--ease), box-shadow var(--dur-state) var(--ease);
  }
  input:focus,
  select:focus,
  textarea:focus {
    outline: none;
    border-color: var(--primary);
    box-shadow: 0 0 0 3px var(--primary-soft);
  }
  /* ⚠️ 守门提示用 `--attn`（跟主应用同一个口径），**不用红色** ——
     红色留给"出错了"，而这是"还差一点，改改就行" */
  .gate,
  .srv {
    margin-top: 14px;
    padding: 11px 13px;
    border-left: 3px solid var(--attn);
    border-radius: 6px;
    background: #fdf8ee;
    color: var(--attn);
  }
  /* ⚠️ 服务端拦下的用**红**，跟本地守门的黄区分开：
     黄色 = "还差一点"，红色 = "服务端已经拒了" */
  .srv {
    border-left-color: var(--garnet);
    background: #fdf2f4;
    color: var(--garnet);
  }
  .gate-t {
    font-weight: 600;
  }
  .gate ul,
  .srv ul {
    margin: 6px 0 0;
    padding-left: 20px;
    font-size: 13px;
  }
  .gate-h {
    margin-top: 6px;
    font-size: 12px;
    opacity: 0.85;
  }
  /* ⚠️ 按钮**吸在抽屉底部**：表单长了要滚着找保存键，那种体验很糟 */
  .acts {
    position: sticky;
    bottom: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 18px -22px 0;
    padding: 14px 22px;
    background: var(--card);
    border-top: 1px solid var(--line);
  }
  .acts-h {
    font-size: 12px;
    color: var(--attn);
  }
  .acts button {
    padding: 9px 18px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: #fff;
  }
  .acts .primary {
    border: 0;
    background: var(--primary);
    color: #fff;
  }
  .acts .primary:disabled {
    background: var(--line);
    color: var(--ink2);
  }

  /* ── 工具栏 ── */
  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 12px;
  }
  .search {
    position: relative;
    display: flex;
    align-items: center;
    width: 300px;
  }
  .mag {
    position: absolute;
    left: 10px;
    width: 15px;
    height: 15px;
    fill: none;
    stroke: var(--ink2);
    stroke-width: 1.6;
    stroke-linecap: round;
    pointer-events: none;
  }
  .search input {
    padding: 8px 30px 8px 31px;
    font-size: 13px;
  }
  .clr {
    position: absolute;
    right: 6px;
    padding: 2px 6px;
    border: 0;
    background: none;
    color: var(--ink2);
    font-size: 12px;
  }
  .seg {
    display: flex;
    gap: 2px;
    padding: 3px;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 9px;
  }
  .seg-b {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 5px 11px;
    border: 0;
    border-radius: 7px;
    background: none;
    color: var(--ink2);
    font-size: 13px;
  }
  .seg-b:hover {
    color: var(--ink);
    background: var(--bg);
  }
  .seg-b.on {
    background: var(--primary-soft);
    color: var(--primary-dark);
    font-weight: 600;
  }
  .n {
    font-size: 11px;
    opacity: 0.7;
    font-variant-numeric: tabular-nums;
  }

  /* ── 表格 ── */
  .wrap {
    /* ⚠️ 高度封顶：整页滚 2900px 的话，表头会滚没、工具栏和发布面板跑到好几屏之外 */
    max-height: min(58vh, 640px);
    overflow: auto;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: var(--radius);
  }
  table {
    width: 100%;
    /* ⚠️ fixed：列宽由 colgroup 定，内容再长也不撑列（不然别的列会被挤成竖排） */
    table-layout: fixed;
    border-collapse: separate;
    border-spacing: 0;
  }
  th,
  td {
    padding: 9px 12px;
    text-align: left;
    vertical-align: top;
    border-bottom: 1px solid var(--line);
    font-size: 13px;
  }
  th {
    /* ⚠️ 吸顶表头：滚到第 15 条还知道哪列是什么 */
    position: sticky;
    top: 0;
    z-index: 1;
    font-weight: 600;
    color: var(--ink2);
    background: #eef1ec;
    border-bottom: 1px solid var(--line);
  }
  tbody tr {
    animation: rise var(--dur-enter) var(--ease) both;
    /* 行号由组件通过 `--i` 传进来；节奏取令牌，不写死 40ms */
    animation-delay: calc(var(--i, 0) * var(--dur-stagger));
    transition: background var(--dur-tap) var(--ease);
  }
  /* 悬停高亮：8 列一眼扫过去容易串行 */
  tbody tr:hover {
    background: #fafbf8;
  }
  tbody tr:last-child td {
    border-bottom: 0;
  }
  .nowrap {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .t {
    font-weight: 600;
  }
  /* 正文最多两行。⚠️ 不夹的话一条长正文能把行撑到 5 行高 */
  /* 摘要格：文字规格跟正文小一号，截断交给内层 clamp2 */
  .sum {
    color: var(--ink2);
    font-size: 12px;
  }
  .b {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
    margin-top: 2px;
    color: var(--ink2);
    font-size: 12px;
    line-height: 1.5;
  }
  .rv {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ro {
    margin-top: 1px;
    font-size: 11px;
    color: var(--ink2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ro.warn {
    color: var(--garnet);
  }
  .src {
    color: var(--ink2);
    font-size: 12px;
  }
  .dose {
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  /**
   * 两行截断。
   * ⚠️ 必须放在 td 的**内层元素**上：`-webkit-box` 一旦加在 `<td>` 上，
   *    该格就不再按表格行高拉伸，底边框会跟同行错开（"表项断层"）。
   */
  .clamp2 {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
  }
  /* 期别小一号：`坐果、膨大 +2` 在 13px 下正好超出列宽被截成「…」 */
  .stg {
    font-size: 12px;
  }
  .day {
    display: block;
    font-size: 11px;
    opacity: 0.75;
  }
  .sup {
    margin-top: 2px;
    font-size: 11px;
    color: var(--ink2);
  }
  .st {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    /* ⚠️ 不换行：「待审定」被拆成竖排是列宽被挤的直接后果 */
    white-space: nowrap;
    font-size: 12px;
    background: var(--bg);
    color: var(--ink2);
  }
  .st.expert_approved {
    background: var(--primary-soft);
    color: var(--primary-dark);
  }
  .st.unreviewed {
    background: #fdf8ee;
    color: var(--attn);
  }
  .st.deprecated {
    text-decoration: line-through;
    opacity: 0.7;
  }
  th.op,
  td.op {
    text-align: right;
  }
  td.op {
    /* ⚠️ 不能在这里用 flex：td 变成 flex 容器就不是 table-cell 了，
       行高拉不齐 → 底边框错位（"断层"）。flex 放内层。 */
    white-space: nowrap;
  }
  .op-in {
    display: flex;
    gap: 4px;
    justify-content: flex-end;
    align-items: flex-start;
  }
  .mini {
    padding: 3px 8px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: #fff;
    font-size: 12px;
    color: var(--ink2);
  }
  .mini:hover {
    border-color: var(--primary);
    color: var(--primary-dark);
  }
  .mini.ok {
    border-color: var(--primary);
    color: var(--primary);
  }
  .mini.warn {
    border-color: #e3cfa8;
    color: var(--attn);
  }
  .more {
    margin: 8px 2px 0;
    font-size: 12px;
    color: var(--ink2);
  }
  .muted {
    color: var(--ink2);
  }
  .err {
    padding: 10px 12px;
    color: var(--garnet);
    background: #fdf2f4;
    border-radius: 8px;
  }

  /* ── 进出场 ──
     ⚠️ 只动 opacity / transform：动 height/margin 会重排，列表一长就掉帧 */
  .pop-enter-active,
  .pop-leave-active {
    transition: opacity var(--dur-state) var(--ease), transform var(--dur-state) var(--ease);
  }
  .pop-enter-from,
  .pop-leave-to {
    opacity: 0;
    transform: translateX(-50%) translateY(-8px);
  }
  /* 抽屉：遮罩淡入 + 面板从右边滑进来。
     ⚠️ 只动 opacity/transform —— 动 width/right 会逐帧重排 */
  .drawer-enter-active,
  .drawer-leave-active {
    transition: opacity var(--dur-panel) var(--ease);
  }
  .drawer-enter-active .edit,
  .drawer-leave-active .edit {
    transition: transform var(--dur-panel) var(--ease);
  }
  .drawer-enter-from,
  .drawer-leave-to {
    opacity: 0;
  }
  .drawer-enter-from .edit,
  .drawer-leave-to .edit {
    transform: translateX(28px);
  }
</style>
