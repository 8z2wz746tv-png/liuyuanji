<script setup lang="ts">
/**
 * 【演示功能① · 拍照识别】 结果页。三个分支：拒答 / 判定成功（期别 + 逐果清单 + 当期建议）/ 人工兜底
 * （农户自己选期别，**必须留痕**，不许伪装成识别结果）。
 *
 * 一株树上有多个果、状态各不相同，所以近景结论是"图上 6 个果，逐个如下"。
 * ⚠️ 拒答**不用红色**：拒答是正确答案，红色等于说农户做错了；红色只留给程序故障。
 */
import { computed, ref } from 'vue'
import { onLoad } from '@dcloudio/uni-app'
import AppBar from '@/components/AppBar.vue'
import Icon from '@/components/Icon.vue'
import { adviceIcon } from '@/components/adviceIcon'
import FruitMap from '@/components/FruitMap.vue'
import StagePill from '@/components/StagePill.vue'
import SeasonRibbon from '@/components/SeasonRibbon.vue'
import { stageTone } from '@/components/stageTone'
import { store, conditions, currentScope, currentBlock, addShot, setCurrentTree } from '@/store'
// ⚠️ 农事的**写操作**在单独一个文件里（`store/operation-actions.ts`）——
//    它负责"先写后端、成功了再改内存"。`store/index.ts` 里那个
//    `addOperation` 只改内存，接后端之后**页面不该直接调它**。
import { saveOperation } from '@/store/operation-actions'
import { STAGES, stageName, shotForStage } from '@/domain/stages'
import type { StageId } from '@/domain/stages'
import { weatherRisks, adviceView, adviceForDiseases, adviceForRisks, adviceEmptyReason } from '@/domain/rules'
import { canRenderDosage, isUnreviewed, sourceHost, type Advice } from '@/domain/advice'
import { FAILURE_COPY, isKnownErrorCode, type IdentifyErrorCode } from '@/domain/errors'
import { DEFECT_NAME, hasDefects, defectsLabel, POS_NAME, summarize } from '@/domain/fruits'

/** 页面打开那一刻的时间。算「几天前拍的」用它，渲染中反复取 Date.now() 会让文案自己跳 */
const now = Date.now()
const shotId = ref<string | null>(null)
const failCode = ref<IdentifyErrorCode | null>(null)
const picking = ref(false)
/**
 * 两个建议区块的展开状态。
 *
 * ⚠️ 收起 ≠ 全部隐藏：收起时**先露 2 条**，要看得接着点"展开全部"。
 *    原来做成 v-if 整块消失，用户看不出这区块里还有内容。
 */
const diseaseOpen = ref(false)
const adviceOpen = ref(false)
/** 收起时露几条 */
const ADVICE_PREVIEW = 2

/**
 * 入口参数（都由拍照页 navigateTo 带过来，没有其它入口）：
 * · shotId —— 这次记录在 store 里的 id，用来找 shot / scan
 * · code   —— 拒答或故障时带的错误码，只认 domain/errors 登记过的
 * 两个都没有（参数丢了）就会落到模板最后那张兜底卡。
 */
onLoad((q) => {
  const query = (q ?? {}) as Record<string, string>
  if (query.shotId) shotId.value = query.shotId
  // 错误码走白名单：URL 被手改成陌生值时宁可当「没拿到结果」，也不显空白卡片
  if (query.code && isKnownErrorCode(query.code)) failCode.value = query.code
})

const shot = computed(() => store.shots.find((s) => s.id === shotId.value) ?? null)
const fail = computed(() => (failCode.value ? FAILURE_COPY[failCode.value] : null))
/** 程序故障和拒答分开配色：前者是 bug，后者是正确答案 */
const isFault = computed(() => failCode.value === 'INFERENCE_FAILED')
const scan = computed(() => {
  const s = shot.value
  if (!s) return null
  return store.scans.find((x) => x.shotId === s.id) ?? null
})
const summary = computed(() => (scan.value ? summarize(scan.value.fruits) : null))

/**
 * 照片上要画的**检测框**。
 *
 * ⚠️ 来源是 `shot.detections`（整树模式后端真正检出的框），**不是** `scan.fruits`：
 *    前者只标位置，后者才是逐果明细。合成一套会把"检出 4 个框"读成"4 颗果"。
 * ⚠️ 坐标已经是**原图归一化 0~1**（服务端把 letterbox 的缩放和灰边折算掉了），
 *    这里只乘 100% 定位，不许再拿 640 画布坐标去画。
 */
const boxHits = computed(() => shot.value?.detections ?? [])
/** 近景的逐果框（带果号）。整树模式没有 scan，所以这里是空数组 */
const fruitBoxes = computed(() => scan.value?.fruits ?? [])
/** 有没有框要画。标题据此说"图"还是"图与检测框" */
const hasBoxes = computed(() => boxHits.value.length > 0 || fruitBoxes.value.length > 0)

/**
 * 这次记录挂在哪。**不一定挂在树上** —— 没建树的农户就是挂片区
 * （docs/管理改造方案.md §十一）。所以这里返回片区名 + 可选的株名。
 */
