<script setup lang="ts">
/**
 * 片区选择器：玻璃胶囊 + 下拉浮层。**唯一一份** ——
 * 原来首页和果园各写一份，同一种控件却有 4 处取值不同（不透明度/文字色/字号/gap）。
 *
 * ⚠️ 液态玻璃在这个项目里是**分层语义**，不是随手取的数：
 *    底部菜单栏 0.68 / 页眉小件 0.38 / 下拉浮层 0.72。触发器属于页眉小件，取 0.38。
 * ⚠️ 下拉相对**触发器**定位（`top: calc(100% + 6px)`），不接页面传的 top ——
 *    挂页面根级的话菜单和遮罩会变成 flex 子项，把触发器挤位、遮罩压住标题。
 */
import { computed } from 'vue'
import Icon from './Icon.vue'

// props（调用方：`pages/v2-home`、`pages/v2-orchard`）
const props = withDefaults(
  defineProps<{
    /** 全部片区 */
    blocks: { id: string; name: string }[]
    /** 当前选中的片区 id */
    currentId: string | null
    /** 没选中时显示的占位字 */
    placeholder?: string
  }>(),
  { placeholder: '选片区' },
)

/** `change` = 用户选了某个片区，页面据此换数据源（`id` 是片区的 `blocks[].id`） */
const emit = defineEmits<{ change: [id: string] }>()

/** 菜单开合，`v-model:open` 双向绑。放出来是因为页面要能在切页/关弹层时主动收起它 */
const open = defineModel<boolean>('open', { default: false })

/** 触发器上显示的字：选中片区的名字，没选中就用 `placeholder` */
const currentName = computed(
  () => props.blocks.find((b) => b.id === props.currentId)?.name ?? props.placeholder,
)

/**
 * 选中一项。**关菜单是组件自己的事，不能指望调用方**：
 * 调用方通常写 `@change="pickBlock"`，而 `pickBlock` 里如果是 `setCurrentBlock(id)`，
 * 那么**选中的就是当前片区时它可能是空操作，不会去关菜单** —— 菜单就关不掉了。
 * （首页原来自己有一句 `pickOn.value = false`，抽成组件后那句必须由组件负责。）
 */
function pick(id: string) {
  open.value = false
  emit('change', id)
}
</script>

<template>
  <!-- ⚠️ 外层容器**必须 `position: relative`**。
       原因：组件渲染的是「触发器 + 遮罩 + 下拉」三个元素。少了这层容器，
       遮罩（`position: fixed; inset: 0; z-index: 40`）和下拉就成了**父级 flex 容器的子项** ——
       实测后果：首页 `.top` 里触发器被挤到第二行，遮罩压住了「榴莲记」标题
       （用户截图指出："首页顶部的组件重叠了"）。
       加了这层之后，下拉相对**触发器**定位，两个页面的 `top` 魔法数字（6 / 62）也就不需要了。 -->
  <view class="picker-wrap">
    <view class="picker" hover-class="pressed-shrink" :hover-start-time="0" :hover-stay-time="120" @click="open = !open">
      <text class="picker-t">{{ currentName }}</text>
      <Icon name="chevron-right" :size="16" class="picker-c" :class="{ up: open }" />
    </view>

    <!-- 遮罩：点空白处收起 -->
    <view v-if="open" class="picker-mask" @click="open = false" />
    <view v-if="open" class="picker-menu">
      <view
        v-for="b in props.blocks"
        :key="b.id"
        class="picker-i"
        :class="{ on: b.id === props.currentId }"
        hover-class="pressed"
        :hover-start-time="0"
        :hover-stay-time="120"
        @click="pick(b.id)"
      >
        <text class="picker-n">{{ b.name }}</text>
        <Icon v-if="b.id === props.currentId" name="check" :size="18" class="picker-ck" />
      </view>
    </view>
  </view>
</template>

<style scoped>
/* 组件外层：**建立定位基准**，同时把自己从父级 flex 布局里收出来。
   `position: relative` 是必须的 —— 菜单/遮罩相对它定位，
   否则它们会变成父级 flex 容器的子项（触发器被挤位、遮罩盖住标题）。 */
.picker-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: none;
}

/* 触发器：页眉小件的玻璃，跟 V2Nav 的 .nav-btn 同一套取值。
   那段注释原本散在两个页面里各写一遍，现在只在这里写。 */
.picker {
  display: flex;
  align-items: center;
  gap: 4px;
  /* 高 40：999px 渲染出来正好 20px 圆角，与左右圆按钮一致 */
  height: 40px;
  padding: 0 14px;
  box-sizing: border-box;
  border-radius: var(--r-pill);
  color: var(--ink);
  /* 18px：满足 §5 的 ≥18sp。原来果园是 15，看着比首页小一圈 */
  font-size: 18px;
  background: rgba(255, 252, 244, 0.38);
  -webkit-backdrop-filter: blur(16px) saturate(1.7);
  backdrop-filter: blur(16px) saturate(1.7);
  border: 1px solid rgba(255, 255, 255, 0.5);
  box-shadow:
    0 6px 14px rgba(72, 66, 48, 0.08),
    0 1px 3px rgba(72, 66, 48, 0.05),
    inset 0 1px 2px rgba(255, 255, 255, 0.85);
}
.picker-t {
  font-weight: 600;
  /* 片区名过长时截断，不要撑破页眉。原来是果园单方面加的，首页没有 */
  max-width: 96px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
/* 箭头朝下：转 90°；展开时反向 */
.picker-c {
  transform: rotate(90deg);
  transition: transform 200ms ease-out;
}
.picker-c.up {
  transform: rotate(-90deg);
}

/* 下拉浮层 */
.picker-mask {
  position: fixed;
  inset: 0;
  z-index: 40;
}
.picker-menu {
  position: absolute;
  /* 右对齐到触发器右沿，往下 6px —— 与页面无关，两页自动一致 */
  right: 0;
  top: calc(100% + 6px);
  z-index: 41;
  min-width: 160px;
  padding: 6px;
  border-radius: 16px;
  box-shadow: var(--shadow-soft-lg);
  /* 浮层比页眉小件实一档：它下面是内容，太透会看不清选项 */
  background: rgba(255, 252, 244, 0.72);
  -webkit-backdrop-filter: blur(18px) saturate(1.7);
  backdrop-filter: blur(18px) saturate(1.7);
  border: 1px solid rgba(255, 255, 255, 0.55);
  /* 出场：从右上角长出来，而不是硬切 */
  transform-origin: top right;
  animation: pickerIn 280ms cubic-bezier(0.22, 1, 0.36, 1) backwards;
}
@keyframes pickerIn {
  from {
    opacity: 0;
    transform: scale(0.92) translateY(-6px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.picker-i {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 11px 12px;
  border-radius: var(--r-sm);
  font-size: 15px;
  color: var(--ink);
}
.picker-i.on {
  color: var(--primary-dark);
  font-weight: 600;
}
.picker-n {
  flex: 1;
}
.picker-ck {
  flex: none;
}
/* 减小动效：下拉改为瞬时（按压反馈保留，那是功能性） */
@media (prefers-reduced-motion: reduce) {
  .picker-menu {
    animation: none !important;
  }
  .picker-c {
    transition: none !important;
  }
}
</style>
