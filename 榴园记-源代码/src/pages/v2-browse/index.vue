<script setup lang="ts">
/**
 * 按片区浏览识别结果。原型的两个 HTML（生长期/病虫害）**合成一页**，
 * 用 `?mode=` 切换（跟 capture 页一个路子）。
 *
 * ⚠️ 数据全是真的：片区 ← `store.blocks`、树 ← `store.trees`、
 *    果 ← `scanOf(shot.id).fruits`。点果子开底部抽屉看原图和结论。
 */
import { computed, ref } from 'vue'
import { onLoad, onShow } from '@dcloudio/uni-app'

/** 底部菜单栏（跟其它 9 个页面同一套） */
const TABS: { t: string; key: string; to: string | null }[] = [
  { t: '首页', key: 'home', to: '/pages/v2-home/index' },
  { t: '果园', key: 'orchard', to: '/pages/v2-orchard/index' },
  { t: '资讯', key: 'market', to: '/pages/v2-news/index' },
  { t: '我的', key: 'mine', to: '/pages/v2-mine/index' },
]

function goTab(i: number) {
  const t = TABS[i]
  if (!t?.to) return
  const pages = getCurrentPages()
  const cur = pages[pages.length - 1]
  if (cur && `/${cur.route ?? ''}` === t.to) return
  uni.reLaunch({ url: t.to })
}

import Icon from '@/components/Icon.vue'
import { useExit } from '@/components/useExit'
import { useCollapse } from '@/components/useCollapse'
import V2Offline from '@/components/V2Offline.vue'
import { refreshAndReload } from '@/store/session'
import V2Nav from '@/components/V2Nav.vue'
import V2TabBar from '@/components/V2TabBar.vue'
import { store, scanOf } from '@/store'
import { scanHeadline, DEFECT_NAME } from '@/domain/fruits'
import type { Fruit } from '@/domain/fruits'
import { stageName } from '@/domain/stages'
import type { ShotMode } from '@/domain/stages'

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


/** 看哪一档：`tree` = 整树生长期，`close` = 近景病虫害。由入口带过来，页面里不再给切 */
const mode = ref<ShotMode>('tree')

/**
 * 空态文案**要按模式说**。
 *
 * ⚠️ 用户反馈"点开病虫害直接就看不到了" —— 其实是因为他**只拍过整树的**，
 *    近景那一档确实是空的。但原来两档都写「还没拍过」，
 *    用户会以为"我明明拍过啊，照片丢了"。
 *    ⚠️ 说清"是哪一档没有"才是如实回答，也告诉他下一步该拍什么。
 */
const emptyTreeHint = computed(() =>
  mode.value === 'close' ? '这株还没有近景照片（病虫害那一档）' : '这株还没有整树照片（生长期那一档）'
)
const emptyBlockHint = computed(() =>
  mode.value === 'close'
    ? '这片地还没建树，也没拍过近景（病虫害那一档）'
    : '这片地还没建树，也没拍过整树（生长期那一档）'
)
// 取什么：路由 query 的 mode（首页两块功能砖分别带 ?mode=tree / ?mode=close）。
// 只认这两个值，其它/缺省一律保留默认 'tree' —— 不猜用户想看哪一档
onLoad((q) => {
  const m = ((q ?? {}) as Record<string, string>).mode
  if (m === 'tree' || m === 'close') mode.value = m
})

/**
 * 展开状态。**默认全收起** —— 片区多的时候一次全展开要滑很久。
 * ⚠️ 用 `useCollapse` 而不是裸 Set：**收起也要有动画**（原来是硬切）。
 *    那里面管着"先把 v-if 留着播完动画再卸载"，跟弹层同一套思路。
 */
const blocksOpen = useCollapse()
const treesOpen = useCollapse()

/** 每次拍摄归属的层级 + id —— 用来把照片挂到片区/树上 */
/** 列表里的一条拍摄：一屏照片 + 它上面识别出的全部果子 */
interface Entry {
  /** 拍摄 id，来自 `store.shots[i].id`，模板里当 key */
  shotId: string
  /** 拍摄时间戳，用来倒序排、也用来算 `shotOn` 那句日期 */
  at: number
  /** 照片地址。空串表示这条拍摄没图，`<image>` 会显示空白 */
  image: string
  /** 这次识别的果子，来自 `scanOf(shotId).fruits` */
  fruits: Fruit[]
}

