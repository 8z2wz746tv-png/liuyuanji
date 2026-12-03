<script setup lang="ts">
/**
 * 果子位置图：把检测框画回"照片画面"里，按号标出来。
 *
 * ⚠️ 这是**照片画面**，不是树的俯视图——"左上"不等于树的西北角
 * （docs/技术方案.md §5.1）。所以底图画成取景框 + 九宫格，下面一行字照实说。
 * 圆点大小按框的相对大小画，不按毫米：没有参照物就测不出绝对尺寸。
 */
import { hasDefects, type Fruit } from '@/domain/fruits'
import { stageTone } from './stageTone'

/**
 * props（调用方：`pages/result` 的果子明细卡）：
 * - `fruits` 检测结果，来自 store 里的本次识别结果（每项带归一化 `box`、`index` 序号、`stage` 期别）
 * - `height` 取景框高度像素，默认 180
 */
const props = withDefaults(defineProps<{ fruits: Fruit[]; height?: number }>(), { height: 180 })

/**
 * 把一个果子换算成圆点的内联样式。
 * @param f 单个果子，`box` 的四个值是 0~1 的归一化坐标
 * @returns left/top/width/height/borderColor，直接绑到 `:style`
 */
function dotStyle(f: Fruit): Record<string, string> {
  const cx = (f.box.x + f.box.w / 2) * 100
  const cy = (f.box.y + f.box.h / 2) * 100
  // 直径按框的短边，限在 30~46px：太小点不中，太大互相盖住
  const d = Math.round(Math.min(46, Math.max(30, Math.min(f.box.w, f.box.h) * 150)))
  return {
    left: `calc(${cx}% - ${d / 2}px)`,
    top: `calc(${cy}% - ${d / 2}px)`,
    width: `${d}px`,
    height: `${d}px`,
    borderColor: stageTone(f.stage),
  }
}
</script>

<template>
  <!-- 取景框（虚线）+ 九宫格底图；每个果子一个圆点，标序号，有缺陷的外圈加橙 -->
  <view class="fm">
    <view class="frame" :style="{ height: props.height + 'px' }">
      <view class="g v1" /><view class="g v2" /><view class="g h1" /><view class="g h2" />
      <view
        v-for="f in props.fruits"
        :key="f.id"
        class="dot"
        :class="{ bad: hasDefects(f) }"
        :style="dotStyle(f)"
      >
        <text>{{ f.index }}</text>
      </view>
    </view>
    <text class="cap">照片里的位置，不是树上的东南西北。外面多一圈橙色的要处理。</text>
  </view>
</template>

<style scoped>
.frame {
  position: relative;
  border-radius: var(--r-sm);
  background: var(--map-bg);
  border: 1.5px dashed #c6d2bd;
  overflow: hidden;
}
.g {
  position: absolute;
  background: rgba(86, 98, 90, 0.14);
}
.v1,
.v2 {
  top: 0;
  bottom: 0;
  width: 1px;
}
.v1 {
  left: 33.33%;
}
.v2 {
  left: 66.66%;
}
.h1,
.h2 {
  left: 0;
  right: 0;
  height: 1px;
}
.h1 {
  top: 33.33%;
}
.h2 {
  top: 66.66%;
}
.dot {
  position: absolute;
  border-radius: var(--r-pill);
  display: flex;
  align-items: center;
  justify-content: center;
  /* 期别色只做外环，号码写在白底上：期别色当底配白字，好几个期都不到 4.5:1 */
  background: var(--card);
  border: 6px solid transparent;
  color: var(--ink);
  font-size: 18px;
  font-weight: 800;
  box-shadow: 0 2px 6px rgba(21, 32, 26, 0.22);
  box-sizing: border-box;
}
.dot.bad {
  box-shadow: 0 0 0 2px var(--card), 0 0 0 5px var(--attn), 0 2px 6px rgba(21, 32, 26, 0.22);
}
.cap {
  display: block;
  margin-top: 8px;
  font-size: 18px;
  color: var(--muted);
}
</style>
