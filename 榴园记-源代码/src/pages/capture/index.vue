<script setup lang="ts">
/**
 * 【演示功能① · 拍照识别】 拍照页。必须先选「成片·整树」还是「近景·病虫害」——
 * 只引导"对准一颗果实"的话，休眠期的树会被自己的拒答分支打掉。
 *
 * ⚠️ 取景用 `uni.chooseImage`（系统相机/相册），不是自绘。所以**没有闪光灯按钮** ——
 *    系统相机自己管闪光，这一页控制不了，放个按不动的键就是骗人。
 *
 * ⚠️ 识别跑在**服务端**（`src/vision/server.ts`）：拍完先上传拿 `mediaId`，
 *    再让后端按 id 读图跑模型。所以**没网识别不了** —— 演示期的有意取舍。
 */
import { computed, ref } from 'vue'

import { saveShot } from '@/store/vision-actions'
import { onLoad } from '@dcloudio/uni-app'
import Icon from '@/components/Icon.vue'
import { stageName } from '@/domain/stages'
import type { ShotMode } from '@/domain/stages'
import {
  store,
  currentTree,
  currentScope,
  currentBlock,
  setCurrentTree,
} from '@/store'
import { DEMO_SEED, DEMO_SEED_IMAGES } from '@/fixtures/demoSeed'
import { vision } from '@/vision'
import { setForcedFailure } from '@/vision/mock'
import { createUpload } from '@/services/backend/entities'
import { HAS_BACKEND } from '@/services/backend/config'
import { IMAGE_EXT, putMediaBytes, readFileBytes, sniffImageMime } from '@/services/backend/upload'


/**
 * 演示照片的日期。跟 store 里 `seedAt` 一个口径：**月日是真的**（数据集文件名里解出来的），
 * 年份平移到今年——不然所有记录都变成"3 年前"，演示看不出东西。
 */
function seedAt(mmdd: string): number {
  const [mm, dd] = mmdd.split('-').map(Number)
  return new Date(new Date().getFullYear(), mm - 1, dd, 9, 0, 0).getTime()
}

const mode = ref<ShotMode | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)

/**
 * 结果页的"换拍整树 / 重拍"会带 ?mode= 过来。那是农户**自己点的**，不是默认值，
 * 所以可以预选；直接从页签进来不带参数，仍然要求先选（docs/前端设计.md §4）。
 */
onLoad((q) => {
  const m = ((q ?? {}) as Record<string, string>).mode
  if (m === 'tree' || m === 'close') mode.value = m
})

function back() {
  uni.navigateBack()
}

/**
 * 这次记录到哪。**默认就是上次那个片区/那株**，不用每次重选。
 *
 * 改造后的规则（docs/管理改造方案.md §十一）：
 *   - 片区**必有**，所以至少能显示片区名
 *   - 株**可选**：这个片区建过树才显示株名
 *   - **没建树时，这一栏就是个片区名，点它只切片区** —— 不多问一步
 */
/**
 * 这次记录到哪一株。**只能挂树，不能挂片区** ——
 * 果园页的「树与果实」只渲染树，挂到片区上的照片和果子在果园页永远看不到
 * （不是显示 bug，是数据挂错了层）。
 * ⚠️ 一株都没有就提醒并带去建树，不要默默让他挂到片区上。
 */
const scopeLabel = computed(() => {
  const b = currentBlock.value?.name ?? '未选片区'
  return currentTree.value ? `${b} · ${currentTree.value.label}` : '还没选树'
})

/** 这个片区里有几株树 */
const treesHere = computed(() => store.trees.filter((t) => t.blockId === store.currentBlockId))

/**
 * 拍照前先确认"有树且选了树"。没有就提醒 + 带去建树页。
 *
 * @returns 能不能继续拍
 */
function requireTree(): boolean {
  if (treesHere.value.length === 0) {
    uni.showModal({
      title: '这个片区还没有树',
      content: '树与果实是按株记录的，先建一株再拍',
      confirmText: '去建树',
      cancelText: '再等等',
      success: (r) => {
        if (r.confirm) uni.navigateTo({ url: '/pages/v2-tree-create/index' })
      },
    })
    return false
  }
  // 有树但没选中（比如刚切了片区）→ 默认第一株，不问第二遍
  if (currentTree.value === null) {
    setCurrentTree(treesHere.value[0]!.id)
  }
  return true
}

