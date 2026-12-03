<script setup lang="ts">
/**
 * v2 统一导航栏。
 *
 * 抽出来的原因：原来每个页面各写一份，长得还不一样（有的没返回键、有的没拍照键）。
 * ⚠️ 没有上一页时不显示返回键 —— 点了没反应比没有按钮更让人困惑。
 */
import Icon from '@/components/Icon.vue'

/**
 * props（调用方：v2-* 各页与 `init/*` 三个引导页）：
 * - `title` 居中标题
 * - `left` / `onBack` / `overlay` 见下
 * 右上角 `right` 具名插槽由页面自己填（果园页放片区下拉）。
 */
const props = withDefaults(
  defineProps<{
    title: string
  /** 左上角那颗。默认返回箭头；`home` 留着给"确实该回首页"的页面 */
    left?: 'home' | 'back'
    /**
   * 自定义返回行为。给「新建果园」那种多步骤页用：走到第 2 步按返回该回第 1 步，
   * 而不是把整个流程丢掉。不传就走默认（有历史就退，没有就回首页）。
     */
    onBack?: (() => void) | null
    /**
     * **浮在内容上 + 毛玻璃 + 羽化**。
     *
     * ⚠️ **默认关**，不是全站强行打开。原因：
     *    这个效果要求"内容能从页眉底下穿过去" ——
     *    而 `init/*`（登录/注册/新建向导）那几页是**引导流程**，
     *    版式按设计图定死（标题上方留白一大段），也没有滚动内容从页眉下过，
     *    强行 absolute 只会把它们的布局搞乱。
     *
     * ⚠️ **开了之后页面必须自己给内容补 `padding-top: var(--nav-h)`** ——
     *    页眉不再占文档流，第一个区块会被压住。
     */
    overlay?: boolean
  }>(),
  { left: 'back', onBack: null, overlay: false }
)

/**
 * ⚠️ 2026-10-13 改：**返回键永远显示**。
 *    原来"没有上一页就不画" —— 但从链接直接进来时就没有历史，
 *    用户看到的是**一个没有返回键的页面**，跟"每个页面都要有返回键"的要求相反。
 *    现在改成：有历史就退，没有就**回首页** —— 键一直在，按了也一定有效果。
 */
/**
 * ⚠️ 2026-10-14 改：**统一回首页**（用户要求"统一的房子组件返回首页"）。
 *    以前是"有历史就退" —— 同一颗按钮在不同页面行为不一样，
 *    用户要的是确定性：按房子 = 回首页。已经在首页时不再 reLaunch（会白闪）。
 */
/**
 * 左上角那颗按钮的判定顺序：`onBack` > `left==='back'` 有历史就退 > 否则 reLaunch 回首页。
 * @sideEffect 触发跳页（`uni.navigateBack` / `uni.reLaunch`）；没有返回值
 */
function back() {
  // ⚠️ 页面自己指定了返回行为就用它的（多步骤页："回上一步"）
  if (props.onBack !== null) {
    props.onBack()
    return
  }
  // 详情页：有上一页就退，没有才回首页（从链接直接进来时）
  if (props.left === 'back') {
    if (getCurrentPages().length > 1) {
      uni.navigateBack()
      return
    }
    uni.reLaunch({ url: '/pages/v2-home/index' })
    return
  }
  // 列表页：统一回首页。已经在首页就不再 reLaunch（会白闪一下）
  const pages = getCurrentPages()
  const cur = pages[pages.length - 1]
  if (cur && `/${cur.route ?? ''}` === '/pages/v2-home/index') return
  uni.reLaunch({ url: '/pages/v2-home/index' })
}

/* 拍照入口在底部菜单栏（V2TabBar），顶部不再放 */
</script>

<template>
  <!-- ⚠️ 2026-10-13 改回来：**拍照键不在顶部**。
       用户说的"正中间"是**底部菜单栏**（V2TabBar），我上一轮理解成顶部了。
       顶部恢复成常规布局：返回(左) · 标题(中) · 空(右)。 -->
  <view class="nav" :class="{ overlay }">
    <view class="nav-btn" hover-class="nav-press" :hover-start-time="0" :hover-stay-time="120" @click="back">
      <!-- ⚠️ 2026-10-14 用户要求：左箭头**改成首页的房子**，点了统一回首页 -->
        <!-- 列表页 = 房子（回首页）；详情页 = 返回箭头（退上一页） -->
        <Icon :name="left === 'back' ? 'chevron-left' : 'home'" :size="20" />
    </view>
    <text class="nav-t">{{ title }}</text>

        <!-- 右上角插槽：页面自己往里放东西（果园页放片区下拉）。
             ⚠️ 2026-10-14 **删掉了"没放东西时的等宽占位"** ——
                用户反馈"每个页面右上角都有一个空的组件"，就是它（一个 40px 的空圆）。
                删了标题会偏左，所以标题改成**绝对居中**（跟资讯页一个做法）。 -->
        <view class="nav-right">
          <slot name="right" />
        </view>
  </view>