/** 当前模式下、挂在某个 scope 上的所有拍摄 */
/**
 * 某个层级（树/片区）上、**当前模式**下的全部拍摄，按时间倒序。
 * @param level 挂在哪一层。树页用 'tree'，
 *   'block' 用来捞「拍的时候还没选株」那批
 * @param id 该层级的 id（树 id 或片区 id）
 * @returns 扁平后的 `Entry[]`；没有识别结果的拍摄直接滤掉
 */
function entriesAt(level: 'tree' | 'block', id: string): Entry[] {
  return store.shots
    .filter((s) => s.mode === mode.value && s.scope.level === level && s.scope.id === id && !!scanOf(s.id))
    .sort((a, b) => b.at - a.at)
    .map((s) => ({
      shotId: s.id,
      at: s.at,
      image: s.image ?? '',
      fruits: scanOf(s.id)?.fruits ?? [],
    }))
}

/** 本园子的片区。按 `plotId` 过滤，避免把别的园子的片区列出来 */
const blocks = computed(() => store.blocks.filter((b) => b.plotId === store.plot.id))

/**
 * 某个片区下的树。
 * @param blockId 片区 id，来自 `blocks` 循环项
 * @returns 该片区的树数组；空数组就是还没建树
 */
function treesOf(blockId: string) {
  return store.trees.filter((t) => t.blockId === blockId)
}

/** 某株树下所有拍摄（含挂在该株上的） */
function entriesOfTree(treeId: string): Entry[] {
  return entriesAt('tree', treeId)
}

/** 整片区的统计：把该片区下所有拍摄的果子摊平 */
/**
 * 顶部四格概览。
 * 输入：`blocks` → 每片区的 `treesOf` 与 `entriesAt`，把拍摄摊平后数果子。
 * 输出：`{ blocks, trees, fruits, need, ok }`；`need` 是有缺陷的果数，`ok` 是健康果数。
 * ⚠️ 只统计**当前模式**的拍摄 —— 病虫害档不该混进生长期的果。
 */
const stats = computed(() => {
  let fruits = 0
  let need = 0
  let ok = 0
  for (const b of blocks.value) {
    const all: Entry[] = [...entriesAt('block', b.id)]
    for (const t of treesOf(b.id)) all.push(...entriesOfTree(t.id))
    for (const e of all) {
      fruits += e.fruits.length
      for (const f of e.fruits) (hasDefect(f) ? need++ : ok++)
    }
  }
  return { blocks: blocks.value.length, trees: store.trees.length, fruits, need, ok }
})

/** 片区摘要里那句统计 */
/**
 * 片区行下面那行小字。
 * @param blockId 片区 id
 * @returns 形如「3 株 · 12 个果」。树数和果数都实算，没有果也照实说 0
 */
function blockSummary(blockId: string): string {
  const ts = treesOf(blockId)
  let n = 0
  for (const t of ts) for (const e of entriesOfTree(t.id)) n += e.fruits.length
  for (const e of entriesAt('block', blockId)) n += e.fruits.length
  return `${ts.length} 株 · ${n} 个果`
}

/**
 * 树行下面那行小字。
 * @param treeId 树 id
 * @returns 「结论 · N 个果 · M月D日拍」；这株一次没拍过就返回「还没拍过」
 */
function treeSummary(treeId: string): string {
  const es = entriesOfTree(treeId)
  const n = es.reduce((a, e) => a + e.fruits.length, 0)
  if (!es.length) return '还没拍过'
  const h = scanHeadline(es[0].fruits)
  const when = new Date(es[0].at).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
  const head = h.kind === 'disease' ? (h.disease ?? '没结论') : h.kind === 'stage' && h.stage ? stageName(h.stage) : '没结论'
  return `${head} · ${n} 个果 · ${when}拍`
}