function pickScope() {
  /**
   * ⚠️ **没有树就只给"去建树"这一条路**（见 `scopeLabel` 的说明）——
   *    不再提供"记到整个片区"，免得结果落到看不见的层上。
   */
  if (!requireTree()) return
  const trees = treesHere.value
  const items = trees.map((t) => `${t.label} · ${t.cultivar ?? '品种未指定'}`)
  uni.showActionSheet({
    itemList: items,
    success: (res) => {
      const t = trees[res.tapIndex]
      if (t) {
        setCurrentTree(t.id)
        return
      }
      // ⚠️ 下标越界要留痕，不能静默什么都不做（看着像"点了没反应"）
      console.warn('[scope] 选树下标越界：', res.tapIndex, '共', trees.length, '株')
    },
    fail: (e) => console.warn('[scope] 选树弹窗没出来：', e?.errMsg ?? e),
  })
}

/**
 * 两个拍摄模式（决定 1 + 决定 4）：
 *   tree  = **成片**，拍整棵树的挂果情况，看果实生长到哪个期
 *   close = **近景**，凑近拍果实，判病虫害
 *
 * ⚠️ "成片"按整棵树算，但实践里一张图大概就 **3–5 个果**
 * （竞赛项目，现场没那么多能拍的）。实测这一档召回 81%（docs/管理改造方案.md §三）。
 */
const HINT: Record<ShotMode, { title: string; line1: string; line2: string }> = {
  tree: {
    title: '成片 · 整树',
    line1: '退后把整棵树的挂果拍进来',
    line2: '一张图 3 到 5 个果最好认',
  },
  close: {
    title: '近景 · 病虫害',
    line1: '凑近，让果实占画面一半以上',
    line2: '距离 20 到 30 厘米 · 看果面病斑',
  },
}

/** 选拍摄模式（tree=成片判期别 / close=近景判病害），顺带清掉上一次的错误 */
function pick(m: ShotMode) {
  mode.value = m
  error.value = null
}

/**
 * 按快门 / 从相册选：取图 → 上传拿 mediaId → 识别 → 落库 → 跳结果页。
 *
 * @param source 取景来源。模板里快门不传（默认 any：系统相机或相册），
 *               左下「相册」按钮传 album（只开相册）
 * @sideEffect 建 media 会话 + PUT 图片字节 → POST /vision/identify → saveShot
 *             （POST /observations，成功后写内存 store.shots/scans）→ navigateTo 结果页
 *             （成功带 shotId，拒答带 outcome=fail&code=）
 * @returns 无返回值。失败写 error（页面红条），不抛错
 */