</template>

<style scoped>
.nav {
  position: relative;
  z-index: 30;
  flex: none;
  display: flex;
  align-items: center;
  /* ⚠️ **space-between 不是 center** —— 标题改成绝对居中之后，
     `.nav` 里只剩左右两个按钮，`center` 会把它们挤到中间、跟标题叠一起
     （实测房子跑到 left:207）。 */
  justify-content: space-between;
  /* ⚠️ 用全局变量，别写死 —— 8 个页面的 padding-top 也跟着它（见 App.vue） */
  height: var(--nav-h);
  /* ⚠️ 顶部让出状态栏高度（App 端 > 0，H5 是 0）——不然返回键压在时间/电量下面 */
  padding: var(--safe-top) 16px 0;
}

/**
 * ── 浮在内容上 · 毛玻璃 · 羽化 ──
 *
 * ⚠️ 只在自己开 `overlay` 的页面上生效。
 * ⚠️ 必须 `absolute` 不能 `relative`：relative 时页眉占 `--nav-h` 的文档流位置，
 *    滚动区从它下面开始，内容到不了页眉底下、玻璃就没东西可模糊。
 * ⚠️ 代价是页眉不占位、第一个区块会被压住 ——
 *    开这个开关的页面**必须补 `padding-top: var(--nav-h)`**，两处成对改。
 */
.nav.overlay {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
}

/**
 * 页眉的**玻璃底**（铺满整条）。
 *
 * ⚠️ 用 `::before` 而不是直接给 `.nav` 设 background ——
 *    因为下面那条羽化 mask 会**连子元素一起**作用：
 *    直接设在 `.nav` 上会把标题和返回箭头也渐变掉（实测发虚、跟滚上来的字糊一起）。
 *    `::before` 是独立一层，**只让"玻璃"渐隐**，文字在 `z-index: 1` 那层不受影响。
 *
 * ⚠️ 模糊 32px、底色、饱和跟首页页眉一致 —— 两处要一个质感。
 */
.nav.overlay::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 0;
  background: rgba(255, 252, 244, 0.38);
  -webkit-backdrop-filter: blur(32px) saturate(1.9);
  backdrop-filter: blur(32px) saturate(1.9);
  /**
   * 羽化：玻璃从顶部全实渐隐到下沿。
   * ⚠️ 0%→45% 保持全实，上面留一段"完全模糊"的厚度；
   *    45%→100% 渐隐 —— 内容滑上来时是**渐渐**变糊的，不是一进来就糊住。
   */
  -webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 45%, transparent 100%);
  mask-image: linear-gradient(to bottom, #000 0%, #000 45%, transparent 100%);
}

/**
 * ⚠️ 页眉里的**文字和按钮要压在玻璃层之上**（`.nav.overlay::before` 是 `z-index: 0`）。
 *    不给的话会被那层半透明底盖住，看着发灰发虚。
 *
 * ⚠️ **`.nav-t` 绝对不能写 `position: relative`**。
 *    它自己那条规则是 `position: absolute; left: 50%; transform: translateX(-50%)`
 *    做的**绝对居中**。这里若再写 `position: relative`：
 *      · 本选择器（`.nav.overlay > .nav-t`，0-2-1）比 `.nav-t`（0-1-0）更具体，
 *        **会直接覆盖掉 absolute**；
 *      · 标题就退回成普通 flex 项，被右边的控件（片区下拉）挤到一边 ——
 *        实测现象是「果园」被「老家石榴园」压掉一半。
 *    ⚠️ z-index 对**已定位元素**直接生效，所以只写 z-index 就够，别碰 position。
 */
.nav.overlay > .nav-btn,
.nav.overlay > .nav-right {
  position: relative;
  z-index: 1;
}
.nav.overlay > .nav-t {
  /* ⚠️ 只加 z-index，**不要**加 position（见上面说明） */
  z-index: 1;
}
/* 44×44：规范里主要组件的最小触摸区 */
.nav-btn {
  width: 40px;
  height: 40px;
  border-radius: var(--r-pill);
  color: var(--ink2);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: transform 120ms ease-out;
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
.nav-press {
  transform: scale(0.94);
}
.nav-btn.ghost {
  background: none;
  box-shadow: none;
}
.nav-btn.cam {
  background: var(--primary);
  color: #fff;
}
.nav-right {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  min-width: 44px;
}
/* ⚠️ 标题**绝对居中**（不再靠左右两个按钮配平）——
   右边没内容时也能居中，而且右边内容多宽都不影响标题位置 */
.nav-t {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  max-width: 200px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  flex: 1;
  text-align: center;
  font-size: 20px;
  font-weight: 700;
  color: var(--ink);
}
</style>
