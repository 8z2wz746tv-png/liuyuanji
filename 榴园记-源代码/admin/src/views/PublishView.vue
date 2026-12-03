<script setup lang="ts">
/**
 * 【演示功能③ · 一键发布与签名】 发布页。
 *
 * ⚠️ 只是把 `PublishPanel` 挂到一个独立模块上：**发布是影响面最大的动作**
 *    （一次推到所有农户手机），值得在侧栏里有个自己的位置，
 *    而不是藏在"农事建议"页面最下面那一块 —— 那样只有滚到底才看得到。
 */
// 这个页面本身没有状态：侧栏「发布」指向它，它只挂 PublishPanel；
// 取数与写操作全在 PublishPanel 里（publish-status / releases / publish-jobs / publish）。
import PublishPanel from '../components/PublishPanel.vue'
</script>

<template>
  <!-- 整页就是一块发布面板：黄条（改了没发）/ 红条（worker 卡住）/ 按钮 / 两张表 -->
  <PublishPanel />
</template>