async function shoot(source: 'any' | 'album' = 'any') {
  if (busy.value) return
  // 没选模式就按快门：挡住，不许默认选一个（docs/前端设计.md §4）
  if (!mode.value) {
    error.value = '先选上面的「成片」还是「近景」'
    return
  }
  /**
   * ⚠️ **没建树不让拍**。
   *    拍到片区上的话，果园页的「树与果实」**只按株渲染**，
   *    那张照片和果子就永远不显示 —— 不是显示 bug，是数据挂错了层。
   *    这里提前拦住，并把人带去建树页。
   */
  if (!requireTree()) return
  busy.value = true
  error.value = null
  try {
    const chosen = await new Promise<UniApp.ChooseImageSuccessCallbackResult>((resolve, reject) => {
      uni.chooseImage({
        count: 1,
        // 压缩只交给系统相机／相册的 compressed 档，页面里没有二次压缩
        sizeType: ['compressed'],
        sourceType: source === 'album' ? ['album'] : ['camera', 'album'],
        success: resolve,
        fail: reject,
      })
    })
    const path = chosen.tempFilePaths[0]

    setForcedFailure(store.demo.forceFailure)
    /**
     * ⚠️ **必须先上传再识别**：模型跑在服务端，它按 `mediaId` 去存储里取那张图。
     *    不传的话服务端没有图可读 —— 而且这条顺带把"真拍的照片没存进 media 表"
     *    也补上了（原来只有示例图会上传，真拍的照片刷新就没了）。
     *
     * ⚠️ 纯演示版（没有后端）**根本不上传**：这里上传只会走一遍注定失败的请求，
     *    平白让"按快门→出结论"多等几秒，控制台还刷一堆 warn。
     *    没有 mediaId 时 `vision.identify` 直接走本地 WASM。
     */
    const mediaId = HAS_BACKEND ? await uploadPhoto(path, `shot-${Date.now()}`) : null
    const outcome = await vision.identify({
      mode: mode.value,
      imagePath: path,
      ...(mediaId !== null ? { mediaId } : {}),
    })
    /**
     * ⚠️ 走了本地兜底要**说出来**。
     *    现场演示时"后端连不上"是真实可能发生的，农户/评委有权知道
     *    这次结论是这台设备算的、不是服务端 —— 不能悄悄降级。
     */
    if (outcome.runtime === 'local') {
      uni.showToast({ title: '后端连不上，这次在本机识别', icon: 'none', duration: 2600 })
    }

    /**
     * ⚠️ **走 `saveShot` 而不是 `addShot`**。
     *    `addShot` 只写内存 —— 刷新就没了（用户报的"挂不上"就是这个）。
     *    `saveShot` 是"先后端、后内存"，后端失败不改内存。
     */
    if (!outcome.ok) {
      const failed = await saveShot({
        scope: currentScope.value,
        mode: mode.value,
        stage: null,
        confidence: null,
        source: 'model',
        at: Date.now(),
        // 失败也要留图：农户能看到拍的是哪张
        image: path,
        mediaId,
        // 拒答时也记清是哪个模型拒的（没跑起来则不给，不冒名）
        ...(outcome.modelId !== undefined ? { modelId: outcome.modelId } : {}),
        ...(outcome.modelVersion !== undefined ? { modelVersion: outcome.modelVersion } : {}),
      })
      // ⚠️ 失败也要让用户看到原因，不能吞
      if (!failed.ok) {
        error.value = failed.hint ?? failed.message ?? '没记上'
        return
      }
      uni.navigateTo({
        url: `/pages/result/index?outcome=fail&code=${outcome.code}`,
      })
      return
    }

    const saved = await saveShot({
      scope: currentScope.value,
      mode: mode.value,
      stage: outcome.stage,
      confidence: outcome.confidence,
      source: 'model',
      at: Date.now(),
      image: path,
      mediaId,
      // 服务端报的真实模型标识（不许按前端文件名猜）
      ...(outcome.modelId !== undefined ? { modelId: outcome.modelId } : {}),
      ...(outcome.modelVersion !== undefined ? { modelVersion: outcome.modelVersion } : {}),
      // 近景会检出多颗果：落成一批果子记录。整树模式没有果，不建批次
      detected: outcome.fruits,
      /**
       * 整树模式的**逐框位置**：只用来在结果页的照片上画框。
       * ⚠️ 不要并进 `detected` —— 那是逐果明细，塞框进去会把"N 个框"读成"N 颗果"。
       */
      detections: outcome.detections ?? [],
    })
    if (!saved.ok || saved.shotId === undefined) {
      error.value = saved.hint ?? saved.message ?? '没记上'
      return
    }
    uni.navigateTo({ url: `/pages/result/index?shotId=${saved.shotId}` })
  } catch {
    // 失败必须是失败：给中文下一步，不裸抛
    error.value = '没拿到照片。检查一下相机权限，或者从相册选一张'
  } finally {
    busy.value = false
  }
}

