<script setup lang="ts">
/**
 * 资讯页。照原型的 news.html 重做。
 *
 * 转的时候丢的：Tailwind / Font Awesome 全去；ECharts 折线图跑不动，
 * 改成用 view 画的柱状图（只画形状、按区间归一化，没有 tooltip）；
 * 广告图的外链换成渐变色块（外链在 APK 里加载不出来）。
 * ⚠️ **这一页原来整片都是编的**：走势图、xxxx/xxxx的产地价、三个"采购商"
 *    的聊天记录（真人名字、真报价），后来资讯又换成写死的示例文章。
 *    现在：资讯和行情都来自后台**签名的包**（`store.kb`），拿不到就如实说"还没有"；
 *    采购商消息没有后端，**整段删掉**。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'

import Icon from '@/components/Icon.vue'
import { store } from '@/store'
import V2TabBar from '@/components/V2TabBar.vue'
import { coverOf } from '@/domain/covers'

/** 底部菜单栏的四格。`key` 只给 V2TabBar 判断图标，`to` 是 reLaunch 的目标页 */
const TABS: { t: string; key: string; to: string }[] = [
  { t: '首页', key: 'home', to: '/pages/v2-home/index' },
  { t: '果园', key: 'orchard', to: '/pages/v2-orchard/index' },
  { t: '资讯', key: 'market', to: '/pages/v2-news/index' },
  { t: '我的', key: 'mine', to: '/pages/v2-mine/index' },
]
/** 当前高亮的是第几格（资讯页固定 2），传给 `V2TabBar` 的 `active` */
const active = ref(2)

/**
 * 切底部 Tab。
 * @param i 目标格下标，来自 `V2TabBar` 的 `change` 事件
 * @returns 无
 * @sideEffect reLaunch 到目标页；已经在那一页就直接返回（省一次白闪）
 */
function goTab(i: number) {
  const t = TABS[i]
  if (!t) return
  const pages = getCurrentPages()
  const cur = pages[pages.length - 1]
  if (cur && `/${cur.route ?? ''}` === t.to) return
  uni.reLaunch({ url: t.to })
}

/** 回首页。已经在首页时不再 reLaunch（会白闪一下） */
/**
 * 左上角那颗。
 * ⚠️ 行为也跟着改：**有上一页就退，没有才回首页**
 *    （从链接直接进来时没有历史，不能什么都不做）。
 * ⚠️ 这两页（资讯/我的）是从底部菜单栏 `reLaunch` 进来的，
 *    正常情况下没有上一页 —— 所以实际上多数时候还是回首页，
 *    但**从别处 navigateTo 进来时能正确返回**，不会再"按了没反应"。
 * @returns 无
 * @sideEffect 有历史就 navigateBack，否则 reLaunch 回首页
 */
function goBack() {
  if (getCurrentPages().length > 1) {
    uni.navigateBack()
    return
  }
  uni.reLaunch({ url: '/pages/v2-home/index' })
}

/**
 * 头条：**后台发过的文章里最新那一篇**。
 *
 * ⚠️ 这一块原来是三张编的广告（"限时特惠 xx软籽石榴 5折起""活动时间 10.20-10.31"
 *    "NFC 石榴汁 首单立减 ¥20"）—— 折扣、日期、价格全是编的，压的还是示例素材图。
 *    下面"销售渠道"那四格（线下批发 ¥8.5/斤、电商 ¥12.8/斤…）同样是编的价。
 *    农户会拿这些数字去谈生意，所以**整块删掉**，换成真发过的头条。
 *    现在只留两样：真发过的文章、站里真录过的行情。
 */
/**
 * 头条显示哪一篇。
 * ⚠️ **必须跟圆点转的是同一篇**：之前卡片恒显示 articles[0]、圆点却在轮 hi，
 *    两篇以上时圆点指向第 2 篇、点卡片进的却是第 1 篇（用户截图指出）。
 */
const headline = computed(() => articles.value[hi.value] ?? articles.value[0] ?? null)
/** 当前头条是第几篇。定时器每 3600ms 加一取模，圆点高亮也跟着它 */
const hi = ref(0)
let timer: ReturnType<typeof setInterval> | null = null
// 取什么：这里不取数，只起轮播定时器；文章本身来自 `store.kb.notices`。
// 没有文章时定时器空转（不报错，卡片整块不显示）。
onMounted(() => {
  // ⚠️ 只有真发过文章才轮播。没有头条时 `% 0` 是 NaN，卡片会卡成空白
  timer = setInterval(() => {
    if (articles.value.length === 0) return
    hi.value = (hi.value + 1) % articles.value.length
  }, 3600)
})
// 离开页面必须清定时器，否则切走之后还在后台改 `hi`
onUnmounted(() => {
  if (timer) clearInterval(timer)
})

