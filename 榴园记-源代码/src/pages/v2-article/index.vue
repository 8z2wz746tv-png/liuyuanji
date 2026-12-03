<script setup lang="ts">
/**
 * 文章阅读页。
 *
 * 入口有两个，都是同一篇：首页**轮播**和首页**农事资讯列表**
 * （用户要的"轮播就是列表的另一个跳转接口"）。
 *
 * ⚠️ 文章数据来自后台**签名的包**（`store.kb.notices`）——以前是 `@/domain/news` 里
 *    写死的 4 篇示例文章，那份整个删掉了。没发过就如实说找不到。
 * ⚠️ id 对不上就**如实说找不到**，不拿第一篇顶上去 —— 那样用户会读到错的文章。
 */
import { onLoad } from '@dcloudio/uni-app'
import { computed, ref } from 'vue'

import Icon from '@/components/Icon.vue'
import V2Nav from '@/components/V2Nav.vue'
import { coverOf } from '@/domain/covers'
import { store } from '@/store'


/** 当前文章 id。来自路由 query 的 `id`（首页轮播 / 农事资讯列表点击时带过来） */
const id = ref('')
/** 后台发过的文章。⚠️ 政策不算 —— 它们进不了这个阅读页（那是给文章用的） */
const articles = computed(() => store.kb.notices.filter((n) => n.kind === 'article'))
/** 命中的那篇。id 为空、或后台没发过这一篇 → null，模板据此走「找不到」空态 */
const art = computed(() => (id.value === '' ? null : (articles.value.find((a) => a.id === id.value) ?? null)))

// 取什么：路由 query 的 id，来自首页轮播 / 资讯列表跳转。取不到就留空串，页面显示「找不到」
onLoad((q) => {
  id.value = (q?.id as string) ?? ''
})

/**
 * 空态里的「返回」。
 * @returns 无
 * @sideEffect 栈里还有上一页就 navigateBack，否则 relaunch 回首页
 */
function back() {
  const pages = getCurrentPages()
  if (pages.length > 1) uni.navigateBack()
  else uni.reLaunch({ url: '/pages/v2-home/index' })
}

/** 相关阅读：同 tag 优先，不够就补别的；**不含自己** */
const related = computed(() =>
  articles.value.filter((a) => a.id !== id.value)
    .sort((a, b) => (a.tag === art.value?.tag ? -1 : 0) - (b.tag === art.value?.tag ? -1 : 0))
    .slice(0, 2)
)

/**
 * 打开「相关阅读」里的另一篇。
 * @param aid 目标文章 id，取自 `related` 列表项的 `a.id`
 * @returns 无
 * @sideEffect redirectTo 本页：替换当前页，避免连续跳转把页面栈撑深
 */
function openOther(aid: string) {
  uni.redirectTo({ url: `/pages/v2-article/index?id=${aid}` })
}
</script>

<template>
  <view class="page">
    <V2Nav overlay :title="art ? (art.tag ?? '农事资讯') : '文章'" />

    <!-- 找到文章：整屏正文（头图 → 标题/时间 → 摘要 → 段落 → 封面署名 → 来源 → 相关阅读） -->
    <scroll-view v-if="art" class="scroll" scroll-y>
      <!-- 头图是打包在 App 里的真照片（static/covers） -->
      <view class="hero-wrap">
        <image class="hero" :src="coverOf(art.tag, art.title).file" mode="aspectFill" />
      </view>
      <view class="body">
        <text class="tag">{{ art.tag ?? '农事资讯' }}</text>
        <text class="title">{{ art.title }}</text>
        <view class="meta">
          <text>{{ art.publishedOn }}</text>
          <text class="sep">·</text>
          <text>约 {{ art.minutes }} 分钟</text>
        </view>

        <text class="lead">{{ art.summary }}</text>

        <text v-for="(para, i) in art.body" :key="i" class="para">{{ para }}</text>

        <!-- ⚠️ 来源如实标。⚠️ 以前这里写的是"正文是示例内容"——
             因为那 4 篇就是编的。现在这条是站里发过的，来源由后台记着 -->
        <!-- ⚠️ `cracked.jpg` 是 CC BY-SA 4.0，**要求署名**；免署名的图 cover 里 credit 是 null -->
        <text v-if="coverOf(art.tag, art.title).credit" class="credit">
          封面：{{ coverOf(art.tag, art.title).credit }}
        </text>

        <view class="note">
          <Icon name="alert" :size="15" />
          <text class="note-t">
            {{ art.source.type === 'institute' ? '主管部门发布' : '来源：' + art.source.ref }} · {{ art.publishedOn }}
          </text>
        </view>

        <template v-if="related.length">
          <text class="h2"><text class="h2-f">相</text>关阅读</text>
          <view
            v-for="a in related"
            :key="a.id"
            class="rel"
            hover-class="pressed"
            :hover-start-time="0"
            :hover-stay-time="120"
            @click="openOther(a.id)"
          >
            <!-- ⚠️ 同样不放配图（包里只有文字） -->
            <view class="rel-b">
              <text class="rel-t">{{ a.title }}</text>
              <text class="rel-s">{{ a.summary }}</text>
            </view>
          </view>
        </template>
      </view>
    </scroll-view>

    <!-- 找不到就如实说，不拿别的文章顶 -->
    <view v-else class="empty">
      <Icon name="search" :size="40" />
      <text class="empty-t">找不到这篇文章</text>
      <text class="empty-s">id「{{ id }}」在文章里不存在</text>
      <view class="btn" @click="back"><text>返回</text></view>
    </view>
  </view>