/**
 * 用**示例照片**跑一遍。
 *
 * 走的是跟真拍照完全一样的后续流程（建 shot、建 scan、跳结果页）。
 * 区别在结论怎么来：示例用的是**预先录下的真模型输出**
 * （`fixtures/demoSeed.ts`，模型在公开数据集测试图上的原始结果），
 * 而真拍照是**现场跑模型**（服务端推理）。
 *
 * ⚠️ 为什么示例不现场推理：种子数据里带**每颗果的框和类别**，
 *    能演示"一张图里 5 个果、各自不同期"这种效果；现场推理的整树模式
 *    只返回"最可信那颗的期别 + 框数"，没有逐果清单。
 */
/**
 * 把照片真上传一份到后端，拿 `mediaId`。
 *
 * ⚠️ **真拍照和示例都要走它**：
 *    · 服务端推理要按 `mediaId` 去存储里取图 —— 不传就没有图可识别；
 *    · `image` 路径只活在前端内存（临时文件/打包静态资源），刷新就没了，
 *      只有 `mediaId` 能让缩略图跨刷新活下来。
 * ⚠️ 传失败**不挡住识别结论**，但必须留痕（console.warn）—— 否则"缩略图为什么空"查不到。
 */
/**
 * @param path 本地文件路径：相机/相册给的 tempFilePaths[0]，或示例图的打包路径
 * @param baseName 上传文件名前缀：真拍照传 shot-<时间戳>，示例传 sample
 * @returns 后端 mediaId；认不出格式 / 建会话失败 / PUT 失败都返回 null（不抛错）
 */
async function uploadPhoto(path: string, baseName: string): Promise<string | null> {
  try {
    const file = await readFileBytes(path)
    const mime = sniffImageMime(file.bytes)
    if (mime === null) {
      console.warn('[sample] 示例图不是常见图片格式，跳过上传：', path)
      return null
    }
    const created = await createUpload({
      originalName: `${baseName}${IMAGE_EXT[mime] ?? '.jpg'}`,
      mimeType: mime,
      byteSize: file.byteSize,
    })
    if (!created.ok) {
      console.warn('[sample] 建上传会话失败，这张示例没有照片记录：', created.message)
      return null
    }
    // ⚠️ 服务端直传模式下 PUT **内部已经 complete**，不用再调一次（踩过）
    const put = await putMediaBytes(created.data.mediaId, file.bytes)
    if (!put.ok) {
      console.warn('[sample] 示例图没传上去，这张示例没有照片记录：', put.message)
      return null
    }
    return created.data.mediaId
  } catch (e) {
    console.warn('[sample] 上传示例图抛了异常：', e)
    return null
  }
}

/**
 * 示例照片跑一遍：按当前模式从 DEMO_SEED 筛候选 → 上传拿 mediaId →
 * saveShot 落库（结论是预录的真模型输出，不现场推理）→ 跳结果页。
 *
 * @sideEffect 弹选择框、上传图片、写一条 shot/scan、navigateTo 结果页；
 *             图没传上去时额外提示「下次打开会没有图」
 * @returns 无返回值。失败写 error（页面红条），不抛错
 */
