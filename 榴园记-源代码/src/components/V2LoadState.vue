<script setup lang="ts">
/**
 * 空 / 出错 / 加载中三态。**接后端最容易做错的就是把它们混起来**。
 *
 * ⚠️ 「空」是后端连上了、账号确实没记录；「出错」是没连上 ——
 *    出错**绝不能显示成"还没有记录"**，那样农户会以为账本空了、开始重记一遍。
 * ⚠️ 更坏的是出错时显示演示数据：他以为在记账，其实什么都没存。
 */
import Icon from './Icon.vue'

// ⚠️ 模板里直接用字段名，不用 `props.` 前缀 —— 所以这个变量本身用不到，
//    但 `defineProps` 的**调用**不能省（它才是声明 props 的地方）
defineProps<{
  /** 'empty' = 真的没有数据；'error' = 没连上或后端报错 */
  kind: 'empty' | 'error'
  /** 出错时的话术（后端给的，原样显示） */
  message?: string
  hint?: string
  /** 空态时的引导文案 */
  emptyTitle?: string
  emptyHint?: string
  /** 重试按钮。**出错时必须有** —— 没有的话用户只能重启 App */
  retryText?: string
}>()

/** 调用方是 `pages/v2-home`。`retry` = 用户点了重试按钮，页面据此重新取一次数 */
const emit = defineEmits<{ retry: [] }>()
</script>

<template>
  <view class="ls">
    <view class="ls-art" :class="kind">
      <!-- ⚠️ **图标要能一眼分开** —— 只靠文字的话，用户扫一眼分不清
           "没数据"还是"出问题了"。
           ⚠️ 出错用 `cloud-off`（连不上）而不是 `alert`（警告）：
              这两件事不一样 —— "连不上"该重试，"警告"该看内容。
              图标名**从 `src/static/icons/` 里实际存在的取**，不凭猜写。 -->
      <Icon :name="kind === 'error' ? 'cloud-off' : 'leaf'" :size="30" />
    </view>

    <text class="ls-title">{{ kind === 'error' ? message || '连不上服务器' : emptyTitle || '还没有记录' }}</text>
    <text class="ls-hint">{{ kind === 'error' ? hint || '检查一下网络，或者稍后再试' : emptyHint || '' }}</text>

    <!-- ⚠️ 重试按钮**只在出错时**给。空态给"重试"是没意义的 —— 空就是空 -->
    <view hover-class="pressed" v-if="kind === 'error'" class="ls-btn" @click="emit('retry')">
      <text>{{ retryText || '重试' }}</text>
    </view>
  </view>
</template>

<style scoped>
.ls {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 36px 24px;
}

.ls-art {
  width: 60px;
  height: 60px;
  border-radius: 30px;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 2px;
}
.ls-art.empty {
  background: rgba(127, 150, 108, 0.14);
  color: var(--sage);
}
.ls-art.error {
  background: rgba(197, 60, 46, 0.1);
  color: var(--garnet);
}

.ls-title {
  font-size: 18px;
  font-weight: 600;
  color: var(--ink);
  text-align: center;
}

.ls-hint {
  font-size: 15px;
  color: var(--muted);
  text-align: center;
  line-height: 1.5;
  max-width: 280px;
}

.ls-btn {
  margin-top: 6px;
  padding: 10px 26px;
  border-radius: 22px;
  background: var(--primary);
  color: #fff;
  font-size: 16px;
  /* ⚠️ 按压反馈。小交互也要有 —— 否则用户不确定点到了没有 */
  transition: transform 120ms ease;
}
.ls-btn:active {
  transform: scale(0.96);
}
</style>