const attachedScope = computed(() => {
  const sc = shot.value?.scope
  if (!sc) return null
  if (sc.level === 'tree') {
    const t = store.trees.find((x) => x.id === sc.id)
    const b = t ? store.blocks.find((x) => x.id === t.blockId) : null
    return { text: t ? `${b?.name ?? ''} · ${t.label}` : '（那株树已经不在了）', level: 'tree' as const }
  }
  if (sc.level === 'block') {
    const b = store.blocks.find((x) => x.id === sc.id)
    return { text: b?.name ?? '（那个片区已经不在了）', level: 'block' as const }
  }
  return { text: store.plot.name, level: 'plot' as const }
})

/**
   * 这次是**病害筛查**（近景那张走的病害分类器）时，标题上放病名。
   *
   * ⚠️ 判据用 `defectAssessed`（这批判过缺陷没有），不是看 mode ——
   * mode 只是用户点的哪个按钮，判没判过是数据说了算。
   * 为 null 表示这次没判缺陷（成片那张走的检测器），标题照旧走期别。
   */
  const diseaseHeadline = computed(() => {
    if (!summary.value?.defectAssessed) return null
    const names = [...new Set((scan.value?.fruits ?? []).flatMap((f) => f.defects ?? []))]
    return {
      label: names.length ? names.map((d) => DEFECT_NAME[d]).join('、') : '没看出问题',
      bad: names.length > 0,
    }
  })

  /** 标题上的期别：有果子清单就以多数果为准，其次才是模型给的整图结论 */
const headline = computed<StageId | null>(() => {
  if (summary.value) return summary.value.dominantStage ?? shot.value?.stage ?? null
  return shot.value?.stage ?? null
})

/**
 * 天气风险：**八条一起算**（裂果、日灼、霜冻、连阴雨、花期雨、大风、干旱、冰雹）。
 *
 * ⚠️ 原来这里只有裂果一条 —— 规则层扩充后忘了接到这一页，用户看到的就是"只有裂果"。
 * ⚠️ 期别未知时算不了（每条风险都按期别筛），返回空并另行说明。
 */
const weatherRiskList = computed(() => {
  const st = headline.value
  if (!st) return []
  return weatherRisks(st, conditions.value, now)
})
/** 天气对策：给上面列出的中/高风险，各配 1~2 条动作 */
const weatherAdvice = computed<Advice[]>(() =>
  adviceForRisks(weatherRisksShown.value.map((r) => r.id), store.region, store.kb.entries)
)

/** 只展示中/高：低风险列出来只会把页面撑长 */
const weatherRisksShown = computed(() =>
  weatherRiskList.value.filter((r) => r.level === 'high' || r.level === 'medium')
)

/**
 * 这批判出的病害键。健康果写 `healthy` —— 判成健康也有预防建议（不是没事可做）。
 * ⚠️ 判据用 `defectAssessed`（这批判过缺陷没有），不是看 mode。
 */
const defectList = computed<string[]>(() => {
  if (!summary.value?.defectAssessed) return []
  const names = [...new Set((scan.value?.fruits ?? []).flatMap((f) => f.defects ?? []))]
  return names.length > 0 ? names : ['healthy']
})

/** 对症建议：识别出哪些病就给对应病的对策（每个病 2~3 条） */
const diseaseAdvice = computed<Advice[]>(() =>
  adviceForDiseases(defectList.value, store.region, store.kb.entries)
)

const diseaseShown = computed(() =>
  diseaseOpen.value ? diseaseAdvice.value : diseaseAdvice.value.slice(0, ADVICE_PREVIEW)
)
const adviceShown = computed(() => {
  const all = advice.value
  return adviceOpen.value ? all : all.slice(0, ADVICE_PREVIEW)
})

const adviceAll = computed<{ items: Advice[]; stageKnown: boolean }>(() =>
  adviceView({ stage: headline.value, region: store.region }, store.kb.entries)
)
const advice = computed<Advice[]>(() => adviceAll.value.items)

/**
 * 期别缺失的**真实原因**。null = 其实有期别。
 *
 * ⚠️ 用户看到"判断不了"会以为是坏了。近景识别本来就不判期别（分类器只输出病害），
 *    必须把这句话说出来，而不是让三块内容都显示"没结论/判断不了"。
 */
const stageMissingReason = computed<string | null>(() => {
  if (headline.value !== null) return null
  const m = shot.value?.mode
  if (m === 'close') return '这次只判了病害，没判期别；要看期别请「换拍整树」'
  if (m === 'tree') return '这次没判出期别：画面里的果太少或拍得不清楚，重拍一张整树照'
  return '还没判出期别'
})

/** 建议为空时的原因。**跟果园页用同一个函数**，措辞不各写一份 */
const adviceEmpty = computed(() =>
  adviceEmptyReason({
    kbCount: store.kb.entries.length,
    hasFruit: true,
    stage: headline.value,
  })
)

/** 时间线点进来的是旧记录，不能一律写"今天拍" */
const shotWhen = computed(() => {
  const at = shot.value?.at
  if (at === undefined) return ''
  const d = Math.max(0, Math.floor((now - at) / 86400000))
  return d === 0 ? '今天拍的' : `${d} 天前拍的`
})