/** 有没有判出缺陷。⚠️ `defects` 是 **null**（没判过）不是空数组，直接 .length 会炸 */
/**
 * 检测框在照片上的位置。框是**归一化**的（相对原图 0~1），直接用百分比，
 * 跟图片显示多大无关 —— 所以图片按 `widthFix` 缩放后框仍然对得上。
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
 * 这颗果判出缺陷没有。
 * @param f 果子，来自 `scanOf(shotId).fruits`
 * @returns 有缺陷 true
 * ⚠️ `defects` 是 **null**（没判过）不是空数组，直接 `.length` 会炸
 */
function hasDefect(f: Fruit): boolean {
  return !!f.defects && f.defects.length > 0
}

/** 果子上那行小字：生长期给期别，病虫害给病名/健康 */
function fruitLabel(f: Fruit): string {
  if (mode.value === 'close') {
    if (!hasDefect(f)) return f.defects === null ? '没判' : '健康'
    return (f.defects ?? []).map((d) => DEFECT_NAME[d]).join('、')
  }
  return f.stage ? stageName(f.stage) : '没判'
}

/* ── 结果弹窗 ── */
/** 抽屉里正在看的那颗果。`null` = 还没点过；`treeLabel` 是「片区 · 树」那串面包屑 */
const sheet = ref<{ entry: Entry; fruit: Fruit; index: number; treeLabel: string } | null>(null)
/** 抽屉是否可见。关的时候先播离场动画再置 false（见 `closeSheet`） */
const sheetOn = ref(false)
/** 离场：先播动画再卸载 */
const { leaving: sheetLeaving, withExit } = useExit()

/**
 * 点一颗果，开底部抽屉。
 * @param e 这果所属的那条拍摄（拿 `image` 和 `at`）
 * @param f 果子本身，来自 `entriesAt` 返回的 `fruits`
 * @param i 果在本次拍摄里的序号（从 1 开始，界面上显示的那个数字）
 * @param treeLabel 归属文案，模板传「片区名 · 树编号」或片区名
 * @sideEffect 写 `sheet` 并把 `sheetOn` 置真
 */
function openFruit(e: Entry, f: Fruit, i: number, treeLabel: string) {
  sheet.value = { entry: e, fruit: f, index: i, treeLabel }
  sheetOn.value = true
}
/**
 * 关弹层。⚠️ **不是直接把 `sheetOn` 置假** —— 那样节点立刻卸载，
 * 离场动画根本没机会播（`useExit` 的说明里有完整原因）。
 */
function closeSheet() {
  withExit(() => {
    sheetOn.value = false
  })
}

/**
 * 抽屉大标题那句结论。
 * 输入：`sheet.fruit` → `scanHeadline`（病虫害给病名，生长期给期别名）。
 * 输出：给不出结论时是「没给结论」/「没结论」，不复用别的果的判断。
 */
const headline = computed(() => {
  const s = sheet.value
  if (!s) return ''
  const h = scanHeadline([s.fruit])
  if (h.kind === 'disease') return h.disease ?? '没结论'
  if (h.kind === 'stage' && h.stage) return stageName(h.stage)
  return '没给结论'
})

/** 抽屉里那句拍摄日期（`YYYY/M/D`）。没开抽屉时返回空串 */
function shotOn(): string {
  const s = sheet.value
  if (!s) return ''
  const d = new Date(s.entry.at)
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}
</script>