/* ③ 价格走势 */
/**
 * 行情：**站里录的那几条**（签名包里的 `market`）。
 *
 * ⚠️ 原来这里有：一张走势图（`SERIES` 三组写死的数字 + 假的"历史最高/30日均价"）、
 *    一张五个产地的价格表（xxxx、xxxx…我们没有这些行情源）、
 *    还有三个"采购商"的消息（华润万家、鲜果优选 —— 连人名和起批量都是编的）。
 *    这些比没有更糟：农户会拿假价格去谈真生意。
 * ⚠️ 现在只显示**数据里真有的两样**：当前价、相比上次的涨跌。
 *    "没有可比"（只录过一次）显示 `—`，不是 `0`。
 */
const market = computed(() => store.kb.market)
/** 行业资讯 = 后台发过的文章类内容 */
const articles = computed(() => store.kb.notices.filter((n) => n.kind === 'article'))

/* ⑥ 行业资讯 */
/**
 * 打开发表过的某一篇。
 * ⚠️ 文章列表现在来自**签名包**（`articles`），不再是页面里写死的那份示例数据。
 * @param id 文章 id，来自标题/卡片上的 `a.id`
 * @sideEffect navigateTo 到 `v2-article`，由那页按 id 取正文
 */
function openArticle(id: string) {
  uni.navigateTo({ url: `/pages/v2-article/index?id=${id}` })
}
</script>