/**
 * 标题下那一行小字。**只放农户需要的信息**：
 * · 手动选期别 → 说明来源（关系到可信度）
 * · 翻旧记录 → 说明是哪天拍的
 * · 其余（今天的模型结论）→ 不写：置信度徽标上面已经有了。
 *
 * ⚠️ 这里原来放的是"病害分类器给的整图结论""以多数果的期别为准"——
 *    那是技术口径，不是农户要的，用户明确要求去掉。
 */
const heroSub = computed(() => {
  if (shot.value?.source === 'manual') return '不是识别出来的，是你自己选的'
  const when = shotWhen.value
  return when !== '今天拍的' && when !== '' ? when : ''
})

/** 置信度用自然语言分档，不给百分比（docs/前端设计.md §11.3 第 3 条） */
const confidenceText = computed(() => {
  const c = shot.value?.confidence
  if (c === null || c === undefined) return ''
  if (c >= 0.8) return '很确定'
  if (c >= 0.6) return '可能'
  return '拿不准'
})


/**
 * 检测框在照片上的位置。框是**归一化**的（相对原图 0~1），所以直接用百分比，
 * 跟图片显示多大无关。
 */
function boxStyle(b: { x: number; y: number; w: number; h: number }) {
  return {
    left: `${(b.x * 100).toFixed(3)}%`,
    top: `${(b.y * 100).toFixed(3)}%`,
    width: `${(b.w * 100).toFixed(3)}%`,
    height: `${(b.h * 100).toFixed(3)}%`,
  }
}

/**
 * 回拍照页重拍。用 redirectTo 而不是 navigateTo：结果页不留在栈里，
 * 免得连按返回又看到上一条旧结论。
 * @param mode 要预选的模式（拒答页传 tree、结果页传本次的 mode）；不传则拍照页要求先选
 */
function reshot(mode?: 'tree' | 'close') {
  uni.redirectTo({ url: mode ? `/pages/capture/index?mode=${mode}` : '/pages/capture/index' })
}

/** 关掉本页：普通返回上一页（从照片/时间线进来就回那页） */
function close() {
  uni.navigateBack()
}

/**
 * 人工选期别（识别没给结论或用户不同意时的兜底）。
 * @param id 模板里 STAGES 列表点中的那一项
 * @sideEffect 用 addShot 追加一条 source=manual 的记录（只写内存，id 是本地生成的），
 *             然后 redirectTo 本页换成这条新记录
 */
function pickStage(id: StageId) {
  const s = shot.value
  const created = addShot({
    // 人工选的期别**跟着原记录挂同一层**，不另选
    scope: s?.scope ?? { level: 'block', id: store.currentBlockId },
    mode: s?.mode ?? shotForStage(id),
    stage: id,
    confidence: null,
    // 人工选的：打标记，永不进评测集
    source: 'manual',
    at: Date.now(),
  })
  picking.value = false
  uni.redirectTo({ url: `/pages/result/index?shotId=${created.id}` })
}

/**
 * 改挂到**当前片区的某一株**。
 *
 * ⚠️ 三条硬约束（用户 2026-10-21 明确要求）：
 *   ① **不列片区**：这个入口是"挂到树上"，片区是上一级，混进来等于让用户退一级；
 *   ② **只列当前片区的树**：原来把 `store.trees` 全列了，能挂到别的片区的树上，
 *      果园页按片区看的时候那株根本不在这页，用户会以为挂丢了；
 *   ③ 当前片区没有树 → 直说"这片区还没建树"，并指到果园页去建，
 *      不拿其他片区的树顶替。
 *
 * `store.currentBlockId` 跟果园页右上角那个片区选择器是同一个状态，
 * 也就是"当前果园界面正在看的片区"。
 */
function attachToTree() {
  const block = currentBlock.value
  const trees = store.trees.filter((t) => t.blockId === store.currentBlockId)
  if (block === null || trees.length === 0) {
    uni.showModal({
      title: '这个片区还没有树',
      content: `${block?.name ?? '当前片区'}还没建过树。先去果园页建一株，拍的照片才能挂到树上。`,
      confirmText: '去果园',
      cancelText: '知道了',
      success: (r) => {
        if (r.confirm) uni.reLaunch({ url: '/pages/v2-orchard/index' })
      },
    })
    return
  }

  uni.showActionSheet({
    itemList: trees.map((t) => `${t.label}（${t.cultivar ?? '品种未指定'}）`),
    success: (res) => {
      const s = shot.value
      const t = trees[res.tapIndex]
      if (!s || !t) return
      s.scope = { level: 'tree', id: t.id }
      // 挂到哪株，哪株就成了"当前树"——下次拍照默认还是它
      setCurrentTree(t.id)
      uni.showToast({ title: `已挂到 ${t.label}`, icon: 'none' })
    },
  })
}

/**
 * 记一次浇水。
 *
 * ⚠️ **先写后端，成功了才说"记下了"** —— 跟果园页同一个理由。
 */