<template>
  <view class="page">
    <!-- ⚠️ 标题跟入口走：首页「生长期」进来看的是整树、判期别；「病虫害」进来是近景、看病斑。
         原来写死"识别结果"，两个入口点进来都是同一个标题，用户会以为点错了。 -->
    <V2Nav overlay :title="mode === 'close' ? '病虫害' : '生长期'" />

    <scroll-view class="scroll" scroll-y>
      <view class="body">
        <!--
          ⚠️ 连不上后端时的提示（见 `components/V2Offline.vue`）。
             实测：停掉后端再打开这页，原来显示的是「0 株树 | 0 个果」——
             **看着像"你没有树"**，农户会以为账本没了。
             首页早就做了这件事（它的注释写着"没连上却显示一份有数据的界面，
             是最坏的一种误导"），但只有首页做了。
        -->
        <V2Offline @retry="retryLoad" />

        <!-- ⚠️ 2026-10-14 **去掉了顶部那张"生长期/病虫害"切换卡**（用户要求）。
             模式改由**入口决定**：首页那两块功能砖分别带 `?mode=tree` / `?mode=close`，
             进来就固定了，页面里不再给切换 —— 少一层选择，也不会串模式。 -->
        <!-- 概览 -->
        <view class="sum">
          <view class="sum-i"><text class="sum-n">{{ stats.blocks }}</text><text class="sum-l">片区</text></view>
          <view class="sum-i"><text class="sum-n">{{ stats.trees }}</text><text class="sum-l">株树</text></view>
          <view class="sum-i"><text class="sum-n">{{ stats.fruits }}</text><text class="sum-l">个果</text></view>
          <view class="sum-i">
            <text class="sum-n warn">{{ stats.need }}</text>
            <text class="sum-l">{{ mode === 'close' ? '有病' : '要处理' }}</text>
          </view>
        </view>

        <view class="sec-h">
          <text class="sec-t">按片区看</text>
          <text class="sec-s">点片区展开树，点树看果</text>
        </view>

        <!-- 片区 -->
        <view v-for="b in blocks" :key="b.id" class="blk">
          <view hover-class="pressed" class="blk-h" @click="blocksOpen.toggle(b.id)">
            <Icon name="chevron-right" :size="20" class="caret" :class="{ open: blocksOpen.isOpen(b.id) }" />
            <view class="blk-n">
              <text class="blk-name">{{ b.name }}</text>
              <text class="blk-sub">{{ b.cultivar ?? '没写品种' }} · {{ blockSummary(b.id) }}</text>
            </view>
          </view>

          <view
            v-if="blocksOpen.isOpen(b.id)"
            class="blk-b"
            :class="blocksOpen.isLeaving(b.id) ? 'expand-out' : 'expand-in'"
          >
            <view v-for="t in treesOf(b.id)" :key="t.id" class="tree">
              <view hover-class="pressed" class="tree-h" @click="treesOpen.toggle(t.id)">
                <Icon name="chevron-right" :size="18" class="caret" :class="{ open: treesOpen.isOpen(t.id) }" />
                <view class="blk-n">
                  <text class="tree-name">{{ t.label }}</text>
                  <text class="blk-sub">{{ treeSummary(t.id) }}</text>
                </view>
              </view>

              <view
                v-if="treesOpen.isOpen(t.id)"
                class="tree-b"
                :class="treesOpen.isLeaving(t.id) ? 'expand-out' : 'expand-in'"
              >
                <view v-if="!entriesOfTree(t.id).length" class="empty">
                  <text>{{ emptyTreeHint }}</text>
                </view>
                <template v-for="e in entriesOfTree(t.id)" :key="e.shotId">
                  <view class="fruits">
                    <view
                      v-for="(f, i) in e.fruits"
                      :key="i"
                      class="fruit"
                      hover-class="pressed"
                      :hover-start-time="0"
                      :hover-stay-time="120"
                      @click="openFruit(e, f, i + 1, `${b.name} · ${t.label}`)"
                    >
                      <view class="thumb">
                        <image class="thumb-img" :src="e.image" mode="aspectFill" />
                        <text class="thumb-i">{{ i + 1 }}</text>
                      </view>
                      <text class="fruit-l">{{ fruitLabel(f) }}</text>
                    </view>
                  </view>
                </template>
              </view>
            </view>

            <!-- 直接挂在片区上的（还没建树时拍的） -->
            <view v-if="entriesAt('block', b.id).length" class="tree">
              <view class="tree-h static">
                <Icon name="info" :size="18" class="caret" />
                <view class="blk-n">
                  <text class="tree-name">挂在片区上的</text>
                  <text class="blk-sub">拍的时候还没选株</text>
                </view>
              </view>
              <view class="tree-b">
                <view v-for="e in entriesAt('block', b.id)" :key="e.shotId" class="fruits">
                  <view
                    v-for="(f, i) in e.fruits"
                    :key="i"
                    class="fruit"
                    hover-class="pressed"
                    :hover-start-time="0"
                    :hover-stay-time="120"
                    @click="openFruit(e, f, i + 1, b.name)"
                  >
                    <view class="thumb">
                      <image class="thumb-img" :src="e.image" mode="aspectFill" />
                      <text class="thumb-i">{{ i + 1 }}</text>
                    </view>
                    <text class="fruit-l">{{ fruitLabel(f) }}</text>
                  </view>
                </view>
              </view>
            </view>

            <view v-if="!treesOf(b.id).length && !entriesAt('block', b.id).length" class="empty">
              <text>{{ emptyBlockHint }}</text>
            </view>
          </view>
        </view>
      </view>
    </scroll-view>

    <!-- ══ 结果弹窗（底部抽屉） ══ -->
    <!-- ⚠️ `sheet-mask-in` / `sheet-in` 是全局的出场动画（见 App.vue）。
             加之前这个弹层是"啪"地硬出现 —— 全项目一个弹层都没有出场动画。 -->
      <view
        v-if="sheetOn"
        class="mask"
        :class="sheetLeaving ? 'sheet-mask-out' : 'sheet-mask-in'"
        @click="closeSheet"
      >
      <view class="sheet" :class="sheetLeaving ? 'sheet-out' : 'sheet-in'" @click.stop>
        <view class="grip" />
        <view class="sheet-h">
          <text class="sheet-t">识别结果</text>
          <view hover-class="pressed-shrink" class="sheet-x" @click="closeSheet"><Icon name="close" :size="22" /></view>
        </view>
        <!--
          ⚠️ **用普通 view 承载滚动，不要 `<scroll-view>`**。
             uni 那层 `<scroll-view>` 实测**不激活滚动**：
             `.uni-scroll-view` 的 `overflow-y` 是 `visible`、高度还比父级高，
             内容直接被外层裁掉 —— 症状就是"**没法往下翻**"（用户截图指出）。
             普通 view + `overflow-y: auto` 在 H5 / WebView 都原生生效。
        -->
        <view class="sheet-b">
          <view class="r-tags">
            <text class="tag ok">很确定</text>
            <text class="tag">图上 {{ sheet?.entry.fruits.length ?? 0 }} 个果</text>
            <text class="tag">{{ sheet?.treeLabel }}</text>
          </view>
          <view class="r-big">
            <text class="r-stage">{{ headline }}</text>
            <!-- ⚠️ 原来这里写着"病害分类器给的结论/生育期检测器给的整树结论"——
                 是技术口径，不是农户要的信息，删掉。 -->
          </view>
          <view class="r-stats">
            <view class="r-stat"><text class="r-n">{{ sheet?.entry.fruits.length ?? 0 }}</text><text class="r-l">个果</text></view>
            <view class="r-stat"><text class="r-n">{{ sheet && hasDefect(sheet.fruit) ? 1 : 0 }}</text><text class="r-l">{{ mode === 'close' ? '有病' : '要处理' }}</text></view>
            <view class="r-stat"><text class="r-n">{{ sheet && hasDefect(sheet.fruit) ? 0 : 1 }}</text><text class="r-l">{{ mode === 'close' ? '健康' : '可以采' }}</text></view>
          </view>
          <text class="r-cap">原图与检测框 · {{ shotOn() }}</text>
          <view class="r-photo">
            <image class="r-img" :src="sheet?.entry.image" mode="widthFix" />
            <!--
              ⚠️ **标题写着"检测框"，这里就必须真画**。
                 之前只有 `<image>`，一个框都没画 —— 标题在说假话。
                 框是**归一化**的（相对原图 0~1），直接用百分比定位，
                 所以图片按 `widthFix` 缩放后框仍然对得上。
                 写法跟 `result/index.vue` 一致（那边早就有，这边漏了）。
            -->
            <view
              v-for="f in sheet?.entry.fruits ?? []"
              :key="f.id"
              class="dbox"
              :class="{ bad: hasDefect(f) }"
              :style="boxStyle(f.box)"
            >
              <text class="dbox-n">{{ f.index }}</text>
            </view>
          </view>
          <view v-if="sheet?.fruit.sizeGrade" class="r-extra">
          </view>
        </view>
      </view>
    </view>

    <!-- ⚠️ 2026-10-14：原来这里挂的是 **v1 的 AppTabBar**（园子/知识/提醒/我的），
         跟其它 9 个页面的 V2TabBar 不是一套。删旧页面时一起换掉 ——
         AppTabBar 指向的四个页面全在删除名单里，留着就是个死链菜单。 -->
    <V2TabBar :tabs="TABS" :active="1" mode="tree" @change="goTab" />
  </view>