function useSample() {
  if (!mode.value) {
    error.value = '先选上面的「成片」还是「近景」'
    return
  }
  /**
   * ⚠️ **没建树不让拍**。
   *    拍到片区上的话，果园页的「树与果实」**只按株渲染**，
   *    那张照片和果子就永远不显示 —— 不是显示 bug，是数据挂错了层。
   *    这里提前拦住，并把人带去建树页。
   */
  if (!requireTree()) return
  // 用**同一套**演示数据（原来这里另有一份 sampleScans，两边是分开生成的，
  // 同一张图会对不上——见 docs/交接与计划.md §五点五）
  /**
   * ⚠️ 必须按当前模式过滤列表：演示数据里 8 条 tree、5 条 close，每条自带 `mode`。
   *    全列出来的话"选成片·整树 + 挑到一条病害的"会记成生长期，
   *    果园页就冒出一颗带病害标签的果。
   * ⚠️ **模式该由数据决定，不是由界面按钮决定**。
   */
  const pool = DEMO_SEED.filter((x) => x.mode === mode.value)
  if (pool.length === 0) {
    uni.showToast({ title: '这个模式还没有示例照片', icon: 'none' })
    return
  }
  const list = pool.map((x) => {
    // ⚠️ 近景那几条走的是病害分类器，**没有期别**（stage 为 null）——
      // 那时候显示「病害」，不硬编一个期别名出来
      const stages = [
        ...new Set(x.fruits.map((f) => (f.stage ? stageName(f.stage) : '病害'))),
      ].join('/')
    return `${x.date} · ${x.fruits.length} 个果 · ${stages}`
  })
  uni.showActionSheet({
    itemList: list,
    success: ({ tapIndex }) => {
      /**
       * ⚠️ 必须从 `pool` 取，不是 `DEMO_SEED`：弹窗列的 `list` 是 `pool`
       *    （按模式筛过），`tapIndex` 是**那个列表里**的第几条。
       *    拿筛过的序号去索引完整数组，会让"选病虫害挑第 1 条病害"记成整树示例
       *    （前 8 条正好都是 tree，所以生长期模式下碰巧对齐、一直没暴露）。
       */
      const sample = pool[tapIndex]
      if (!sample) return
      /**
       * ⚠️ **示例也走 `saveShot`**。
       *    原来只写内存 —— 换台设备/刷新就没了，用户报的
       *    "示例没法正确挂到当前区域"就是这个（其实压根没落库）。
       */
      const samplePath = `${DEMO_SEED_IMAGES}${sample.id}.jpg`
      void (async () => {
        // ⚠️ 先传图再记 —— `mediaId` 落库，缩略图才能跨刷新活下来
        //     纯演示版没有后端，跳过上传（图片走本地路径，识别走本地 WASM）
        const mediaId = HAS_BACKEND ? await uploadPhoto(samplePath, 'sample') : null
        // ⚠️ 一起带出去 —— `.then()` 里要据它决定"要不要告诉用户照片没传上"
        const saved = await saveShot({
          scope: currentScope.value,
          /**
           * ⚠️ 用**这条示例自己的 `mode`**，不是界面上选中的那个 ——
           *    列表已经按模式筛过（两者一致），但这里以数据为准，
           *    免得以后有人改了筛选逻辑又把它记错。
           */
          mode: sample.mode,
          stage: null,
          confidence: null,
          source: 'model',
          // 本地路径：**结果页立刻能显示**（不用等图片从后端绕一圈）
          image: samplePath,
          // 后端那条 media：**刷新后靠它**把缩略图补回来
          mediaId,
          at: seedAt(sample.date),
          detected: sample.fruits.map((f) => ({ ...f, box: { ...f.box } })),
        })
        return { saved, mediaId }
      })().then(({ saved: r, mediaId }) => {
        // ⚠️ 失败要**说出来**（比如"还没有片区"），不能静默跳走
        if (!r.ok || r.shotId === undefined) {
          error.value = r.hint ?? r.message ?? '这条示例没记上'
          return
        }
        /**
         * ⚠️ **照片没传上去要告诉农户**。
         *
         *    上面 `uploadSampleImage` 失败时只打了 `console.warn` ——
         *    对开发者够，**对农户不够**：他这次能看到图（内存里那个本地路径），
         *    下次刷新就没了，而中间没有任何人告诉他。
         *    ⚠️ 用户**正是为这个抱怨过**："能记上了，但是现在没图片了"。
         *
         *    ⚠️ 认知识别结论**照常**（传图失败不挡识别，那是原有设计）；
         *       这里只是补一句"这次只有结论、没有照片"。
         */
        if (HAS_BACKEND && mediaId === null) {
          uni.showToast({ title: '识别记上了；照片没传上去，下次打开会没有图', icon: 'none', duration: 3000 })
        }
        uni.navigateTo({ url: `/pages/result/index?shotId=${r.shotId}` })
      })
    },
    // ⚠️ 不许写成 `fail: () => {}` —— 那样"弹出失败"会被静默吞掉，
    // 界面看起来像"点了没反应"，排查时什么都看不到。失败要留痕。
    fail: (e) => {
      console.warn('[sample] 选择框没弹出来：', e?.errMsg ?? e)
      error.value = '没法打开示例列表，换个方式试试'
    },
  })
}
</script>

