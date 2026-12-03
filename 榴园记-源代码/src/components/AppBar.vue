<script setup lang="ts">
/**
 * 统一的应用栏。**只此一份**：八个页面的头部长得一模一样，
 * 复制八遍的话，改一次内边距要改八次。
 *
 * 注意 `uni` 不能在模板里直接用：vue-tsc 会报
 * "Property 'uni' does not exist on type CreateComponentPublicInstance"。
 * 必须包成方法（踩过一次）。
 */
import Icon from './Icon.vue'

/**
 * props（调用方：`pages/result` 等页面的头部）：
 * - `title` 主标题
 * - `back` 是否显示返回箭头，不传就不显示
 * - `sub` 副标题，一行补充信息；`null` 时不占位
 * 右侧留了默认插槽，给页面塞自己的操作按钮。
 */
const props = defineProps<{ title: string; back?: boolean; sub?: string | null }>()

/** 返回上一页。⚠️ `uni` 必须包成方法（原因见文件头），模板里不能直接用 */
function onBack() {
  uni.navigateBack()
}
</script>

<template>
  <view class="appbar">
    <view
      v-if="props.back"
      class="action back"
      aria-label="返回"
      hover-class="pressed"
      :hover-start-time="0"
      :hover-stay-time="120"
      @click="onBack"
    >
      <Icon name="chevron-left" :size="24" :stroke="2.4" />
    </view>
    <view class="tt" :class="{ withback: props.back }">
      <text class="title">{{ props.title }}</text>
      <text v-if="props.sub" class="sub">{{ props.sub }}</text>
    </view>
    <view class="grow" />
    <slot />
  </view>
</template>

<style scoped>
.appbar {
  flex: none;
  min-height: 60px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px 4px 16px;
  background: var(--bg);
}
.back {
  margin-left: -10px;
  color: var(--ink);
}
.tt {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.title {
  font-size: 22px;
  line-height: 1.35;
  font-weight: 800;
  color: var(--ink);
}
.tt.withback .title {
  font-size: 20px;
}
.sub {
  font-size: 18px;
  color: var(--muted);
  line-height: 1.3;
}
.grow {
  flex: 1;
}
</style>
