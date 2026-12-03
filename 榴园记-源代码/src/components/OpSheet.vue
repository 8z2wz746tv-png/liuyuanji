<script setup lang="ts">
/**
 * 「记一笔」农事录入。
 *
 * 依据：`docs/交互整改计划.md` §3.1 + 工信部《适老化通用设计规范》。
 * ⚠️ 五条硬指标（都查过原文，不是拍脑袋）：
 *   ① 一步完成 —— 老年农户要的是"记一下别忘"，不是专业农场管理那种 9 步流程；
 *   ② 主操作 ≥60×60（规范 §2.1，全 App 给老人用，不按 44）；
 *   ③ 关闭按钮只放右上、≥44×44（§2.4）；
 *   ④ 主要文字 ≥18px（§1.1）；
 *   ⑤ 不用系统 actionSheet —— 做不了"日期+网格+备注"一屏，关闭位置也不受控。
 */
import { computed, ref } from 'vue'
import Icon from './Icon.vue'
import { useExit } from './useExit'
import { OP_ICON } from './opIcon'
import { QUICK_OPS, OPERATION_NAME, CUSTOM_LABEL_MAX } from '@/domain/operation'
import type { OperationKind } from '@/domain/operation'

const props = defineProps<{
  /** 弹层开着没有 */
  show: boolean
  /** 记到哪一层。界面上写清楚，免得记错地方 */
  scopeLabel: string
}>()

/**
 * 事件（⚠️ 当前 src 内没有页面 import 本组件）：
 * - `close` 点了遮罩或右上角关闭键，父级据此把 `show` 置假
 * - `save` 点了某个操作或「其他…」的「记下」，payload 是一条待落库的农事记录
 */
const emit = defineEmits<{

  (e: 'close'): void
  (e: 'save', payload: { kind: OperationKind; label?: string; daysAgo: number; note?: string }): void
}>()

/**
 * 关面板。
 * ⚠️ **不是直接 `emit('close')`** —— 那样父级立刻把 `props.show` 置假、
 * 节点马上卸载，离场动画根本没机会播（见 `useExit` 的说明）。
 * ⚠️ 回调里是 `emit('close')`，**不是 `close()`** —— 写成后者会自己调自己，无限递归。
 */
const { leaving: sheetLeaving, withExit } = useExit()

function close() {
  withExit(() => emit('close'))
}

/** 补记用。默认今天 —— 大多数时候就是刚干完 */
const daysAgo = ref(0)
const DAY_OPTIONS = [
  { v: 0, t: '今天' },
  { v: 1, t: '昨天' },
  { v: 2, t: '前天' },
]

/** 备注。**选填** —— 不填不影响保存，所以不拦 */
const note = ref('')

/** 「其他…」展开后输的名字 */
const customOpen = ref(false)
const customLabel = ref('')

/**
 * 选一个预设操作 —— **直接保存，不再弹确认**。
 *
 * 为什么不做二次确认：作用域在页面上已经定了、日期就在上面选着、
 * 备注填不填随你。这时候再问一句"确定吗"，就是让老人多点一次。
 * 记错了可以删（下一步做），比每次都要多确认一次划算。
 */
function pick(kind: OperationKind) {
  emit('save', {
    kind,
    daysAgo: daysAgo.value,
    ...(note.value.trim() ? { note: note.value.trim() } : {}),
  })
}

/** 「其他…」：必须有名字 —— 没有名字的"其他"三个月后自己都看不懂 */
function saveCustom() {
  const label = customLabel.value.trim()
  if (!label) {
    uni.showToast({ title: '给它起个名字', icon: 'none' })
    return
  }
  emit('save', {
    kind: 'custom',
    label,
    daysAgo: daysAgo.value,
    ...(note.value.trim() ? { note: note.value.trim() } : {}),
  })
}

function reset() {
  daysAgo.value = 0
  note.value = ''
  customOpen.value = false
  customLabel.value = ''
}

/** 父组件每次打开都调它清一遍，免得上次填的残留 */
defineExpose({ reset })

/** 头部副标题里的日期词（今天 / 昨天 / 前天），跟当前选中的那个按钮一致 */
const dayText = computed(() => DAY_OPTIONS.find((d) => d.v === daysAgo.value)?.t ?? '今天')
</script>

