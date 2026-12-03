<script setup lang="ts">
/**
 * 生长季色带：九个期别按生长顺序排一排，标出"上次观察"落在哪一格。
 *
 * ⚠️ 标记的文字只许是"上次观察"，**不许写"当前"/"现在"**——期别有效期还没有依据
 * （docs/前端设计.md §3.4），色带上的位置只代表那次拍照时的样子。
 * 色带也**不画日期刻度**：本地各期起止日期没有出处（docs/需求.md §4 第 5 条），画了就是编。
 */
import { computed } from 'vue'
import { STAGES, type StageId } from '@/domain/stages'
import { stageTone } from './stageTone'

/**
 * props（调用方：`pages/result`、`pages/v2-orchard`）：
 * - `stage` 上次观察到的期别；`null` 时九格都不高亮
 * - `mark` 标记文字，默认"上次观察到的期别"（⚠️ 不许改成"当前"）
 */
const props = withDefaults(defineProps<{ stage: StageId | null; mark?: string }>(), {
  mark: '上次观察到的期别',
})

/** 期别在 `STAGES` 里的下标；-1 = 没结论，此时不高亮任何一格 */
const idx = computed(() => STAGES.findIndex((s) => s.id === props.stage))
</script>

<template>
  <!-- 九格色带：一格一个期别，期别色细条 + 简称；命中的那格加高并描边，之前的高亮为浅一档 -->
  <view class="rib">
    <view class="track">
      <view
        v-for="(s, i) in STAGES"
        :key="s.id"
        class="seg"
        :class="{ on: i === idx, past: idx >= 0 && i < idx }"
      >
        <view class="bar" :style="{ background: stageTone(s.id) }" />
        <text class="lb">{{ s.short }}</text>
      </view>
    </view>
  </view>
</template>

<style scoped>
.track {
  display: flex;
  gap: 3px;
}
.seg {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}
.bar {
  width: 100%;
  height: 8px;
  border-radius: var(--r-pill);
  opacity: 0.28;
}
.seg.past .bar {
  opacity: 0.55;
}
.seg.on .bar {
  height: 14px;
  margin-top: -3px;
  opacity: 1;
  box-shadow: 0 0 0 2px #fff, 0 0 0 3.5px currentColor;
}
.lb {
  font-size: 18px;
  line-height: 1.35;
  color: var(--muted);
  white-space: nowrap;
}
.seg.on .lb {
  color: var(--ink);
  font-weight: 800;
}
.seg.on {
  color: var(--ink);
}
</style>
