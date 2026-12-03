<script setup lang="ts">
/**
 * 图标。颜色跟随文字色（currentColor），要换色就给外层或自己设 color。
 * 形状定义在 ./icons.ts，只此一份。
 */
import { computed } from 'vue'
import { iconMask, type IconName } from './icons'

/**
 * props（调用方：全项目 17 个页面，以及 AmapPick / V2Nav / V2Offline）：
 * - `name` 图标名，必须是 `icons.ts` 名单里的，写错会在 `iconMask` 里抛错
 * - `size` 宽高像素，默认 22
 * - `stroke` 透传给 `iconMask`，**当前不影响显示**
 * 颜色不从这里传：跟 `currentColor` 走，改外层 `color` 就换色。
 */
const props = withDefaults(defineProps<{ name: IconName; size?: number; stroke?: number }>(), {
  size: 22,
  stroke: 2,
})

const style = computed(() => {
  const m = iconMask(props.name, props.stroke)
  return (
    `width:${props.size}px;height:${props.size}px;` +
    `-webkit-mask-image:${m};mask-image:${m};`
  )
})
</script>

<template>
  <view class="icon" :style="style" />
</template>

<style scoped>
.icon {
  flex: none;
  display: inline-block;
  background-color: currentColor;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-position: center;
  mask-position: center;
  -webkit-mask-size: contain;
  mask-size: contain;
}
</style>
