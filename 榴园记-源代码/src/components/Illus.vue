<script setup lang="ts">
/**
 * 照片位的示意插画。**角上永远写着"示意"**：真照片要等 M1 采集，
 * 画得再像也不许冒充实拍。
 *
 * 画用 SVG data URI 当背景：uni-app 模板里写 <svg> 在 App 端不保证认。
 * 期别只影响果子的颜色，不影响构图——插画不承担"判期别"的意思。
 */
import { computed } from 'vue'
import type { ShotMode, StageId } from '@/domain/stages'

/**
 * props（⚠️ 当前 src 内没有页面 import 本组件）：
 * - `kind` 画树还是画果，来自 `domain/stages.ts` 的 `ShotMode`
 * - `stage` 期别，只影响果子颜色；`null` 画灰果（不替模型下结论）
 * - `tag` 角标文字，默认"示意"（⚠️ 不许删，画得再像也不能冒充实拍）
 * - `height` 高度像素，默认 120
 */
const props = withDefaults(
  defineProps<{ kind: ShotMode; stage?: StageId | null; tag?: string | null; height?: number }>(),
  { stage: null, tag: '示意', height: 120 }
)

/** 果子颜色随期别：青果 → 着色 → 成熟。只是插画色，不进令牌 */
const FRUIT: Partial<Record<StageId, [string, string]>> = {
  fruit_set: ['#a9b04a', '#c9cf74'],
  fruit_growth: ['#7aa04e', '#a6c47a'],
  coloring: ['#c8566a', '#e48a98'],
  ripe: ['#9b1c31', '#c94a5c'],
}

/**
 * 拼树那张 SVG。
 * @param stage 期别；`null` 或树体期画成光枝，不点果子（画了就是替模型说"树上有果"）
 * @returns SVG 源码字符串，交给 `bg` 转成 data URI
 */
function treeSvg(stage: StageId | null): string {
  const bare = stage === 'dormant' || stage === 'leaf_fall'
  const leaf = stage === 'leaf_fall' ? '#d9b25a' : stage === 'bud_burst' ? '#9cc36a' : '#5f9150'
  const leaf2 = stage === 'leaf_fall' ? '#c79a3c' : stage === 'bud_burst' ? '#86b25a' : '#4d7f42'
  const fr = FRUIT[stage ?? 'fruit_growth'] ?? FRUIT.fruit_growth!
  // 没结论 / 树体期 / 花期以前都不画果点：画了就是替模型说"树上有果"
  const hasFruit = stage !== null && FRUIT[stage] !== undefined
  const fruitDots = bare || !hasFruit
    ? ''
    : [
        [62, 40],
        [92, 34],
        [104, 52],
        [74, 56],
        [50, 52],
      ]
        .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="3.2" fill="${fr[0]}"/>`)
        .join('')
  const canopy = bare
    ? `<g stroke="#7d6a58" stroke-width="2.2" fill="none" stroke-linecap="round">
         <path d="M80 70 L80 46 M80 56 L62 38 M80 52 L98 34 M80 48 L80 26 M62 38 L52 30 M62 38 L60 26 M98 34 L110 30 M98 34 L96 22 M80 26 L72 18 M80 26 L88 18"/>
       </g>` +
      (stage === 'leaf_fall'
        ? '<g fill="#d9b25a"><circle cx="58" cy="28" r="2.4"/><circle cx="104" cy="28" r="2.4"/><circle cx="86" cy="20" r="2.4"/><circle cx="66" cy="84" r="2"/><circle cx="96" cy="86" r="2"/><circle cx="110" cy="82" r="2"/></g>'
        : '')
    : `<g>
         <circle cx="60" cy="46" r="20" fill="${leaf2}"/>
         <circle cx="100" cy="44" r="21" fill="${leaf2}"/>
         <circle cx="80" cy="34" r="24" fill="${leaf}"/>
         <circle cx="66" cy="30" r="15" fill="${leaf}"/>
         <circle cx="96" cy="30" r="15" fill="${leaf}"/>
         <circle cx="80" cy="54" r="18" fill="${leaf}"/>
       </g>${fruitDots}`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 100" preserveAspectRatio="xMidYMid slice">
    <defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#eef3e8"/><stop offset="1" stop-color="#dfe8d6"/></linearGradient></defs>
    <rect width="160" height="100" fill="url(#s)"/>
    <ellipse cx="80" cy="96" rx="96" ry="18" fill="#cfdbc2"/>
    <path d="M77 92 C78 80 78 74 80 66 C82 74 82 80 83 92 Z" fill="#7d6a58"/>
    ${canopy}
  </svg>`
}