<template>
  <view class="page">
    <!-- ① 顶部：品牌 + 通知 + 搜索 -->
    <!-- ⚠️ 2026-10-14 用户要求：去掉「石榴行情 / Pomegranate Market」那排字，
         左边统一用**房子**回首页，标题**居中**，**铃铛去掉**（只留搜索）。 -->
    <view class="top">
      <view class="act" hover-class="pressed" :hover-start-time="0" :hover-stay-time="120" @click="goBack">
        <Icon name="chevron-left" :size="20" />
      </view>
      <text class="top-t">资讯</text>
      <!-- ⚠️ 搜索还没做 —— 不放一个点了只弹"还没做"的放大镜。
           留白比假入口好：农户不会去点一个不存在的功能。 -->
      <view class="act act-ghost" />
    </view>

    <scroll-view class="scroll" scroll-y>
      <view class="body">
        <!-- ② 头条（后台发过的） -->
        <!-- ⚠️ 这里原来有三张编的广告（假折扣、假日期、示例图）和四格编的渠道价。
             现在只显示真发过的文章；一篇都没有就整块不显示 -->
        <view
          v-if="headline !== null"
          class="ad"
          hover-class="pressed"
          @click="openArticle(headline.id)"
        >
          <image class="ad-bg" :src="coverOf(headline.tag, headline.title).file" mode="aspectFill" />
          <view class="ad-veil" />
          <text class="ad-tag">{{ headline.tag ?? '农事资讯' }}</text>
          <text class="ad-t">{{ headline.title }}</text>
          <text class="ad-s">{{ headline.summary }}</text>
          <text class="ad-x">{{ headline.publishedOn }} · 约 {{ headline.minutes }} 分钟</text>
          <view v-if="articles.length > 1" class="dots">
            <view v-for="(a, i) in articles" :key="a.id" class="dot" :class="{ on: i === hi }" />
          </view>
        </view>

        <!-- ④ 收购行情（站里录的） -->
        <view class="head">
          <text class="h2"><text class="h2-f">收</text>购行情</text>
          <text v-if="market !== null" class="more">{{ market.asOf }}</text>
        </view>
        <!-- ⚠️ 这一块原来是三块编的东西：走势图（写死的三组数字 + 假的"历史最高"）、
             五个产地的价格表（含"xx·本地 ¥6.50"）、三条"采购商"聊天（真人名 + 真报价）。
             现在只显示站里真录过的；没录过就说没有 -->
        <view v-if="market === null" class="empty">
          <text>站里还没有录过行情</text>
        </view>
        <!-- ⚠️ 行和表头**必须同列**：上一版表头 5 格、数据 4 格，
             加上 flex 行没有列宽，于是"行列对不上、字挤在一起"（用户截图指出）。
             现在用 grid 固定 3 列，品种和等级合成一格（等级做第二行小字）。 -->
        <view v-else class="tbl">
          <view class="tr th">
            <text class="td">品种 / 等级</text>
            <text class="td r">价格</text>
            <text class="td r">相比上次</text>
          </view>
          <view v-for="x in market.items" :key="x.variety + (x.grade ?? '') + x.unit" class="tr">
            <view class="td">
              <text class="td-n">{{ x.variety }}</text>
              <text v-if="x.grade" class="td-o">{{ x.grade }}</text>
            </view>
            <text class="td r">{{ x.price }} {{ x.unit }}</text>
            <text class="td r" :class="x.change === null ? '' : x.change > 0 ? 'up' : 'down'">
              {{ x.change === null ? '—' : (x.change > 0 ? '+' : '') + x.change }}
            </text>
          </view>
        </view>
        <!-- ⚠️ 这句话**必须留**（数据分档：站里录的批发价 ≠ 你的卖价），
             但不必做成黄字警示 —— 改成灰色脚注，位置和字重都降下来 -->
        <view v-if="market !== null" class="src-note">
          <text class="src-note-t">站里 {{ market.asOf }} 录入 · 批发市场参考价，不是各地零售价</text>
        </view>

        <!-- ⑦ 行业资讯 -->
        <view class="head"><text class="h2"><text class="h2-f">行</text>业资讯</text><!-- ⚠️ 这一页的行业资讯列出的就是全部，没有"更多"可去 -->
        <text class="more muted-more">共 {{ articles.length }} 篇</text></view>
        <view
          v-for="a in articles"
          :key="a.id"
          class="art"
          hover-class="pressed"
          :hover-start-time="0"
          :hover-stay-time="120"
          @click="openArticle(a.id)"
        >
          <!-- ⚠️ 不放配图：包里只有文字（后台没有上传图片的流程） -->
          <view class="art-b">
            <text class="art-t">{{ a.title }}</text>
            <text class="art-s">{{ a.summary }}</text>
            <view class="art-m">
              <text class="art-tag">{{ a.tag ?? '农事资讯' }}</text>
              <text class="art-time">{{ a.publishedOn }} · 约 {{ a.minutes }} 分钟</text>
            </view>
          </view>
        </view>
      </view>
    </scroll-view>

    <V2TabBar :tabs="TABS" :active="active" mode="tree" @change="goTab" />
  </view>
</template>

<style scoped>
/* 占位（搜索未做时保持标题居中，不显示一个假按钮） */
.act-ghost {
  opacity: 0;
  pointer-events: none;
}
/* 「共 N 篇」：不是可点的"更多"，用弱化色 */
.muted-more {
  color: var(--faint);
  font-size: 13px;
}

.page {
  height: 100vh;
  display: flex;
  flex-direction: column;
  /* 透明 —— 让全局底图透上来（见 App.vue 的 page::before） */
  background: transparent;
}

/* 顶部 */
/* ⚠️ 2026-10-14 改成左中右三段：房子(左) · 标题(居中) · 搜索(右)。
   标题用**绝对定位居中**，不受左右按钮宽度影响（两边不等宽时 flex 居中会偏）。 */
/* ⚠️ 2026-10-14 统一页眉高度 **56px**（跟 V2Nav 一样）。
   原来三个自定义页眉各是 74 / 64，而 V2Nav 是 56 ——
   第一张卡片的起始位置每页最多差 18px，切页时能看出跳动。
   `height` + `box-sizing` 写死，内部元素再高也不会把页眉撑大。 */
/**
 * 顶部页眉 —— **浮在内容上 + 毛玻璃 + 羽化**。
 *
 * ⚠️ **必须 absolute**：relative 时页眉占 56px 文档流，滚动区从它下面开始，
 *    内容到不了页眉底下 → 玻璃没有东西可模糊。
 * ⚠️ 代价是第一个区块会被压住 —— 所以 `.body` 的 `padding-top` 也要加 `--nav-h`，
 *    两处成对改（只改一处就是"内容被页眉盖住"）。
 */
.top {
  flex: none;
  /* ⚠️ 高度用全局变量，别写死 —— `.body` 的 padding-top 跟着它 */
  height: var(--nav-h);
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  box-sizing: border-box;
}

