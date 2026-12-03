<script setup lang="ts">
/**
 * 期别标签：色点 + 名字。色点用期别色，字永远是 --ink（期别色当字色对比度不够）。
 * stage 为 null = 这次没给结论，照实写"没结论"，不挑一个期别顶上。
 */
import { computed } from 'vue'
import type { StageId } from '@/domain/stages'
import { stageName, stageShort } from '@/domain/stages'
import { stageTone, stageToneSoft } from './stageTone'

/**
 * props（调用方：`pages/result`）：
 * - `stage` 期别；`null` = 这次没结论，标签写"没结论"
 * - `short` 用简称还是全称，窄位置传 true
 * - `size` `md` / `lg`，只影响高度与内边距
 */
const props = withDefaults(
  defineProps<{ stage: StageId | null; short?: boolean; size?: 'md' | 'lg' }>(),
  { short: false, size: 'md' }
)

const label = computed(() => {
  if (!props.stage) return '没结论'
  return props.short ? stageShort(props.stage) : stageName(props.stage)
})
const bg = computed(() => (props.stage ? stageToneSoft(props.stage) : 'var(--soft)'))
const dot = computed(() => (props.stage ? stageTone(props.stage) : 'var(--faint)'))
</script>

<template>
  <view class="sp" :class="props.size" :style="{ background: bg }">
    <view class="dot" :class="{ hollow: !props.stage }" :style="{ background: props.stage ? dot : 'transparent', borderColor: dot }" />
    <text>{{ label }}</text>
  </view>
</template>

<style scoped>
.sp {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px 0 8px;
  border-radius: var(--r-pill);
  font-size: 18px;
  font-weight: 700;
  color: var(--ink);
  white-space: nowrap;
  box-sizing: border-box;
}
.sp.lg {
  height: 34px;
  padding: 0 14px 0 10px;
  font-size: 18px;
}
.dot {
  width: 10px;
  height: 10px;
  border-radius: var(--r-pill);
  border: 2px solid transparent;
  box-sizing: border-box;
  flex: none;
}
.dot.hollow {
  background: transparent;
}
</style>