<template>
  <view v-if="props.show" class="mask"
    :class="sheetLeaving ? 'sheet-mask-out' : 'sheet-mask-in'" @click="close()">
    <!-- 点遮罩关闭；点面板本身不关（@click.stop） -->
    <view class="sheet" :class="sheetLeaving ? 'sheet-out' : 'sheet-in'" @click.stop>
      <view class="sh-head">
        <view class="sh-title">
          <text class="sh-t">记一笔</text>
          <text class="sh-sub">记到 {{ props.scopeLabel }} · {{ dayText }}</text>
        </view>
        <!-- 关闭键在右上，≥44×44（规范 §2.4） -->
        <view hover-class="pressed-shrink" class="sh-close" @click="close()">
          <Icon name="close" :size="22" />
        </view>
      </view>

      <!-- 哪天干的。默认今天；要补记就点一下 -->
      <view class="sh-sec">
        <text class="sh-l">哪天干的</text>
        <view class="days">
          <view hover-class="pressed"
            v-for="d in DAY_OPTIONS"
            :key="d.v"
            class="day"
            :class="{ on: daysAgo === d.v }"
            @click="daysAgo = d.v"
          >
            <text>{{ d.t }}</text>
          </view>
        </view>
      </view>

      <!-- 干了什么。预设直接点；「其他…」展开输入 -->
      <view class="sh-sec">
        <text class="sh-l">干了什么</text>

        <view v-if="!customOpen" class="ops expand-in">
          <view hover-class="pressed" v-for="k in QUICK_OPS" :key="k" class="op" @click="pick(k)">
            <Icon :name="OP_ICON[k]" :size="26" />
            <text class="op-t">{{ OPERATION_NAME[k] }}</text>
          </view>
          <view hover-class="pressed" class="op other" @click="customOpen = true">
            <Icon name="plus" :size="26" />
            <text class="op-t">其他</text>
          </view>
        </view>

        <!-- 自定义：名字是必填的，没有名字的记录以后看不懂 -->
        <view v-else class="custom">
          <input
            v-model="customLabel"
            class="ipt"
            type="text"
            :maxlength="CUSTOM_LABEL_MAX"
            placeholder="比如：涂白、拉枝、防冻"
            placeholder-class="ipt-ph"
            :focus="true"
          />
          <view class="custom-row">
            <view class="btn btn-q cbtn" @click="customOpen = false">返回</view>
            <view class="btn btn-p cbtn" @click="saveCustom">记下</view>
          </view>
        </view>
      </view>

      <!-- 备注选填。**不填也能存**，所以不拦 -->
      <view v-if="!customOpen" class="sh-sec expand-in">
        <text class="sh-l">备注（可以不填）</text>
        <input
          v-model="note"
          class="ipt"
          type="text"
          placeholder="比如：打了什么药、多少量"
          placeholder-class="ipt-ph"
        />
      </view>

      <view class="sh-foot">
        <text class="xs muted">点上面的操作就记下了，不用再确认</text>
      </view>
    </view>
  </view>
</template>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 900;
  background: rgba(21, 32, 26, 0.45);
  display: flex;
  align-items: flex-end;
}
.sheet {
  width: 100%;
  background: var(--card);
  border-radius: var(--r-card) var(--r-card) 0 0;
  padding: 18px 18px calc(18px + env(safe-area-inset-bottom));
  box-sizing: border-box;
}
.sh-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}
.sh-title {
  flex: 1;
  min-width: 0;
}
.sh-t {
  display: block;
  font-size: 30px;
  font-weight: 800;
  letter-spacing: -0.01em;
}
.sh-sub {
  display: block;
  font-size: 18px;
  color: var(--muted);
  margin-top: 4px;
}
/* 右上角关闭，≥48（规范 §2.4 要求 ≥44） */
.sh-close {
  width: 48px;
  height: 48px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--r-pill);
  background: var(--soft);
  color: var(--ink2);
  transition: background 120ms ease-out;
}
.sh-close:active {
  background: var(--line);
}

.sh-sec {
  margin-top: 20px;
}
.sh-l {
  display: block;
  font-size: 18px;
  font-weight: 700;
  color: var(--ink2);
  margin-bottom: 10px;
}

/* 日期：也做够大。补记是要点准的 */
.days {
  display: flex;
  gap: 10px;
}
.day {
  flex: 1;
  min-height: 60px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--r-btn);
  background: var(--soft);
  color: var(--ink2);
  font-size: 20px;
  font-weight: 700;
  transition: background 120ms ease-out, color 120ms ease-out;
}
.day.on {
  background: var(--primary);
  color: #fff;
}
.day:active {
  transform: translateY(1px);
}

/* 操作网格：**四列两行，每个 ≥72×72**。
   规范 §2.1 要求适老版主要组件 ≥60×60，这里留了余量。 */
.ops {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 10px;
}
.op {
  min-height: 76px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: var(--r-btn);
  background: var(--soft);
  color: var(--ink);
  transition: background 120ms ease-out, transform 120ms ease-out;
}
.op:active {
  background: var(--primary-s);
  transform: translateY(1px);
}
.op-t {
  font-size: 18px;
  font-weight: 700;
}
.op.other {
  background: var(--card);
  border: 1.5px dashed var(--line);
  color: var(--ink2);
}

.ipt {
  width: 100%;
  min-height: 60px;
  box-sizing: border-box;
  padding: 0 14px;
  border-radius: var(--r-btn);
  background: var(--soft);
  color: var(--ink);
  font-size: 20px;
}
.ipt-ph {
  color: var(--faint);
  font-size: 18px;
}
.custom-row {
  display: flex;
  gap: 10px;
  margin-top: 10px;
}
.cbtn {
  flex: 1;
}
.sh-foot {
  margin-top: 16px;
  text-align: center;
}
</style>