async function markIrrigation() {
  const r = await saveOperation({ kind: 'irrigation', scope: currentScope.value })
  if (!r.ok) {
    uni.showToast({ title: r.message ?? '没记上', icon: 'none' })
    return
  }
  uni.showToast({ title: '记下了：今天灌过水', icon: 'none' })
}

/**
 * 摊开这条建议的出处：资料链接、资料日期、有没有经过专家审定。
 * @param a 列表里被点的那一条（模板「来源」行传入）
 */
function showSource(a: Advice) {
  uni.showModal({
    title: '这条建议的来源',
    content:
      `${a.source.ref}\n资料日期：${a.source.date}\n` +
      (isUnreviewed(a) ? '没有经过专家审定，用前请咨询本地农技站。' : `审定：${a.review?.by ?? ''}`),
    showCancel: false,
    confirmText: '知道了',
  })
}
</script>

<template>
  <view class="page">
    <AppBar :title="picking ? '自己选期别' : '识别结果'">
      <view hover-class="pressed-shrink" class="action" aria-label="关闭" @click="close"><Icon name="close" :size="24" :stroke="2.2" /></view>
    </AppBar>

    <scroll-view class="scroll" scroll-y>
      <!-- ⚠️ 入场动画由 App.vue 的 `.page .body` 统一给，
           这里不再单独挂 `enter-page` —— 两处都挂会叠出两条 animation。 -->
      <view class="body">
        <!-- ③ 人工选期别 -->
        <template v-if="picking">
          <view class="tip tip-warn">
            <Icon name="info" :size="20" />
            <text>你自己选的期别会标出来，不会当成识别结果，也不会进评测。</text>
          </view>
          <view class="card list">
            <view
              v-for="s in STAGES"
              :key="s.id"
              class="li"
              hover-class="pressed"
              :hover-start-time="0"
              :hover-stay-time="120"
              @click="pickStage(s.id)"
            >
              <view class="sdot" :style="{ background: stageTone(s.id) }" />
              <text class="t">
                {{ s.name }}
                <text class="sub">{{ s.shot === 'tree' ? '拍整树看得出' : '拍果实看得出' }}</text>
              </text>
              <Icon name="chevron-right" :size="18" class="chev" />
            </view>
          </view>
          <view class="btn btn-q" @click="picking = false"><text>不选了，返回</text></view>
        </template>

        <!-- ① 拒答 / 程序故障 -->
        <template v-else-if="fail">
          <view class="card refuse" :class="{ fault: isFault }">
            <view class="rf-ic">
              <Icon :name="isFault ? 'alert' : 'help'" :size="34" :stroke="2.2" />
            </view>
            <text class="badge" :class="isFault ? 'b-danger' : 'b-warn'">
              {{ isFault ? '程序出错了' : '这次没给结论' }}
            </text>
            <text class="mid" style="display: block; margin: 10px 0 6px">{{ fail.title }}</text>
            <text class="sm muted">{{ fail.message }}</text>
          </view>

          <view class="card next">
            <view class="row" style="gap: 8px">
              <Icon name="arrow-right" :size="20" class="next-ic" />
              <text class="sec-k">下一步</text>
            </view>
            <text class="h" style="display: block; margin-top: 8px; font-size: 20px; line-height: 1.5">
              {{ fail.hint }}
            </text>
          </view>

          <view v-if="fail.suggestOtherMode" class="card soft">
            <text class="sm">
              整树期（休眠、萌芽、落叶）没有果可看，只能从整树照判；果期反过来，要凑近拍果。
            </text>
          </view>

          <view class="btns">
            <view class="btn btn-g" @click="reshot()"><Icon name="camera" /><text>重新拍</text></view>
            <!-- 程序故障时换模式没用，不给这条路，免得农户以为是自己拍错了 -->
            <view v-if="!isFault" class="btn btn-s" @click="reshot('tree')"><Icon name="tree" /><text>换拍整树</text></view>
            <view v-if="fail.allowManual" class="btn btn-q" @click="picking = true">
              <text>我自己选期别</text>
            </view>
          </view>
        </template>

        <!-- ② 判定成功 -->
        <template v-else-if="shot">
          <view class="card hero">
            <view
              v-if="diseaseHeadline || headline"
              class="hero-rule"
              :style="{ background: diseaseHeadline ? (diseaseHeadline.bad ? 'var(--warn)' : 'var(--primary)') : stageTone(headline) }"
            />
            <view class="row" style="flex-wrap: wrap; gap: 6px">
              <text v-if="shot.source === 'manual'" class="badge b-line">你自己选的期别</text>
              <view v-else class="badge b-ok"><Icon name="check-circle" :size="16" /><text>{{ confidenceText }}</text></view>
              <text v-if="summary" class="badge b-line num">图上 {{ summary.total }} 个果</text>
              <view v-if="attachedScope" class="badge b-line">
                <Icon name="tree" :size="14" /><text>{{ attachedScope.text }}</text>
              </view>
            </view>

            <text v-if="diseaseHeadline" class="big hero-stage">{{ diseaseHeadline.label }}</text>
              <text v-else-if="headline" class="big hero-stage">{{ stageName(headline) }}</text>
              <text v-else class="mid hero-stage">果子成熟度不一致</text>

            <!-- 只留必要的那一行（手动选期别的来源 / 旧记录的拍摄时间），技术口径已删 -->
            <text
              v-if="heroSub !== ''"
              class="xs muted"
              style="display: block; margin-bottom: 14px"
            >
              {{ heroSub }}
            </text>
            <SeasonRibbon v-if="headline" :stage="headline" mark="这次记录的期别" />
          </view>

          <!-- 原图：**不依赖"有没有检出果"**。
               ⚠️ 这块原来套在下面的 `v-if="summary && scan"` 里，而整树模式（生成期）
                 的 `fruits` 恒为空 → 不建 scan → 图片跟着逐果清单一整块消失，
                 表现是"识别结果页没有上传的图片"（近景固定 1 个果，所以那边正常）。
                 照片是这次识别的依据，有没有检出果都该看得见。
               ⚠️ 框有两个来源，**不许混成一套**：
                 · `shot.detections` —— 整树模式的真检测框（后端换算成原图坐标）
                 · `scan.fruits`     —— 近景的逐果明细（每颗果带期别/缺陷）
                 第一类只标位置，第二类才带果号。 -->
          <template v-if="shot?.image">
            <view class="sec-title">
              <text class="h2"><text class="h2-f">原</text>{{ hasBoxes ? '图与检测框' : '图' }}</text>
            </view>
            <view class="card">
              <view class="photo-wrap">
                <image class="photo" :src="shot.image" mode="widthFix" />
                <!-- ① 真检测框：模型找到的目标位置，框里写期别 + 置信度 -->
                <view
                  v-for="(h, i) in boxHits"
                  :key="'d' + i"
                  class="dbox det"
                  :style="boxStyle(h.box)"
                >
                  <text v-if="h.stage" class="dbox-t" :class="{ tight: h.box.y < 0.08 }">{{ stageName(h.stage) }}</text>
                </view>
                <!-- ② 逐果框（近景）：带果号。没 scan 时一颗都不画，不是报错 -->
                <view
                  v-for="f in fruitBoxes"
                  :key="f.id"
                  class="dbox"
                  :class="{ bad: hasDefects(f) }"
                  :style="boxStyle(f.box)"
                >
                  <text class="dbox-n">{{ f.index }}</text>
                </view>
              </view>
              <!-- ⚠️ 框 ≠ 果：整树模式的框只说明"这块画面里有目标"，
                   不说明那颗果多大、有没有病。不说清楚会被当成逐果结论。 -->
              <text v-if="boxHits.length > 0" class="xs muted" style="display: block; margin-top: 8px">
                框是模型找到目标的{{ boxHits.length }}处位置，只标位置，不代替逐果明细
              </text>
              <!-- ⚠️ 原来这里写着模型架构（YOLO11n、320×320、检测头怎么用）。
                   那是开发文档的内容，不该出现在农户界面；用户明确要求去掉。
                   真正需要说明的"未判缺陷 ≠ 没有缺陷"已经在逐果行的标签里体现。 -->
            </view>
          </template>

          <!-- 逐果清单 -->
          <template v-if="summary && scan">
            <!-- ⚠️ 原来是三个等宽白卡并排 —— 那是"三栏卡片"这个最典型的 AI 布局。
                 数据一个没少，改成一行内联数字，用竖细线分隔，像账本的一行。 -->
            <view class="statrow">
              <view class="sr">
                <text class="sr-n num">{{ summary.total }}</text>
                <text class="sr-l">个果</text>
              </view>
              <!-- ⚠️ 没判过缺陷时不许显示"0 个要处理"——那是"没看过"，不是"都没事" -->
              <view class="sr">
                <text v-if="summary.defectAssessed" class="sr-n num">{{ summary.needAction.length }}</text>
                <text v-else class="sr-n sr-unk">—</text>
                <text class="sr-l">{{ summary.defectAssessed ? '要处理' : '未判缺陷' }}</text>
              </view>
              <view class="sr">
                <text class="sr-n num">{{ summary.harvestReady.length }}</text>
                <text class="sr-l">可以采</text>
              </view>
            </view>

            <!-- 原图块已上移到 hero 卡之后（不再依赖有没有检出果），见上面的说明 -->

            <view class="sec-title"><text class="h2"><text class="h2-f">照</text>片里的果子位置（{{ summary.total }} 个）</text></view>
            <view class="card">
              <FruitMap :fruits="scan.fruits" />
            </view>

            <!-- ⚠️ 原来右上角有「大/中/小」计数 —— 大小分级没有模型、永远是"未判"，
                 用户要求砍掉这个功能，所以连统计一起去掉（不留一个永远 0 的指标） -->
            <view class="sec-title between">
              <text class="h2"><text class="h2-f">逐</text>个看</text>
            </view>
            <view class="card list">
              <view v-for="f in scan.fruits" :key="f.id" class="li">
                <text class="idx" :class="{ bad: hasDefects(f) }">{{ f.index }}</text>
                <view class="t">
                  <view class="row" style="gap: 8px; flex-wrap: wrap">
                    <!-- ⚠️ 近景识别不判期别：写"没结论"会被理解成"模型判不出"，
                         其实是这次根本没判这个维度 -->
                    <StagePill v-if="shot.mode !== 'close'" :stage="f.stage" />
                    <text v-else class="sz">近景不判期别</text>
                  </view>
                  <text class="sub">{{ defectsLabel(f.defects) }} · 照片{{ POS_NAME[f.pos] }}</text>
                </view>
                <text v-if="hasDefects(f)" class="badge b-warn">要处理</text>
              </view>
            </view>
          </template>

          <!-- 对症建议：有病害结论时先给"这个病怎么办"，再给该期的农事建议 -->
          <template v-if="diseaseAdvice.length > 0">
            <view class="sec-title between">
              <text class="h2"><text class="h2-f">对</text>症建议</text>
              <view class="fold" hover-class="pressed" @click="diseaseOpen = !diseaseOpen">
                <view class="fold-ic" :class="{ up: diseaseOpen }"><Icon name="chevron-down" :size="18" /></view>
              </view>
            </view>
            <view class="card list">
              <view v-for="a in diseaseShown" :key="a.id" class="li adv">
                <view class="li-ic" :class="'k-' + a.kind">
                  <Icon :name="adviceIcon(a.kind)" :size="20" />
                </view>
                <view class="t">
                  <text>{{ a.text }}</text>
                  <!-- 剂量只认审定签字，跟别处同一条规则 -->
                  <text v-if="canRenderDosage(a)" class="dose">用量：{{ a.dosage }}</text>
                  <view
                    class="src"
                    hover-class="pressed"
                    :hover-start-time="0"
                    :hover-stay-time="120"
                    @click="showSource(a)"
                  >
                    <text v-if="isUnreviewed(a)" class="badge b-warn">未审定</text>
                    <text class="xs muted">{{ a.source.date }} · {{ sourceHost(a.source.ref) }}</text>
                    <Icon name="chevron-right" :size="14" class="chev" />
                  </view>
                </view>
              </view>
              <!-- 收起时露 2 条：超过 2 条才给"展开全部" -->
              <view
                v-if="diseaseAdvice.length > ADVICE_PREVIEW"
                class="fold-more"
                hover-class="pressed"
                @click="diseaseOpen = !diseaseOpen"
              >
                <text>{{ diseaseOpen ? '收起' : `展开全部（共 ${diseaseAdvice.length} 条）` }}</text>
                <view class="fold-ic" :class="{ up: !diseaseOpen }"><Icon name="chevron-down" :size="16" /></view>
              </view>
            </view>
          </template>

          <view class="sec-title between">
            <text class="h2"><text class="h2-f">这</text>个期该干什么</text>
            <view class="fold" hover-class="pressed" @click="adviceOpen = !adviceOpen">
              <view class="fold-ic" :class="{ up: adviceOpen }"><Icon name="chevron-down" :size="18" /></view>
            </view>
          </view>
          <view class="card list">
            <view v-for="a in adviceShown" :key="a.id" class="li adv">
              <!--
                ⚠️ **这一行从初始导入起就是坏的**：
                   原来这里是**一行纯文本** `:class="li-ic a.kind"` ——
                   开标签 `<view class="li-ic"` 不见了，于是 Vue 把它当正文渲染，
                   「这个期该干什么」每一行都印着一串代码，图标一个都没有（用户截图指出）。
                   现在补回开标签，并按 kind 给真图标（映射在 `components/adviceIcon.ts`）。
              -->
              <view class="li-ic" :class="'k-' + a.kind">
                <Icon :name="adviceIcon(a.kind)" :size="20" />
              </view>
              <view class="t">
                <text>{{ a.text }}</text>
                <!-- 剂量：白名单渲染。没人审定 → 永远渲染不出来，这是设计不是 bug -->
                <text v-if="canRenderDosage(a)" class="dose">用量：{{ a.dosage }}</text>
                <view
                  class="src"
                  hover-class="pressed"
                  :hover-start-time="0"
                  :hover-stay-time="120"
                  @click="showSource(a)"
                >
                  <text v-if="isUnreviewed(a)" class="badge b-warn">未审定</text>
                  <text class="xs muted">{{ a.source.date }} · {{ sourceHost(a.source.ref) }}</text>
                  <Icon name="chevron-right" :size="14" class="chev" />
                </view>
              </view>
            </view>
            <!-- 知识库一条都没收到时才可能为空 —— 这一刻基本只会发生在没联后端 -->
            <view v-if="advice.length === 0" class="li">
              <text class="t muted">{{ adviceEmpty }}</text>
            </view>
            <view
              v-if="advice.length > ADVICE_PREVIEW"
              class="fold-more"
              hover-class="pressed"
              @click="adviceOpen = !adviceOpen"
            >
              <text>{{ adviceOpen ? '收起' : `展开全部（共 ${advice.length} 条）` }}</text>
              <view class="fold-ic" :class="{ up: !adviceOpen }"><Icon name="chevron-down" :size="16" /></view>
            </view>
          </view>

          <view class="card">
            <view class="between">
              <text class="h">天气风险</text>
              <text v-if="weatherRisksShown.length === 0 && headline" class="badge b-ok">没有明显风险</text>
            </view>
            <!-- 期别未知时八条都算不了，如实说 -->
            <view v-if="!headline" class="reasons">
              <view class="reason">
                <view class="rdot" />
                <text class="sm">{{ stageMissingReason }}</text>
              </view>
            </view>
            <view v-else class="reasons">
              <view v-for="r in weatherRisksShown" :key="r.id" class="reason">
                <view class="rdot" />
                <text class="sm"><text style="font-weight: 600">{{ r.name }} · </text>{{ r.reasons[0] }}</text>
              </view>
              <view v-if="weatherRisksShown.length === 0" class="reason">
                <view class="rdot" />
                <text class="sm">八项天气风险都没到该提醒的程度</text>
              </view>
            </view>
            <text v-if="!conditions.weather" class="xs muted" style="display: block; margin-top: 6px">
              天气未知：不是"没雨"，是没拿到
            </text>
            <!-- 天气对策：风险不是只报警，要给动作 -->
            <view v-if="weatherAdvice.length > 0" class="wx-advice">
              <text class="wx-advice-t">这几天可以这样做</text>
              <view v-for="a in weatherAdvice" :key="a.id" class="reason">
                <view class="rdot" />
                <text class="sm">{{ a.text }}</text>
              </view>
            </view>
            <view class="btn btn-q" style="margin-top: 14px" @click="markIrrigation">
              <Icon name="drop" />
              <text>今天灌过水，记一下</text>
            </view>
          </view>

          <view class="btns">
            <view class="btn btn-p" @click="attachToTree">
              <Icon name="tree" />
              <text>{{ attachedScope ? '改挂到别的树' : '挂到一株树' }}</text>
            </view>
            <view class="btn btn-s" @click="reshot(shot.mode)"><Icon name="camera" /><text>重拍</text></view>
          </view>
        </template>

        <!-- 兜底：参数丢了 -->
        <view v-else class="card">
          <text class="h">没拿到这次的结果</text>
          <text class="sm muted" style="display: block; margin: 8px 0 14px">
            可能是页面参数丢了。回拍照页重来一次。
          </text>
          <view class="btn btn-g" @click="reshot()"><Icon name="camera" /><text>去拍照</text></view>
        </view>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