</template>


<style scoped>
.page {
  height: 100vh;
  display: flex;
  flex-direction: column;
  /* 透明 —— 让全局底图透上来（见 App.vue 的 page::before） */
  background: transparent;
}
.nav-btn.ghost {
  box-shadow: none;
  background: none;
}
.nav-btn.cam {
  background: var(--primary);
  color: #fff;
}
.scroll {
  flex: 1;
  overflow: hidden;
}
.body {
    /* ⚠️ 2026-10-14 统一页边距：横向 16、上 8、下 24。
     原来是 0/6/14/18/40 各写各的，切页时第一张卡片的位置会跳。 */
  /* ⚠️ **底部 120 不是随手写的**：
       悬浮菜单栏是 `position: absolute; bottom: 5px`、约 53px 高，
       它在**视口底部**占了约 58px。这里原来只留 24px ——
       滚到底时**最后一块内容有 34px 压在菜单栏底下**（算术可推，v2-weather 的
       「未来7天预报」就是被压住的那个）。
       ⚠️ 出处：`docs/需求说明书.md` §3.3「内容 `padding: 8px 16px 120px`
          （底部留位给悬浮栏）」—— 这一页当时漏改了。
       ⚠️ 跟四个 tab 页（首页/果园/资讯/我的）现在是同一个值。 */
    padding: calc(var(--nav-h) + 8px) 16px 120px;
}

