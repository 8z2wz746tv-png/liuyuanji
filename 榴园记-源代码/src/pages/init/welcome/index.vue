<script setup lang="ts">
/**
 * 启动页（`pages.json` 的 `pages[0]`）：Logo + 插画 + 一句欢迎语 + 四个分页点。
 *
 * ⚠️ 四页轮播，但**只有第 1 屏有文案** —— 另外三屏翻过去时
 *    如实提示"还没内容"，**不编三段假文案糊过去**。
 */
import { onMounted, ref } from 'vue'

import { APP_NAME, APP_SLOGAN } from '@/domain/brand'
import { HAS_BACKEND } from '@/services/backend/config'
import { restoreSessionOnLaunch, sessionState } from '@/store/session'

/**
 * 去登录/注册。
 *
 * ⚠️ **欢迎页只有一屏**（用户 2026-10-15 明确：「欢迎页不需要 234，
 *    第一页是欢迎页，后面就是我说的流程」）。原来我照设计图做了 4 屏轮播，
 *    而 2/3/4 屏的文案用户没给 —— 点过去只能显示「第 N 屏还没做」，
 *    那种占位屏比没有更糟。
 *
 * ⚠️ 按钮去**登录页**，不是直接去注册页：
 *    登录页同时有「账号登录」和「立即注册」两个入口，
 *    老用户新用户都能走。**"第一次用就直接进注册"需要一个"这台设备来过没有"
 *    的判断，而那个判断现在没有** —— 与其猜，不如给一个两边都能走的口。
 */
function start(): void {
  uni.navigateTo({ url: '/pages/init/login/index' })
}

/**
 * 冷启动时**先看有没有登录态**。
 *
 * ⚠️ **登录过的人不该每次冷启动都看一遍欢迎页 + 再登一次**。
 *    access token 只在内存里（规格 01 §4），刷新页面就没了 ——
 *    但 refresh cookie 还在，能用它把会话换回来。
 *
 * ⚠️ **必须给上限**：后端挂了、或者在没网的地里，`/auth/refresh` 会一直转，
 *    界面上就是"欢迎页卡住" —— 用户只能杀 App。
 *    2 秒是"能等到"和"别让人干等"之间的取舍。
 *    ⚠️ 等不到就**按未登录处理**（显示"开始使用"），不报错 ——
 *       报错的话用户会以为软件坏了，而实际上他只是没登录。
 */
const checking = ref(true)

onMounted(async () => {
  if (!HAS_BACKEND) {
    /**
     * ⚠️ 2026-10-25 **纯演示版：直接进首页，不再让用户点「开始使用」**。
     *    原来这里只把 `checking` 置假、停在欢迎页等用户点按钮，
     *    而那个按钮去的是**登录页** —— 没有后端时登录页只会弹一句
     *    「还没接后端」然后原地不动。等于用户被卡在欢迎页→登录页之间，进不去 App。
     *    演示版没有"登录"这回事，直接放行到首页。
     */
    uni.reLaunch({ url: '/pages/v2-home/index' })
    return
  }
  await Promise.race([
    restoreSessionOnLaunch(),
    new Promise((r) => setTimeout(r, 2000)),
  ])
  // 会话换回来了：直接进首页，不让登录过的人再点一次「开始使用」
  if (sessionState.value === 'authenticated') {
    uni.reLaunch({ url: '/pages/v2-home/index' })
    return
  }
  // 2 秒内没换回来（没网 / 后端挂）按未登录处理，正常显示按钮，不弹错误
  checking.value = false
})
</script>