<template>
  <view class="page dark">
    <!-- 顶栏：关闭 + 标题（标题跟着已选模式变，没选时是「先选拍什么」） -->
    <view class="cam-top">
      <view hover-class="pressed-shrink" class="action" aria-label="关闭" @click="back"><Icon name="close" :size="26" :stroke="2.2" /></view>
      <text class="cam-title">{{ mode ? HINT[mode].title : '先选拍什么' }}</text>
      <view class="action" />
    </view>

    <!-- 第 2 击：选模式。两个大按钮，不做自动判远景/近景（用户拍板，见 docs/前端设计.md §3.1） -->
    <view class="modes enter-page">
      <view hover-class="pressed" class="mode" :class="{ on: mode === 'tree' }" @click="pick('tree')">
        <Icon name="tree" :size="30" />
        <text class="m-t">成片 · 整树</text>
        <text class="m-s">判期别</text>
      </view>
      <view hover-class="pressed" class="mode" :class="{ on: mode === 'close' }" @click="pick('close')">
        <Icon name="fruit" :size="30" />
        <text class="m-t">近景 · 病虫害</text>
        <text class="m-s">看病斑</text>
      </view>
    </view>

    <!-- 记录到哪株树。默认上一株，不用每次点 -->
    <view hover-class="pressed" class="treepick" @click="pickScope">
      <Icon name="tree" :size="18" class="tp-ic" />
      <text class="tp-l">记录到</text>
      <text class="tp-n">{{ scopeLabel }}</text>
      <text class="tp-l">换</text>
      <Icon name="chevron-right" :size="16" class="tp-ic" />
    </view>

    <view class="guide">
      <view class="frame" :class="[mode ?? 'none']">
        <view class="cn tl" /><view class="cn tr" /><view class="cn bl" /><view class="cn br" />
        <!-- 构图提示：整树要留天地，果实要占一半 -->
        <view v-if="mode === 'close'" class="target" />
        <view v-if="mode === 'tree'" class="horizon" />
        <text v-if="!mode" class="frame-q">？</text>
      </view>
      <text class="hint">{{ mode ? HINT[mode].line1 : '先点上面两个按钮选一个' }}</text>
      <text class="hint2">{{ mode ? HINT[mode].line2 : '成片看期别，近景看病斑' }}</text>
    </view>

    <view v-if="error" class="err">
      <Icon name="alert" :size="20" />
      <text>{{ error }}</text>
    </view>

    <!-- 底栏三个键：相册 / 快门（识别中显示「识别中」）/ 示例照片 -->
    <view class="cam-bottom">
      <view hover-class="pressed-shrink" class="gbtn" @click="shoot('album')">
        <Icon name="image" :size="26" />
        <text>相册</text>
      </view>
      <view hover-class="pressed-shrink" class="shutter" :class="{ busy, ready: !!mode }" aria-label="拍照" @click="shoot()">
        <view class="shutter-in">
          <text v-if="busy" class="busy-t">识别中</text>
        </view>
      </view>
      <view hover-class="pressed-shrink" class="gbtn" @click="useSample">
        <Icon name="flask" :size="26" />
        <text>示例</text>
      </view>
    </view>
  </view>
</template>