/**
 * 玻璃底。⚠️ 用 `::before` 不直接设在 `.top` 上 ——
 *    下面的羽化 mask 会连子元素一起作用，设在 `.top` 上会把标题、搜索框也渐变掉。
 */
.top::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 0;
  background: rgba(255, 252, 244, 0.38);
  -webkit-backdrop-filter: blur(32px) saturate(1.9);
  backdrop-filter: blur(32px) saturate(1.9);
  /* 羽化：0→45% 全实（留够模糊厚度），45→100% 渐隐 */
  -webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 45%, transparent 100%);
  mask-image: linear-gradient(to bottom, #000 0%, #000 45%, transparent 100%);
}

/* ⚠️ 页眉里的文字/按钮压在玻璃之上，不然被半透明底盖住会发灰 */
.top > .act,
.top > .brand,
.top > .search {
  position: relative;
  z-index: 1;
}
.top-t {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  font-size: 19px;
  font-weight: 700;
  color: var(--ink);
}
.act {
  width: 40px;
  height: 40px;
  border-radius: var(--r-pill);
  color: var(--ink2);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
  /* ⚠️ **液态玻璃**。
     半透明奶油底 + 背景模糊 —— 底图会透过来（虚化），跟菜单栏一个质感。
     阴影比菜单栏轻一档：这几个是 40px 的小件，用菜单栏那套会显得发飘。 */
  background: rgba(255, 252, 244, 0.38);
  -webkit-backdrop-filter: blur(16px) saturate(1.7);
  backdrop-filter: blur(16px) saturate(1.7);
  border: 1px solid rgba(255, 255, 255, 0.5);
  box-shadow:
    0 6px 14px rgba(72, 66, 48, 0.08),
    0 1px 3px rgba(72, 66, 48, 0.05),
    inset 0 1px 2px rgba(255, 255, 255, 0.85);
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

/* 广告 */
.ad {
  position: relative;
  border-radius: 18px;
  padding: 18px;
  /* ⚠️ 头条要够高：文字压在大图上，太矮会显得局促 */
  min-height: 176px;
  box-shadow: var(--shadow-soft-lg);
  /* ⚠️ **必须 hidden** —— 图片和遮罩都要被圆角裁掉 */
  overflow: hidden;
}
/**
 * 头条的大图：**绝对定位铺满整卡**。
 * ⚠️ 这两条（`.ad-bg` / `.ad-veil`）被我在清理旧广告块时一起删了，
 *    但模板还在用 —— 结果照片按**原始尺寸**排进卡片，
 *    白字落在浅色底上直接看不见（用户截图）。
 */
.ad-bg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
/* 深色遮罩：保证白字在任何照片上都读得清（品牌绿，不是纯黑） */
.ad-veil {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    to right,
    rgba(27, 90, 57, 0.9) 0%,
    rgba(27, 90, 57, 0.62) 52%,
    rgba(27, 90, 57, 0.18) 100%
  );
}
/* ⚠️ 文字/圆点要压在照片和遮罩之上（绝对定位元素会压普通流内容） */
.ad > text,
.dots {
  position: relative;
  z-index: 1;
}
/* 图片打底。⚠️ 铺满、置底 */
/* 同色遮罩：保证白字对比度。⚠️ 不做遮罩的话浅色照片上白字读不出来 */
/* 广告文字都在遮罩之上 */
.ad-tag,
.ad-t,
.ad-s,
.ad-x,
.dots {
  position: relative;
  z-index: 2;
}
.a1 {
  background: var(--ad-1);
}
.a2 {
  background: var(--ad-2);
}
.a3 {
  background: var(--ad-3);
}
/* 遮罩用各自的主色压 72% —— 既压住照片保证白字可读，又留出画面的质感 */
.ad-tag {
  display: inline-block;
  font-size: 12px;
  color: #fff;
  background: rgba(255, 255, 255, 0.24);
  padding: 3px 10px;
  border-radius: var(--r-pill);
}
.ad-t {
  display: block;
  font-size: 24px;
  font-weight: 800;
  color: #fff;
  margin-top: 10px;
  letter-spacing: -0.01em;
}
.ad-s {
  display: block;
  font-size: 15px;
  color: rgba(255, 255, 255, 0.92);
  margin-top: 4px;
}
.ad-x {
  display: block;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.75);
  margin-top: 2px;
}
.dots {
  display: flex;
  gap: 5px;
  margin-top: 6px;
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: var(--r-pill);
  background: rgba(255, 255, 255, 0.45);
}
.dot.on {
  width: 18px;
  background: #fff;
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
  color: var(--primary);
  /* ⚠️ F12：实测点击区只有 30×22.5px，远低于 44×44 的易用目标（农户手指点不中）。
     用**负外边距 + 内边距**把热区撑到 44 高，而文字位置保持不动 ——
     直接加 padding 会把标题行撑高、整行错位。 */
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  padding: 0 4px;
  margin: -11px -4px;
  box-sizing: border-box;
}

