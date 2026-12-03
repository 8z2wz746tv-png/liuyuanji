<script setup lang="ts">
/**
 * 底部导航栏。
 *
 * ⚠️ **跟旧版的区别**：
 *   · 旧版是**通栏方角**贴底；新版是**浮起来的胶囊**（左右留 3%、圆角 999px）
 *   · 旧版选中只是换个颜色；新版选中的图标**涨成一个大绿圆**（43 → 62px）
 *   · 新版中央相机键**上方有凹槽**（白色 + 奶油两层）托着，不是直接压在栏上
 *
 * ⚠️ **图标不用内联 `<svg>`**：uni-app 模板不保证认（见 `icons.ts` 顶部那条跨端理由）。
 *    用户给的 5 条路径存成了 `src/static/v2tb-tab/*.svg`，照旧用 **CSS mask + currentColor**。
 */
import { computed } from 'vue'

import { maskStyle } from './tabMask'

const props = withDefaults(
  defineProps<{
    /** 四个页签：t=文字、key=图标名、to=路由（null 表示还没做） */
    tabs: { t: string; key: string; to: string | null }[]
    /** 当前选中的页签下标，页面按自己在哪个路由算出来再传进来 */
    active: number
    /** 顶部那台拍照机接哪个拍摄模式 */
    mode?: 'tree' | 'close'
  }>(),
  { mode: 'tree' }
)

/** 调用方：6 个 v2 页面。`change` = 用户点了第 i 个页签，跳不跳由页面自己决定 */
const emit = defineEmits<{ change: [i: number] }>()

/** 拍照。走原来那个拍摄页，带 mode */
/** @sideEffect 打开 `/pages/capture/index?mode=...`，由 `mode` 决定拍树还是拍果 */
function shoot() {
  uni.navigateTo({ url: `/pages/capture/index?mode=${props.mode}` })
}

/**
 * 网格单元：4 个页签 + 中间插一个**空位**给相机键。
 *
 * ⚠️ 原来底部是 4 列网格、相机键再用 `left:50%` 浮在中间 ——
 *    它压的是「果园 / 资讯」之间的接缝，两边距离只能看着差不多，**没法相等**
 *    （用户要求：四个按钮和拍照键的间距一致）。
 *    改成 5 列等宽、相机占第 3 格，五个元素的中心自然等距。
 */
const cells = computed(() => {
  const out: ({ t: string; key: string; i: number } | null)[] = []
  props.tabs.forEach((t, i) => {
    if (i === 2) out.push(null)
    out.push({ t: t.t, key: t.key, i })
  })
  return out
})
</script>

<template>
  <view class="v2tb">
    <!-- 胶囊导航本体 -->
    <view class="v2tb-nav">

      <view
        v-for="c in cells"
        :key="c ? c.key : 'cam-slot'"
        class="v2tb-tab"
        :class="{ on: c !== null && active === c.i, 'v2tb-slot': c === null }"
        :hover-class="c ? 'v2tb-press' : 'none'"
        :hover-start-time="0"
        :hover-stay-time="120"
        @click="c && emit('change', c.i)"
      >
        <!-- ⚠️ **两层**：外层是圆（选中变绿），内层是 mask 出来的图标（选中变白）。
             不能只用一个元素 —— `mask` 会把 `box-shadow` 一起裁掉，
             想用 inset 阴影铺绿底是不行的（试过）。 -->
        <template v-if="c">
          <view class="v2tb-ic">
            <view class="v2tb-ic-in" :style="maskStyle(c.key)" />
          </view>
          <text class="v2tb-t">{{ c.t }}</text>
        </template>
      </view>
    </view>

    <!-- 中央悬浮拍照键 -->
    <view class="v2tb-cam" hover-class="v2tb-cam-press" :hover-start-time="0" :hover-stay-time="120" @click="shoot">
      <view class="v2tb-cam-ic" :style="maskStyle('camera')" />
    </view>
  </view>
</template>

<style scoped>
/* ⚠️ **绝对定位悬浮**。
   原来是 `flex: none` 占文档流 —— 那样内容被挤在它上面，
   永远不会从它下面过，加多少模糊都看不见。
   现在脱离文档流浮在底部，页面内容整屏滚动、从它下面穿过去。 */
.v2tb {
  position: absolute;
  left: 0;
  right: 0;
  /* ⚠️ 用户要求整体上移 5px（原来贴底太死） */
  bottom: 5px;
  z-index: 50;
  /* 给悬浮的相机键留上方空间（跟着缩） */
  padding-top: 24px;
  box-sizing: border-box;
}

/* ── 胶囊导航（照用户给的设计稿） ──
   浮起来：左右各留 3%，圆角 999px，奶油底 + 细边 + 内外阴影。 */