/* 模式切换 */
.seg {
  display: flex;
  gap: 6px;
  background: var(--card);
  border-radius: 12px;
  padding: 4px;
  box-shadow: var(--shadow-soft);
}
.seg-i {
  flex: 1;
  text-align: center;
  padding: 11px 0;
  border-radius: 9px;
  font-size: 16px;
  font-weight: 600;
  color: var(--muted);
}
.seg-i.on {
  background: var(--primary);
  color: #fff;
}

/* 概览 */
.sum {
  display: flex;
  margin-top: 6px;
  background: var(--card);
  border-radius: var(--r-btn);
  padding: 14px 8px;
  box-shadow: var(--shadow-soft);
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

.sec-h {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin: 20px 0 10px;
}
.sec-t {
  font-size: 18px;
  font-weight: 700;
  color: var(--ink);
}
.sec-s {
  font-size: 13px;
  color: var(--muted);
}

/* 片区 */
.blk {
  background: var(--card);
  border-radius: 16px;
  box-shadow: var(--shadow-soft);
  margin-bottom: 10px;
  overflow: hidden;
}
.blk-h,
.tree-h {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 15px;
  min-height: 56px;
}
.tree-h {
  padding: 12px;
  min-height: 52px;
  background: var(--surface);
  border-radius: 12px;
  margin: 10px 0;
}
.tree-h.static {
  background: var(--line2);
}
.caret {
  color: var(--faint);
  flex: none;
  transition: transform 200ms ease-out;
}
.caret.open {
  transform: rotate(90deg);
}
.blk-n {
  flex: 1;
  min-width: 0;
}
.blk-name {
  display: block;
  font-size: 17px;
  font-weight: 700;
  color: var(--ink);
}
.tree-name {
  display: block;
  font-size: 16px;
  font-weight: 600;
  color: var(--ink);
}
.blk-sub {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-top: 2px;
}
.blk-b {
  padding: 0 15px 8px;
  border-top: 1px solid var(--line2);
}
.tree-b {
  padding: 0 12px 4px;
}

/* 果子 */
.fruits {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  padding: 6px 0 10px;
}
.fruit {
  width: 30%;
  box-sizing: border-box;
}
.thumb {
  position: relative;
  width: 100%;
  height: 88px;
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
.empty {
  padding: 14px 0;
  font-size: 13px;
  color: var(--muted);
}

/* ══ 结果弹窗：底部抽屉 ══ */
.mask {
  position: fixed;
  left: 0;
  right: 0;
  top: 0;
  bottom: 0;
  background: rgba(19, 78, 74, 0.45);
  z-index: 50;
  display: flex;
  align-items: flex-end;
}
.sheet {
  width: 100%;
  max-height: 92vh;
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
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--line2);
}
.sheet-t {
  flex: 1;
  font-size: 18px;
  font-weight: 700;
  color: var(--ink);
}
.sheet-x {
  width: 44px;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--ink2);
}
.sheet-b {
  flex: 1;
  /* ⚠️ 普通 view 承载滚动（不再是 scroll-view），必须给**确定高度**才滚得动 */
  -webkit-overflow-scrolling: touch;
  /* ⚠️ **用 height 不用 max-height** —— 实测 max-height 时滚动容器
     clientHeight 等于 scrollHeight，滚动不激活，内容被外层裁掉，
     症状就是"没法往下翻"。`84vh` 在父级 `.sheet`（max-height 88vh）之内留了余量。 */
  height: 84vh;
  /* ⚠️ **`min-height: 0` 不能省** —— flex 子项默认 `min-height: auto`，
     不肯缩到内容高度以下，滚动容器就永远滚不动。 */
  min-height: 0;
  /* ⚠️ 底边 70px：底部菜单栏是**悬浮**的，不留白最后一条内容会被压在玻璃下面。 */
  padding: 0 0 70px;
  /* ⚠️ **`overflow` 必须写在最后** —— 简写 `overflow: hidden` 会把
     `overflow-y: auto` 整个覆盖回去，结果只有程序改 scrollTop 能动、手指滑不动。 */
  overflow-x: hidden;
  overflow-y: auto;
}

