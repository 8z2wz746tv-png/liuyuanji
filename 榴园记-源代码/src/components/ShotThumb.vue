<script setup lang="ts">
/**
 * 照片缩略图。
 *
 * **有真照片就用真照片；没有就是一个中性占位块 —— 不画插画。**
 *
 * ⚠️ 改过两次，两次的原因都值得记：
 *  1. 以前首页和单株页直接用 `Illus`（SVG 画的），数据里明明有真照片却不用。
 *  2. 后来兜底还是插画。**但"没有照片"就去画一张可爱的矢量石榴**，
 *     恰恰是 AI 生成界面的第一识别特征。没有就是没有 ——
 *     给一个安静的灰块 + 图标，比给一张假图诚实，也好看。
 */
import Icon from './Icon.vue'
import type { ShotMode, StageId } from '@/domain/stages'

const props = withDefaults(
  defineProps<{
    /** 真照片路径。没有就画插画 */
    image?: string | null
    kind: ShotMode
    stage?: StageId | null
    height?: number
    /** 圆角，跟调用处的卡片对齐 */
    radius?: number
  }>(),
  { image: null, stage: null, height: 72, radius: 10 }
)
/**
 * 其余几个 props（⚠️ 当前 src 内没有页面 import 本组件）：
 * - `kind` 拍的是树还是果，决定没有照片时占位块画哪个图标
 * - `stage` 期别，当前模板没用到，只作 prop 保留
 * - `height` 缩略图高度像素，默认 72
 */
</script>

<template>
  <view class="shot-thumb" :style="{ height: props.height + 'px', borderRadius: props.radius + 'px' }">
    <image v-if="props.image" class="real" :src="props.image" mode="aspectFill" />
    <view v-else class="ph">
      <Icon :name="props.kind === 'tree' ? 'tree' : 'fruit'" :size="20" />
    </view>
  </view>
</template>

<style scoped>
.shot-thumb {
  width: 100%;
  overflow: hidden;
  position: relative;
  background: var(--soft);
  /* line-height:0 去掉 image 底下的缝 */
  line-height: 0;
}
.real {
  width: 100%;
  height: 100%;
  display: block;
}
/* 没有照片时的中性占位：一个安静的灰块，不画插画 */
.ph {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--faint);
  background: var(--soft);
}
</style>