<template>
  <view class="page">
    <!-- ① 顶部：Logo + 名字 + 标语 -->
    <view class="brand enter-page">
      <image class="brand-logo" src="/static/logo.png" mode="aspectFit" />
      <view class="brand-txt">
        <text class="brand-name">{{ APP_NAME }}</text>
        <text class="brand-slogan">{{ APP_SLOGAN }}</text>
      </view>
    </view>

    <!-- ② 插画。图是**透明底合成到米白**上的，
         所以这里不叠任何背景色，让它跟页面底自然接上 -->
    <view class="art-wrap">
      <image class="art" src="/static/init/welcome-art-trim.jpg" mode="widthFix" />
    </view>

    <!-- ③ 文案 + 一个按钮 -->
    <view class="bot">
      <text class="t1">欢迎来到{{ APP_NAME }}</text>
      <text class="t2">一款专为农户打造的果园记账管理工具</text>
      <text class="t2">从今天开始，记录你的每一份收获</text>

      <!-- ⚠️ **一个按钮，不做分页点** —— 只有一屏就没有"第几屏"这回事了。
           图标名 `arrow-right` 是 `src/static/icons/` 里实际存在的。
           ⚠️ 正在检查登录态时**不显示按钮** —— 显示了用户可能点下去，
              而同一时刻我们正准备把他送去首页，会打架。 -->
      <view v-if="checking" class="checking">
        <text class="checking-t">正在检查登录状态…</text>
      </view>
      <view hover-class="pressed-shrink" v-else class="go" @click="start">
        <text class="go-t">开始使用</text>
        <Icon name="arrow-right" :size="19" />
      </view>
    </view>
  </view>
</template>

<style scoped>
.page {
  /**
   * ⚠️ **`height: 100vh` + `box-sizing: border-box`，不是 `min-height: 100vh`** ——
   *    `min-height` **不含 padding**，于是我这里的 `padding-bottom: 20px`
   *    把整页撑到 881px（视口只有 861），**页面能滚 20px**。
   *    实测量出来的：`视口高 861 / 页面滚动高 881`。
   *
   *    ⚠️ 欢迎页是**整屏页**（不该滚），所以用 `height` + `border-box`；
   *       登录/注册/新建果园那几页**内容会超**，保持 `min-height` 让它们能滚。
   */
  height: 100vh;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  /* ⚠️ 跟图片合成时用的底色**同一处来源** —— 不一致的话插画边缘会有可见接缝 */
  background: var(--bg);
  padding: 0 22px calc(20px + env(safe-area-inset-bottom));
}

/* ① 品牌区 */
.brand {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-top: calc(46px + env(safe-area-inset-top));
}
.brand-logo {
  width: 62px;
  height: 62px;
  flex: none;
}
.brand-txt {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.brand-name {
  font-size: 30px;
  font-weight: 700;
  color: var(--ink);
  letter-spacing: 1px;
}
.brand-slogan {
  font-size: 14px;
  color: var(--muted);
}

/* ② 插画
   ⚠️ 这里踩过两次，原因**不一样**：
   ① 固定 flex 高度 + `overflow:hidden` → 插画被裁掉底部
   ② 纯按原始比例 → 原图顶部有 38% 空白，把文案挤出屏幕
   最终：**图上先裁掉空白**（`welcome-art-trim.jpg`），这里再给 `max-height` 兜底。 */
.art-wrap {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 0;
  margin: 6px 0;
}
.art {
  width: 100%;
  max-height: 46vh;
}

/* ③ 底部 */
.bot {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  padding-bottom: 6px;
}
.t1 {
  font-size: 23px;
  font-weight: 700;
  color: var(--ink);
}
.t2 {
  font-size: 14px;
  color: var(--muted);
  text-align: center;
}

.checking {
  width: 100%;
  height: 52px;
  margin-top: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.checking-t {
  font-size: 15px;
  color: var(--muted);
}

.go {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  height: 52px;
  margin-top: 22px;
  border-radius: 26px;
  background: var(--primary);
  color: #fff;
  font-size: 17px;
  font-weight: 600;
  transition: transform 120ms ease;
}
.go:active {
  transform: scale(0.98);
}
.go-t {
  font-size: 17px;
  font-weight: 600;
}
</style>