.v2tb-nav {
  position: relative;
  /* ⚠️ 左右留白 3% → 7%：用户说"还是太宽了" */
  margin: 0 7%;
  /* 104 → 76：用户说"高度太高了"。图标 40、文字 13、上下各 6 就够 */
  /* 76 → 66 → 53：用户连续两次说"太高"，这次按 20% 缩。
     可用高度 = 53 - 5×2 = 43；28(圆) + 2(间距) + 11.5(文字) = 41.5 ≤ 43。 */
  height: 53px;
  display: grid;
  /* ⚠️ 5 列，不是 4 列：中间那列是**给相机键留的空位**。
     4 列时相机浮在两个页签的接缝上，右边那个自然更近（用户指出的间距不一致）。 */
  grid-template-columns: repeat(5, minmax(0, 1fr));
  align-items: center;
  padding: 5px 3%;
  box-sizing: border-box;
  border: 1px solid rgba(255, 255, 255, 0.55);
  border-radius: var(--r-pill);
  /* ⚠️ **液态玻璃**：半透明奶油底 + 背景模糊 + 提饱和。
     内容从下面滚过去时透出来（虚化但不遮死），这就是"悬浮玻璃"的感觉。
     ⚠️ 跟顶部页眉那次不同：那个压在正文上会读不清，已在上一轮删掉；
        这个是导航栏，本来就该浮在内容之上。 */
  background: rgba(255, 252, 244, 0.68);
  -webkit-backdrop-filter: blur(20px) saturate(1.8);
  backdrop-filter: blur(20px) saturate(1.8);
  box-shadow:
    0 13px 24px rgba(72, 66, 48, 0.1),
    0 2px 5px rgba(72, 66, 48, 0.05),
    inset 0 1px 2px rgba(255, 255, 255, 0.9);
}

/* Tab：竖排，图标在上文字在下 */
.v2tb-tab {
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  gap: 2px;
  color: var(--primary);
}

/* 外层：圆。默认透明（就是图标大小），选中后涨成 62 并铺绿 */
.v2tb-ic {
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: transparent;
  transition:
    background 280ms ease-out,
    border-color 280ms ease-out;
}
/* 内层：mask 出来的图标本体。未选中跟文字同色 */
.v2tb-ic-in {
  width: 19px;
  height: 19px;
  background-color: currentColor;
}

/* 选中：外圈涨成 40 的绿圆（带一圈浅绿描边），图标变白变小 */
.v2tb-tab.on .v2tb-ic {
  /* ⚠️ 62 → 40。真实约束：胶囊 76 高、上下内边距各 8 → 可用 60。
     40(圆) + 3(间距) + 15(文字) = 58 ≤ 60，文字才不会被裁到胶囊外面。
     （62 时总高 80，比胶囊还高，标签直接挂出去了 —— 用户截图里的"文字被盖住"。） */
  width: 28px;
  height: 28px;
  background: var(--primary);
  border: 3px solid var(--primary-soft);
  box-sizing: border-box;
}
.v2tb-tab.on .v2tb-t {
  font-weight: 600;
  color: var(--primary-dark);
}
.v2tb-tab.on .v2tb-ic-in {
  width: 15px;
  height: 15px;
  background-color: #fff;
}

.v2tb-t {
  font-size: 10px;
  line-height: 1.15;
  letter-spacing: 0.03em;
  white-space: nowrap;
}
/* ⚠️ 设计稿这里写的是 `color:#FFFFFF` —— 但标签在**奶油底**上，
   白字等于看不见。改成主色加粗，保持可读（这是对设计稿的一处偏离）。 */
.v2tb-tab.on .v2tb-t {
  font-weight: 600;
  color: var(--primary-dark);
}

/* 按下反馈：只动 transform，不重排 */
.v2tb-press .v2tb-ic {
  transform: scale(0.88);
}

/* ⚠️ 设计稿那两层凹槽（白 + 奶油）**没有移植**：
   它们是给**纯白页面**做的，铺在胶囊上沿假装"挖了个坑"。
   我们的页面是**底图背景**（带回纹、祥云），铺一块纯奶油色 →
   渲染成一块不透明的灰斑，很难看（用户截图指出来的）。
   改成让相机键直接压在胶囊上沿：视觉上一样是"嵌进去"，但没有假底色。 */

/* ── 悬浮相机键 ── */
.v2tb-cam {
  position: absolute;
  z-index: 4;
  left: 50%;
  top: 30px;
  transform: translate(-50%, -30%);
  /* 58 → 50（外圈还有 5px 边框，含边框共 60） */
  width: 40px;
  height: 40px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--primary);
  /* ⚠️ "下陷"效果：外圈套一圈**胶囊同色的半透明环**，
     读起来像胶囊在相机处凹进去一块（真挖洞做不到 —— 背景是底图，
     铺纯色会变成不透明色斑，前面踩过）。 */
  border: 4px solid rgba(255, 252, 244, 0.92);
  box-sizing: content-box;
  box-shadow:
    0 10px 14px rgba(49, 67, 44, 0.18),
    0 3px 6px rgba(49, 67, 44, 0.1),
    inset 0 1px 1px rgba(255, 255, 255, 0.12);
  transition: transform 120ms ease-out;
}
/* 相机键下方的柔和投影 */
.v2tb-cam::after {
  content: '';
  position: absolute;
  z-index: -1;
  left: 8%;
  right: 8%;
  bottom: -7px;
  height: 19px;
  border-radius: 50%;
  background: rgba(69, 107, 67, 0.16);
  filter: blur(9px);
  pointer-events: none;
}
.v2tb-cam-press {
  transform: translate(-50%, -30%) scale(0.92);
}
.v2tb-cam-ic {
  width: 24px;
  height: 24px;
  background-color: #fff;
}
</style>