/* 销售渠道 */
.chan {
  flex: 1;
  min-width: 0;
  background: var(--card);
  border-radius: var(--r-btn);
  padding: 12px 6px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  box-shadow: var(--shadow-soft);
}

/* 价格走势 */
.range {
  font-size: 13px;
  color: var(--muted);
  padding: 5px 11px;
  border-radius: var(--r-pill);
}
.range.on {
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}
.trend {
  background: var(--card);
  border-radius: 16px;
  padding: var(--card-pad-y);
  box-shadow: var(--shadow-soft);
}
/* 柱状图：底对齐 */
.stat {
  flex: 1;
  text-align: center;
}

/* 采购表 */
.tbl {
  background: var(--card);
  border-radius: 16px;
  padding: 6px 14px;
  box-shadow: var(--shadow-soft);
}
.tr {
  display: grid;
  /* ⚠️ 列宽写死：flex 行没有列宽，长一点的内容会把旁边挤到换行 */
  grid-template-columns: minmax(0, 1fr) 116px 78px;
  align-items: center;
  gap: 8px;
  padding: 12px 0;
  border-bottom: 1px solid var(--line2);
}
.tr:last-child {
  border-bottom: none;
}
.th .td {
  font-size: 13px;
  color: var(--muted);
}
.td {
  font-size: 15px;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}
/* 数字列：右对齐 + 不许换行（「10.00 元/公斤」折成两行就是这里漏了） */
.td.r {
  text-align: right;
  white-space: nowrap;
}
.td-n {
  display: block;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
}
.td-o {
  display: block;
  font-size: 12px;
  color: var(--muted);
  margin-top: 2px;
}
/* 本地的产地高亮 —— 那是用户自己的产区 */
.sp {
  width: 58px;
  font-size: 13px;
  color: var(--ink2);
}
.p {
  width: 68px;
  text-align: right;
  font-weight: 700;
}
.c {
  width: 56px;
  text-align: right;
}
.up {
  color: var(--cta);
}
.down {
  color: var(--primary);
}
.src-note {
  margin-top: 8px;
}
.src-note-t {
  font-size: 12px;
  color: var(--faint);
  line-height: 1.5;
}

/* 采购商消息 */
.msg {
  background: var(--card);
  border-radius: 16px;
  padding: var(--card-pad-y);
  margin-bottom: 10px;
  box-shadow: var(--shadow-soft);
}

/* 行业资讯 */
.art {
  display: flex;
  gap: 12px;
  background: var(--card);
  border-radius: 16px;
  padding: var(--card-pad-y);
  box-shadow: var(--shadow-soft);
}
.art-b {
  flex: 1;
  min-width: 0;
}
.art-t {
  display: block;
  font-size: 16px;
  font-weight: 700;
  color: var(--ink);
  line-height: 1.35;
}
.art-s {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-top: 3px;
}
.art-m {
  display: flex;
  gap: 10px;
  margin-top: 6px;
}
.art-time {
  font-size: 12px;
  color: var(--faint);
}

/* ⚠️ `<text>` **不支持 `hover-class`**（uni-h5 里只有 View/Button/Navigator 有 useHover），
   所以按压反馈写在它自己的类上 —— CSS 的 `:active` 在 H5 和 App 的 webview 里都触发。 */
.more:active {
  opacity: 0.6;
  transition: opacity var(--dur-tap) var(--ease-tap);
}
/* ⚠️ `<text>` **不支持 `hover-class`**（uni-h5 里只有 View/Button/Navigator 有 useHover），
   所以按压反馈写在它自己的类上 —— CSS 的 `:active` 在 H5 和 App 的 webview 里都触发。 */
</style>