.wx-advice {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wx-advice-t {
  font-size: 14px;
  font-weight: 600;
  color: var(--muted);
}
/**
 * 区块标题跟首页一个样：**首字带下划线**（`.h2-f` 的 ::after 在 App.vue 里是全局的）。
 * ⚠️ 首页的 `.h2` 是 scoped 的，这里必须自己写一份同样的字号/字重，否则标题会退回
 *    `.sec-title` 那个灰色小字。
 */
.h2 {
  font-size: 19px;
  font-weight: 700;
  color: var(--ink);
  letter-spacing: 0;
}
.fold {
  /* 触区按适老化给足，图标本身 18 */
  padding: 8px;
  margin: -8px;
  color: var(--muted);
}
.fold-ic {
  display: flex;
  align-items: center;
  transition: transform var(--dur-state) var(--ease);
}
.fold-ic.up {
  transform: rotate(180deg);
}
/* 收起时露 2 条，底部给"展开全部（共 N 条）" */
.fold-more {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 12px 0 14px;
  font-size: 15px;
  color: var(--primary-d);
  transition: transform var(--dur-tap) var(--ease);
}

/* 列表行图标：裸图标，不坐盒子（去 AI 味那一刀，跟首页统一） */
.li-ic {
  flex: none;
  color: var(--primary);
  margin-top: 1px;
}

/**
 * ⚠️ 限**容器**的宽，不是图的高。
 *    给图写 `max-height` + `width: auto` 会让 uni 的 `widthFix` 算不出高度
 *    （`offsetWidth` 为 0 → 图塌成 0 宽）；只缩图不缩容器则检测框错位
 *    （框按容器百分比定位）。容器缩了图才跟着等比缩，框才对得上。
 * ⚠️ 68% 是按"竖图占半屏"定的：横图也会一起缩，是有意取舍 ——
 *    宁可横图略小，也不要竖图顶掉半屏。
 */
.photo-wrap {
  position: relative;
  /* line-height:0 去掉 image 底下的缝隙，不然框的百分比会跟图错位 */
  line-height: 0;
  border-radius: var(--r-sm);
  overflow: hidden;
  max-width: 68%;
  /* 缩完居中，不然贴左边看着像没对齐 */
  margin: 0 auto;
}

.photo {
  width: 100%;
  display: block;
}
.dbox {
  position: absolute;
  border: 2px solid var(--primary);
  border-radius: 6px;
  box-sizing: border-box;
}
.dbox.bad {
  border-color: var(--attn);
  border-width: 3px;
}
/**
 * 检测框（整树模式）：**虚线**，跟逐果框（实线带果号）区分开。
 * ⚠️ 两者语义不同 —— 实线带号的是"第 N 颗果的结论"，虚线的是"这里有个目标"。
 * ⚠️ 颜色不能只用主题绿：照片底色不可控，石榴枝叶本身就是深绿，实测截图上
 *    2px 深绿虚线在树叶里几乎看不见（看起来像"没画框"）。改成白虚线 + 深色描边，
 *    亮背景深背景都能分辨。
 */
.dbox.det {
  border-style: dashed;
  border-width: 2px;
  border-color: #ffffff;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.45);
}
/**
 * 检测框上的期别标签。
 *
 * ⚠️ 默认挂在框**上方**：框内往往是刚框住的果/花，标签压在框里就把要看的东西挡住了。
 * ⚠️ 太靠照片顶部的框（`box.y < 8%`）上方没空间，父级 `overflow:hidden` 会裁掉，
 *    这种情况加 `.tight` 放回框内左上角。
 */
.dbox-t {
  position: absolute;
  left: -2px;
  bottom: calc(100% + 2px);
  padding: 0 6px;
  border-radius: 4px;
  background: var(--primary);
  color: #ffffff;
  font-size: 15px;
  font-weight: 700;
  line-height: 19px;
  white-space: nowrap;
}
.dbox-t.tight {
  bottom: auto;
  top: -2px;
  border-radius: 0 0 8px 0;
}
.dbox-n {
  position: absolute;
  left: -2px;
  top: -2px;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border-radius: 0 0 8px 0;
  background: var(--primary);
  color: #ffffff;
  font-size: 18px;
  font-weight: 800;
  line-height: 20px;
  text-align: center;
}
.dbox.bad .dbox-n {
  background: var(--attn);
}
.btns {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 4px;
}
.hero {
  position: relative;
  overflow: hidden;
  padding-left: 20px;
}
/* 左侧期别色竖条（原来顶部横带）。跟首页同一套。 */
.hero-rule {
  position: absolute;
  left: 0;
  top: 16px;
  bottom: 16px;
  width: 4px;
  border-radius: 0 2px 2px 0;
}
.hero-stage {
  display: block;
  margin: 12px 0 6px;
}
/* 一行内联数字。原来三个等宽白卡并排 —— 最典型的 AI 三栏卡。
   现在靠竖细线分隔，像账本上的一行，不用三个盒子。 */
.statrow {
  display: flex;
  align-items: stretch;
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  padding: 12px 0;
}
.sr {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 0 4px 0 14px;
  border-left: 1px solid var(--line);
}
.sr:first-child {
  border-left: none;
  padding-left: 2px;
}
.sr-n {
  font-size: 30px;
  line-height: 1.35;
  font-weight: 800;
  color: var(--ink);
  letter-spacing: -0.02em;
}
/* 没判过缺陷用破折号，不是 0 —— 而且不抢眼 */
.sr-unk {
  color: var(--faint);
}
.sr-l {
  font-size: 18px;
  color: var(--muted);
}
.stat.ripe .stat-n {
  color: var(--garnet);
}
.idx {
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: var(--r-pill);
  background: var(--soft);
  color: var(--ink);
  font-size: 18px;
  font-weight: 800;
  display: flex;
  align-items: center;
  justify-content: center;
  align-self: flex-start;
  margin-top: 2px;
}
.idx.bad {
  background: var(--warn-bg);
  color: var(--warn);
  box-shadow: inset 0 0 0 2px var(--attn);
}
.sz {
  font-size: 18px;
  font-weight: 700;
  color: var(--ink2);
}
.sdot {
  width: 14px;
  height: 14px;
  border-radius: var(--r-pill);
  flex: none;
}
.kind {
  width: 36px;
  height: 36px;
  border-radius: 11px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
  align-self: flex-start;
  margin-top: 2px;
  background: var(--primary-s);
  color: var(--primary);
}
.kind.warning {
  background: var(--warn-bg);
  color: var(--warn);
}
.kind.input {
  background: var(--garnet-s);
  color: var(--garnet);
}
.dose {
  display: block;
  margin-top: 6px;
  font-size: 18px;
  font-weight: 700;
  color: var(--primary-d);
}
.src {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  min-height: 32px;
  flex-wrap: wrap;
}
.reasons {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.reason {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.rdot {
  width: 6px;
  height: 6px;
  border-radius: var(--r-pill);
  background: var(--faint);
  margin-top: 11px;
  flex: none;
}
.refuse {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  background: linear-gradient(180deg, var(--warn-bg), var(--card) 70%);
}
.refuse .rf-ic {
  width: 60px;
  height: 60px;
  border-radius: 18px;
  background: var(--card);
  color: var(--warn);
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 12px;
  box-shadow: var(--shadow-card);
}
.refuse.fault {
  background: linear-gradient(180deg, var(--danger-bg), var(--card) 70%);
}
.refuse.fault .rf-ic {
  color: var(--danger);
}
.next {
  border-left: 5px solid var(--primary);
}
.next-ic {
  color: var(--primary);
}
.sec-k {
  font-size: 18px;
  font-weight: 700;
  color: var(--primary-d);
}
</style>