.r-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 14px 16px 0;
}
.tag {
  font-size: 12px;
  padding: 4px 10px;
  border-radius: var(--r-pill);
  background: var(--line2);
  color: var(--ink2);
}
.tag.ok {
  background: var(--primary-soft);
  color: var(--primary-dark);
}
.r-big {
  padding: 10px 16px 14px;
}
.r-stage {
  display: block;
  font-size: 32px;
  font-weight: 800;
  letter-spacing: -0.02em;
  line-height: 1.15;
  color: var(--ink);
}
.r-sub {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-top: 5px;
}
.r-stats {
  display: flex;
  border-top: 1px solid var(--line2);
  border-bottom: 1px solid var(--line2);
}
.r-stat {
  flex: 1;
  text-align: center;
  padding: 14px 0;
  border-right: 1px solid var(--line2);
}
.r-stat:last-child {
  border-right: none;
}
.r-n {
  display: block;
  font-size: 22px;
  font-weight: 700;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}
.r-l {
  display: block;
  font-size: 12px;
  color: var(--muted);
  margin-top: 3px;
}
.r-cap {
  display: block;
  padding: 16px 16px 8px;
  font-size: 14px;
  color: var(--muted);
}
.r-photo {
  margin: 0 16px;
  border-radius: var(--r-btn);
  overflow: hidden;
  border: 2px solid var(--cta);
  /* ⚠️ **检测框的定位基准** —— 没有它，框会跑到整页上去 */
  position: relative;
}
/* 检测框。⚠️ 绝对定位的百分比相对**内边距盒**算（不含 border），
   所以上面那 2px 边框不会让框偏掉。 */
/* ⚠️ **取值跟 `result/index.vue` 一字不差**（那边早就有这套框）。
   两处是同一件东西，抄第二份是为了不动老页面；
   真要改样式，**两个文件一起改**（或者哪天抽成一个组件）。 */
.dbox {
  position: absolute;
  border: 2px solid var(--primary);
  border-radius: 6px;
  box-sizing: border-box;
  pointer-events: none;
}
.dbox.bad {
  border-color: var(--attn);
  border-width: 3px;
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
.r-img {
  width: 100%;
  display: block;
}
.r-extra {
  padding: 12px 16px 20px;
  font-size: 15px;
  color: var(--ink2);
}
</style>