/**
 * 拼果那张 SVG。花期/幼果期画花，其余画果。
 * @param stage 期别；`null` 画中性灰果
 * @returns SVG 源码字符串，交给 `bg` 转成 data URI
 */
function fruitSvg(stage: StageId | null): string {
  const flower = stage === 'flowering' || stage === 'squaring'
  // 没结论的那次画成灰果：画个红石榴上去，等于替模型下了结论
  const fr: [string, string] = stage === null ? ['#b8bfb2', '#d3d8cd'] : FRUIT[stage] ?? FRUIT.coloring!
  const subject = flower
    ? `<g transform="translate(80 52)">
         <path d="M-10 6 L-7 -10 L0 -4 L7 -10 L10 6 Z" fill="#c8452a"/>
         ${stage === 'flowering' ? '<g fill="#e2603e"><ellipse cx="-12" cy="-14" rx="8" ry="11" transform="rotate(-25 -12 -14)"/><ellipse cx="12" cy="-14" rx="8" ry="11" transform="rotate(25 12 -14)"/><ellipse cx="0" cy="-20" rx="8" ry="12"/></g>' : ''}
         <ellipse cx="0" cy="10" rx="12" ry="10" fill="#d0683a"/>
       </g>`
    : `<g transform="translate(80 56)">
         <circle r="24" fill="${fr[0]}"/>
         <ellipse cx="-8" cy="-9" rx="7" ry="5" fill="${fr[1]}" opacity=".7"/>
         <path d="M-7 -22 L-9 -31 L-3 -26 L0 -33 L3 -26 L9 -31 L7 -22 Z" fill="${fr[0]}"/>
       </g>`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 100" preserveAspectRatio="xMidYMid slice">
    <rect width="160" height="100" fill="#e6eedf"/>
    <g fill="#9fbf86"><ellipse cx="22" cy="24" rx="26" ry="10" transform="rotate(-24 22 24)"/><ellipse cx="140" cy="80" rx="28" ry="10" transform="rotate(-20 140 80)"/></g>
    <path d="M0 18 C40 22 60 26 80 30" stroke="#7d6a58" stroke-width="3" fill="none" stroke-linecap="round"/>
    <g fill="#5f9150"><ellipse cx="44" cy="14" rx="14" ry="5" transform="rotate(-18 44 14)"/><ellipse cx="62" cy="36" rx="13" ry="5" transform="rotate(30 62 36)"/><ellipse cx="114" cy="30" rx="15" ry="5.5" transform="rotate(-30 114 30)"/></g>
    ${subject}
  </svg>`
}

/** 按 `kind` 选一章画，压缩空白后编码成 data URI 当 `background-image` */
const bg = computed(() => {
  const svg = props.kind === 'tree' ? treeSvg(props.stage) : fruitSvg(props.stage)
  return `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.replace(/\s{2,}/g, ' '))}")`
})
</script>

<template>
  <view class="il" :style="{ height: props.height + 'px', backgroundImage: bg }">
    <text v-if="props.tag" class="tag">{{ props.tag }}</text>
    <slot />
  </view>
</template>

<style scoped>
.il {
  position: relative;
  width: 100%;
  border-radius: var(--r-sm);
  background-size: cover;
  background-position: center;
  overflow: hidden;
}
.tag {
  position: absolute;
  right: 6px;
  bottom: 6px;
  padding: 1px 7px;
  border-radius: var(--r-pill);
  background: rgba(255, 255, 255, 0.86);
  color: var(--ink2);
  font-size: 18px;
  line-height: 18px;
}
</style>
