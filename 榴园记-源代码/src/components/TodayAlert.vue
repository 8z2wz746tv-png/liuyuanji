<script setup lang="ts">
/**
 * 今日提醒 —— 首页最显眼的一条预警：产区预警与裂果风险**合成一条**（分两块会堆两条）。
 *
 * 用户定的五条：① 横幅占位不悬浮；② 加载完才弹；③ `unknown` 根本不显示；
 * ④ 同日同内容只自动弹一次；⑤ 关闭 ≥44×44、主按钮高 ≥60（适老化）。
 * ⚠️ 颜色只用已有令牌 `--garnet-s/--garnet`、`--warn-bg/--warn` —— 两对都在对比度配对表里。
 */
import { computed, onMounted, ref } from 'vue'
import Icon from './Icon.vue'
import { useExit } from './useExit'

export type AlertLevel = 'high' | 'medium'

/** 一条提醒。`detail` 是规则引擎给的原话，这里不改写、不总结 */
export interface AlertItem {
  title: string
  detail: string
  /** 这一条自己的等级。排序与取最高档都靠它，不靠标题里那个字 */
  level: AlertLevel
  /**
   * 这条结论哪来的。**必须标**：`rule` 是我们按天气规则算的，
   * `station` 是农技站录的观测 —— 两者可信度不同，不能混成一句话
   * （docs/AGENTS.md §六 数据分档）。
   */
  source: 'rule' | 'station'
}

// props（调用方：`pages/v2-home`，数据由规则引擎算好传进来）
const props = defineProps<{
  /** 待展示的提醒，按等级排好；空数组时整个横幅不渲染 */
  items: AlertItem[]
  /** 这批提醒里的最高等级，决定横幅配色与「高/中风险」文案 */
  level: AlertLevel
  /**
   * 自动弹出的去重键：`<日期>.<内容指纹>`。
   * 传 null 表示不自动弹（只有点横幅才开）。同键当天弹过就不再弹。
   */
  autoKey: string | null
}>()

/** `action` = 用户在明细里点了「去果园处理」，页面据此跳到果园页 */
const emit = defineEmits<{
  (e: 'action'): void
}>()

const SEEN_KEY = 'alert.seen'

const open = ref(false)
const { leaving, withExit } = useExit()

const levelText = computed(() => (props.level === 'high' ? '高' : '中'))

/** 第一条摘要：只放进标题，明细留在弹窗里，横幅高度才不会抖 */
const summary = computed(() => {
  const n = props.items.length
  return n === 1 ? props.items[0].title : `${props.items[0].title} 等 ${n} 条`
})

/**
 * 这个去重键今天是不是已经弹过。
 * @param key 形如 `<日期>.<内容指纹>`，由页面拼好传进 `autoKey`
 * @returns true = 弹过，不再自动弹；读本地存储失败时按没弹过处理（宁可多弹一次）
 */
function seenToday(key: string): boolean {
  if (typeof uni === 'undefined') return false
  try {
    return uni.getStorageSync(SEEN_KEY) === key
  } catch {
    // 存储读不到就当没弹过 —— 宁可多弹一次，也不要静默吞掉预警
    return false
  }
}

/**
 * 记下"今天这个键已经弹过"，下次启动不再自动弹。
 * @param key 同上
 * @sideEffect 写本地存储 `alert.seen`；写失败静默忽略，不影响本次显示
 */
function markSeen(key: string): void {
  if (typeof uni === 'undefined') return
  try {
    uni.setStorageSync(SEEN_KEY, key)
  } catch {
    /* 写不进去就算了，不影响本次显示 */
  }
}

/** 用户点横幅 → 展开明细。没有条目时不打开（空面板比不弹更糟） */
function show(): void {
  if (props.items.length === 0) return
  open.value = true
}

/**
 * 收起明细。走 `useExit` 先把离场动画播完，再把 `open` 置假卸载节点。
 * @sideEffect 起定时器（时长读 `--dur-exit`）；开了「减弱动效」时立即关
 */
function close(): void {
  withExit(() => {
    open.value = false
  })
}

/** 主按钮：先收起明细，再通知页面跳果园 */
function act(): void {
  close()
  emit('action')
}

/* 挂载时决定要不要自动弹：只看 `autoKey` + 是否高风险 + 当天是否已弹 —— 不发请求，数据全靠 props */
onMounted(() => {
  const key = props.autoKey
  if (key === null) return
  // 只有高风险才自动弹；中风险只放横幅，不打断农户手上的事
  if (props.level !== 'high') return
  if (seenToday(key)) return
  markSeen(key)
  open.value = true
})
</script>

