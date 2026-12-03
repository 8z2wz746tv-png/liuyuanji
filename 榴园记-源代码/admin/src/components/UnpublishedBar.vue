<script setup lang="ts">
/**
 * 「有改动还没发布」提示条。
 *
 * ⚠️ 为什么要有它：后台录完内容 ≠ 农户能看到 —— 端上只读**最新那份签名包**，
 *    中间必须点「发布」。而原来页面上没有任何提示，实测用户传了文章和行情，
 *    以为保存就等于发出去，App 里当然看不到（反馈"为什么没更新"）。
 */
// 一个无 props 的小条：自己打 publishStatus() 判断要不要显示。
// 用在 MarketView / ObservationsView / ContentView 的页面顶部，三个页面各挂一次。
import { onMounted, ref } from 'vue'

import { publishStatus, type PublishStatus } from '../api'

const status = ref<PublishStatus | null>(null)
const loading = ref(true)

// 取「改了没发」的状态：打 /admin/publish-status。失败就把 status 清成 null（条不显示，不报错）
async function reload(): Promise<void> {
  const r = await publishStatus()
  loading.value = false
  status.value = r.ok ? r.data : null
}

// 挂载即取一次；父页面通过 ref 调 reload() 在写操作后重取。
// 暴露 reload 而不是让父页面自己判断：判断口径（changed）只在接口里有一处。
onMounted(reload)

defineExpose({ reload })
</script>

<template>
  <!-- 只有后端说 changed 才出现；点「去发布」走 hash 到发布模块 -->
  <div v-if="!loading && status?.changed === true" class="unpub">
    <span class="dot" />
    <span class="txt">
      有改动<b>还没发布</b>：农户手机上看不到。当前库里
      建议 {{ status.current.entries }} · 政策资讯 {{ status.current.notices }} ·
      行情 {{ status.current.market }} · 观测 {{ status.current.observations }}
      <template v-if="status.latestVersion !== null">（线上是 v{{ status.latestVersion }}）</template>
    </span>
    <a class="go" href="#/publish">去发布</a>
  </div>
</template>

<style scoped>
.unpub {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 12px;
  padding: 10px 14px;
  border-radius: 10px;
  background: #fdf3e3;
  border: 1px solid #f0dcb4;
  font-size: 13px;
  color: #7a4e10;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #c98a17;
  flex: none;
}
.txt {
  flex: 1;
}
.txt b {
  color: #a4580c;
}
.go {
  flex: none;
  padding: 5px 12px;
  border-radius: 8px;
  background: var(--primary);
  color: #fff;
  text-decoration: none;
  font-size: 13px;
}
</style>
