<script setup lang="ts">
/**
 * 连不上后端时的横幅。
 *
 * ⚠️ 停掉后端逐页看会发现：果园和浏览页显示「0 株树」，**像"你没有树"** ——
 *    农户会以为账本没了，比报错严重得多。
 * ⚠️ 用横幅而不是整页错误态：页面里可能还有上次的数据，整页盖掉会把它藏起来。
 *    这条文案覆盖两种情况："这些数字可能不是最新的"。
 */
import { computed } from 'vue'

import Icon from '@/components/Icon.vue'
import { backendHealth } from '@/services/backend/client'

/** 调用方：`pages/v2-browse` / `v2-orchard` / `v2-mine`。`retry` = 用户点重试，页面重新探一次后端 */
const emit = defineEmits<{ retry: [] }>()

/**
 * ⚠️ **读的是请求层的"最近一次连不上"，不是 store 的 `loadState`**。
 *    原因：这几页**不主动加载**（数据是启动时进 store 的），后端中途挂掉时
 *    `loadState` 还停在 `ready` —— 用它做判据，提示条永远不出现（实测踩到）。
 *    请求层不一样：任何一次请求失败都会把 `reachable` 置假，
 *    而页面在显示时都会探一次（见各页的 `onShow`）。
 */
const err = computed(() =>
  backendHealth.reachable
    ? null
    : {
        message: backendHealth.reason === 'OFFLINE' ? '手机没联网' : '连不上服务器',
      }
)
</script>

<template>
  <!-- ⚠️ 只在**加载失败**时出现。`empty`（真的没数据）不归它管 -->
  <view v-if="err" class="off">
    <view class="off-ic"><Icon name="cloud-off" :size="18" /></view>
    <view class="off-b">
      <!-- ⚠️ 标题就用 `err.message`（它已经是"连不上服务器"/"手机没联网"），
           副标题**只讲后果** —— 原来副标题又写了一遍 "连不上服务器"，
           实测显示成「连不上服务器连不上服务器。下面的数字…」 -->
      <text class="off-t">{{ err.message }}</text>
      <text class="off-s">下面的数字可能不是最新的，重试一下</text>
    </view>
    <view hover-class="pressed-shrink" class="off-btn" @click="emit('retry')"><text>重试</text></view>
  </view>
</template>

<style scoped>
  .off {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0 0 12px;
    padding: 12px 14px;
    border-radius: var(--r-btn);
    background: var(--garnet-s);
    color: var(--garnet);
  }
  .off-ic {
    flex: none;
    display: flex;
    align-items: center;
  }
  .off-b {
    flex: 1;
    min-width: 0;
  }
  .off-t {
    display: block;
    font-size: 16px;
    font-weight: 700;
  }
  .off-s {
    display: block;
    font-size: 13px;
    line-height: 1.45;
    margin-top: 2px;
    color: var(--ink2);
  }
  .off-btn {
    flex: none;
    padding: 7px 14px;
    border-radius: var(--r-pill);
    background: var(--card);
    color: var(--garnet);
    font-size: 15px;
    font-weight: 600;
  }
</style>