</template>

<style scoped>
.page {
  height: 100vh;
  display: flex;
  flex-direction: column;
  background: transparent;
}
.scroll {
  flex: 1;
  overflow: hidden;
}
/* 头图容器：`CoverArt` 自己是 `position: absolute; inset: 0`，
   ⚠️ 不给一个定位的父容器，它会铺满整页（把正文全盖住）。 */
.credit {
  display: block;
  margin-top: 14px;
  color: var(--faint);
  font-size: 12px;
}

.hero-wrap {
  position: relative;
  height: 200px;
  overflow: hidden;
  margin-bottom: -12px;
}
/* ⚠️ 头图是 `<image>`：必须显式撑满容器。
   原来这里没写 `.hero`（当时用的是铺满整页的 CoverArt），漏了就会塌成 0 高。 */
.hero {
  width: 100%;
  height: 100%;
}

.body {
    /* ⚠️ 2026-10-14 统一页边距：横向 16、上 8、下 24。
     原来是 0/6/14/18/40 各写各的，切页时第一张卡片的位置会跳。 */
  padding: calc(var(--nav-h) + 8px) 16px 24px;
}
.tag {
  /* ⚠️ `.body` 是 flex column：`inline-block` 在这里会被当成 flex 子项**拉满整行**
     （实测渲染成一条横杠）。`align-self: flex-start` 才是让它保持胶囊形状的那把钥匙。 */
  align-self: flex-start;
  display: inline-block;
  font-size: 12px;
  color: #fff;
  background: var(--primary);
  padding: 4px 10px;
  border-radius: var(--r-pill);
}
.title {
  display: block;
  font-size: 26px;
  font-weight: 800;
  color: var(--ink);
  line-height: 1.3;
  margin-top: 10px;
  letter-spacing: -0.01em;
}
.meta {
  display: flex;
  gap: 6px;
  font-size: 14px;
  color: var(--muted);
  margin-top: 8px;
}
.sep {
  color: var(--faint);
}
.lead {
  display: block;
  font-size: 17px;
  color: var(--ink2);
  line-height: 1.6;
  margin-top: 16px;
  padding: 12px 14px;
  background: var(--primary-soft);
  border-radius: 12px;
}
.para {
  display: block;
  font-size: 18px;
  color: var(--ink);
  line-height: 1.85;
  margin-top: 16px;
}
.note {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-top: 22px;
  color: var(--attn);
}
.note-t {
  flex: 1;
  font-size: 13px;
  line-height: 1.5;
}
.h2 {
  display: block;
  font-size: 18px;
  font-weight: 700;
  color: var(--ink);
  margin: 26px 0 10px;
}
.rel {
  display: flex;
  gap: 12px;
  background: var(--card);
  border-radius: var(--r-btn);
  padding: 10px;
  margin-bottom: 10px;
  box-shadow: var(--shadow-soft);
}
.rel-b {
  flex: 1;
  min-width: 0;
}
.rel-t {
  display: block;
  font-size: 16px;
  font-weight: 700;
  color: var(--ink);
  line-height: 1.35;
}
.rel-s {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-top: 4px;
}
.empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--muted);
}
.empty-t {
  font-size: 18px;
  font-weight: 700;
  color: var(--ink);
  margin-top: 8px;
}
.empty-s {
  font-size: 14px;
}
/* 结构（高 54 / 圆角 14 / 字号 18 / 字重 700 / 占满宽）由 App.vue 的全局 .btn 提供。
   2026-10-15 统一：本页原来自己写了 min-height / border-radius / font-size / display / align-items / justify-content。
   其中 init/login 的按钮高 47 还低于 docs/前端设计.md §5 的 48dp 最小点击区。
   这里只留本页真正专属的：margin-top / padding / background / color */
.btn {
  margin-top: 20px;
  padding: 0 32px;
}
</style>