<template>
  <!-- 横幅：在文档流里占位，不悬浮、不挡住下面的内容。
       ⚠️ 原来是 `v-if` 直接挂在页面里，现在是组件自己判断，父级只管传 items。 -->
  <view
    v-if="items.length > 0"
    class="ta-bar"
    :class="'ta-' + level"
    hover-class="pressed-shrink"
    @click="show"
  >
    <view class="ta-ic"><Icon name="alert" :size="20" /></view>
    <view class="ta-main">
      <text class="ta-t">今日提醒 · {{ levelText }}风险</text>
      <text class="ta-s">{{ summary }}</text>
    </view>
    <view class="ta-more">
      <text>详情</text>
      <Icon name="chevron-right" :size="14" />
    </view>
  </view>

  <!-- 明细：底部升起。`leaving` 切成出门动画后再卸载（见 useExit 的说明） -->
  <view
    v-if="open"
    class="ta-mask"
    :class="leaving ? 'ta-mask-out' : 'ta-mask-in'"
    @click="close"
  >
    <view class="ta-sheet" :class="leaving ? 'ta-sheet-out' : 'ta-sheet-in'" @click.stop>
      <view class="ta-sheet-head">
        <text class="ta-sheet-t">今日提醒</text>
        <view class="ta-x" hover-class="pressed-shrink" @click="close">
          <Icon name="close" :size="20" />
        </view>
      </view>

      <scroll-view class="ta-list" scroll-y>
        <view v-for="(it, i) in items" :key="i" class="ta-item">
          <text class="ta-item-t">{{ it.title }}</text>
          <text class="ta-item-d">{{ it.detail }}</text>
          <text class="ta-item-s">{{ it.source === 'rule' ? '本站按天气规则计算' : '来源：农技站' }}</text>
        </view>
      </scroll-view>

      <text class="ta-foot">风险等级来自期别、未来天气和灌水记录，缺一样就会明说判断不了</text>

      <view class="ta-acts">
        <view class="ta-primary" hover-class="pressed-shrink" @click="act">
          <text>去果园处理</text>
        </view>
        <view class="ta-second" hover-class="pressed-shrink" @click="close">
          <text>知道了</text>
        </view>
      </view>
    </view>
  </view>
</template>

<style scoped>
/* 横幅：占位块。⚠️ 用 `--garnet-s` / `--warn-bg` 两套已有配对，不自造色值 */
.ta-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  /* ⚠️ 底部也要留白：原来只给 `0`，跟下面的资讯轮播贴在一起（实测截图） */
  margin: 10px 16px 12px;
  padding: 12px 14px;
  border-radius: var(--r-btn);
  transition: transform var(--dur-tap) var(--ease);
}
.ta-high {
  background: var(--garnet-s);
  color: var(--garnet);
  border: 1px solid var(--garnet-hi);
}
.ta-medium {
  background: var(--warn-bg);
  color: var(--warn);
  border: 1px solid var(--warn-line);
}
.ta-ic {
  display: flex;
  align-items: center;
  flex: none;
}
.ta-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1;
  min-width: 0;
}
/* 主标题 18px：跟正文基准一致，老年农户要一眼看见（docs/前端设计.md §5） */
.ta-t {
  font-size: 18px;
  font-weight: 600;
  line-height: 1.3;
}
.ta-s {
  font-size: 15px;
  line-height: 1.45;
  opacity: 0.92;
}
.ta-more {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
  font-size: 15px;
}

/* 遮罩 */
.ta-mask {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: rgba(0, 0, 0, 0.42);
  display: flex;
  align-items: flex-end;
}
.ta-mask-in {
  animation: taFadeIn var(--dur-state-lg) var(--ease) both;
}
.ta-mask-out {
  animation: taFadeOut var(--dur-exit) var(--ease) both;
}

/* 面板 */
.ta-sheet {
  width: 100%;
  background: var(--card);
  border-radius: 20px 20px 0 0;
  padding: 16px 16px calc(16px + env(safe-area-inset-bottom));
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ta-sheet-in {
  animation: taRise var(--dur-state-lg) var(--ease) both;
}
.ta-sheet-out {
  animation: taSink var(--dur-exit) var(--ease) both;
}
.ta-sheet-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.ta-sheet-t {
  font-size: 20px;
  font-weight: 600;
  color: var(--ink);
}
/* 关闭 ≥44×44（适老化 §2.4） */
.ta-x {
  width: 44px;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--ink2);
  transition: transform var(--dur-tap) var(--ease);
}
.ta-list {
  /* 风险条目最多 8 条，高了就让这一块自己滚，不把按钮顶出屏幕 */
  max-height: 46vh;
  display: block;
}
.ta-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  /* ⚠️ 间隔必须挂在**卡片自己身上**：`scroll-view` 在 H5 会套一层内部容器，
     列表上的 `gap` 作用不到子元素 —— 表现是卡片全贴在一起（实测截图）。 */
  margin-bottom: 10px;
  padding: 12px 14px;
  background: var(--line2);
  border-radius: var(--r-btn);
}
.ta-item-t {
  font-size: 18px;
  font-weight: 600;
  color: var(--ink);
  line-height: 1.3;
}
.ta-item-d {
  font-size: 15px;
  line-height: 1.5;
  color: var(--ink2);
}
.ta-item-s {
  font-size: 13px;
  line-height: 1.4;
  color: var(--faint);
}
.ta-foot {
  font-size: 15px;
  line-height: 1.45;
  color: var(--ink2);
}
.ta-acts {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 4px;
}
/* 主操作高 60（适老化 §2.1，全 App 给老人用，不按 44） */
.ta-primary {
  height: 60px;
  border-radius: var(--r-btn);
  background: var(--primary);
  color: #ffffff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
  font-weight: 600;
  transition: transform var(--dur-tap) var(--ease);
}
.ta-second {
  height: 52px;
  border-radius: var(--r-btn);
  background: var(--line2);
  color: var(--ink2);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
  transition: transform var(--dur-tap) var(--ease);
}

@keyframes taFadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes taFadeOut {
  from { opacity: 1; }
  to { opacity: 0; }
}
@keyframes taRise {
  from { transform: translateY(100%); }
  to { transform: translateY(0); }
}
@keyframes taSink {
  from { transform: translateY(0); }
  to { transform: translateY(100%); }
}

/* 减弱动效：不播动画（抖动/位移会让前庭敏感的人不适） */
@media (prefers-reduced-motion: reduce) {
  .ta-mask-in,
  .ta-mask-out,
  .ta-sheet-in,
  .ta-sheet-out {
    animation: none;
  }
}
</style>