<style scoped>
.page.dark {
  background: radial-gradient(120% 70% at 50% 40%, var(--cam-bg2), var(--cam-bg));
  color: var(--cam-ink2);
}
.cam-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  /* ⚠️ 让出状态栏高度：这是全屏取景页，返回键在最顶上，不补就被时间/电量压住 */
  padding: 4px 6px;
}
.cam-top .action {
  color: #fff;
  min-width: 52px;
  min-height: 52px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.cam-title {
  font-size: 18px;
  font-weight: 700;
  color: #fff;
}
.modes {
  display: flex;
  gap: 10px;
  padding: 0 16px;
}
.mode {
  flex: 1;
  min-height: 96px;
  border-radius: 18px;
  border: 1.5px solid rgba(255, 255, 255, 0.28);
  background: rgba(255, 255, 255, 0.06);
  color: var(--cam-ink2);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  box-sizing: border-box;
}
.m-t {
  font-size: 20px;
  font-weight: 800;
}
.m-s {
  font-size: 18px;
  color: var(--cam-muted);
}
.mode.on {
  background: #fff;
  color: var(--primary-d);
  border-color: #fff;
  box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.22);
}
.mode.on .m-s {
  color: var(--muted);
}
.treepick {
  margin: 12px 16px 0;
  min-height: 50px;
  border-radius: var(--r-btn);
  background: rgba(255, 255, 255, 0.1);
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 14px;
}
.tp-ic {
  color: var(--cam-muted);
}
.tp-l {
  color: var(--cam-muted);
  flex: none;
  font-size: 18px;
}
.tp-n {
  color: #fff;
  font-weight: 700;
  flex: 1;
  min-width: 0;
  font-size: 18px;
}
.guide {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 12px 16px;
}
.frame {
  position: relative;
  width: 74%;
  aspect-ratio: 1 / 1;
  border-radius: var(--r-card);
  display: flex;
  align-items: center;
  justify-content: center;
}
.frame.tree {
  aspect-ratio: 3 / 4;
  width: 62%;
}
.cn {
  position: absolute;
  width: 34px;
  height: 34px;
  border-color: #fff;
  border-style: solid;
  border-width: 0;
}
.frame.none .cn {
  border-color: rgba(255, 255, 255, 0.45);
}
.cn.tl {
  left: 0;
  top: 0;
  border-left-width: 4px;
  border-top-width: 4px;
  border-top-left-radius: 18px;
}
.cn.tr {
  right: 0;
  top: 0;
  border-right-width: 4px;
  border-top-width: 4px;
  border-top-right-radius: 18px;
}
.cn.bl {
  left: 0;
  bottom: 0;
  border-left-width: 4px;
  border-bottom-width: 4px;
  border-bottom-left-radius: 18px;
}
.cn.br {
  right: 0;
  bottom: 0;
  border-right-width: 4px;
  border-bottom-width: 4px;
  border-bottom-right-radius: 18px;
}
.target {
  width: 52%;
  aspect-ratio: 1 / 1;
  border-radius: var(--r-pill);
  border: 2px dashed rgba(255, 255, 255, 0.7);
}
.horizon {
  position: absolute;
  left: 12%;
  right: 12%;
  bottom: 14%;
  height: 0;
  border-top: 2px dashed rgba(255, 255, 255, 0.6);
}
.frame-q {
  font-size: 44px;
  color: rgba(255, 255, 255, 0.35);
  font-weight: 800;
}
.hint {
  color: #fff;
  font-size: 20px;
  font-weight: 700;
}
.hint2 {
  color: var(--cam-muted);
  font-size: 18px;
  text-align: center;
}
.err {
  margin: 0 16px 10px;
  padding: 12px 14px;
  border-radius: var(--r-btn);
  background: var(--cam-err-bg);
  color: var(--cam-err-ink);
  font-size: 18px;
  font-weight: 700;
  display: flex;
  align-items: center;
  gap: 8px;
}
.cam-bottom {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 28px 30px;
}
.shutter {
  width: 84px;
  height: 84px;
  border-radius: var(--r-pill);
  border: 4px solid rgba(255, 255, 255, 0.9);
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  opacity: 0.55;
}
/* 没选模式时快门是"半透明"而不是禁用：按下去要能说出为什么不行 */
.shutter.ready {
  opacity: 1;
}
.shutter-in {
  width: 66px;
  height: 66px;
  border-radius: var(--r-pill);
  background: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
}
.shutter.ready .shutter-in {
  background: radial-gradient(circle at 35% 30%, var(--garnet-hi), var(--garnet) 60%, var(--garnet-d));
}
.shutter:active .shutter-in {
  transform: scale(0.94);
}
.shutter.busy {
  opacity: 0.7;
}
.busy-t {
  color: #fff;
  font-size: 18px;
  font-weight: 700;
}
.gbtn {
  width: 60px;
  height: 60px;
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  font-size: 18px;
}
.gbtn.ghost {
  background: transparent;
}
</style>
