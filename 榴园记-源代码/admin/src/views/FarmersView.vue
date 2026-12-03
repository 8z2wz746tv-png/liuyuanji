<script setup lang="ts">
/**
 * 农户与园区台账（**只读**）。
 *
 * ⚠️ **这一页没有"编辑"**：账本是农户的，平台能改的话，出事时说不清
 *    是农户记错了还是后台动过。要修数据只能走导出/恢复那套有痕迹的路径。
 * ⚠️ **手机号只显示不可逆下标**（`…a1b2c3d4…`），页面上要写清这不是号码 ——
 *    不然有人会把它当手机号念给农户听。要看具体是谁，是另一件事，现在没这个入口。
 * ⚠️ **采收是产量（公斤），不是收入**；`net_amount` 是收支相抵之后的净额。
 *    两个数不是一回事，标签上要分开。
 */
// 侧栏「农户台账」：进页面打一次 listLedger()，一次拿到 summary/farmers/farms 三块。
// 这一页没有写操作 —— 只有 GET /admin/farmers 一个接口。
import { onMounted, ref } from 'vue'

import { listLedger, type FarmLedgerRow, type FarmerLedgerRow, type LedgerSummary } from '../api'

const summary = ref<LedgerSummary | null>(null)
const farmers = ref<FarmerLedgerRow[]>([])
const farms = ref<FarmLedgerRow[]>([])
const loading = ref(true)
const error = ref('')

// 取台账：GET /admin/farmers。失败把 message+hint 写进 error，模板顶部红条显示，页面不再往下渲染
async function reload(): Promise<void> {
  loading.value = true
  const r = await listLedger()
  loading.value = false
  if (!r.ok) {
    error.value = `${r.message}。${r.hint}`
    return
  }
  error.value = ''
  summary.value = r.data.summary
  farmers.value = r.data.farmers
  farms.value = r.data.farms
}

// 挂载取一次；这一页没有任何写操作，所以没有别处再调 reload
onMounted(reload)

/** 公斤：去掉多余的零（`12.500` → `12.5`） */
/**
 * 公斤数上屏。
 * @param s 后端来的十进制字符串（harvest_kg），精度是数据库 numeric 给的
 * @returns 去掉多余零并按 zh-CN 千分位的串；转不成数字就原样返回
 */
const kg = (s: string): string => {
  const n = Number(s)
  if (!Number.isFinite(n)) return s
  return n.toLocaleString('zh-CN', { maximumFractionDigits: 3 })
}
/**
 * 金额上屏。
 * @param s 后端来的十进制字符串（net_amount）；可能是负数（支出大于收入）
 * @returns 固定两位小数 + 千分位；转不成数字就原样返回
 */
const money = (s: string): string => {
  const n = Number(s)
  if (!Number.isFinite(n)) return s
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}
</script>

<template>
  <p class="note-card">
    只读。⚠️ 左边那列<strong>不是手机号</strong>，是号码的不可逆指纹（用来区分是谁、但还原不出号码）。
    采收量是<strong>产量</strong>（公斤），跟钱没关系。
  </p>

  <p v-if="loading" class="muted">读取中…</p>
  <p v-else-if="error" class="err">{{ error }}</p>
  <!--
    ⚠️ 这个 `v-else-if` 必须紧跟在上面的 `v-if/v-else-if` 链上。
       之前加兜底时插成了 `v-if="summary !== null"`，导致它**脱离链条**，
       `v-else` 就永远挂在 `v-if="loading"` 后面 —— 数据加载成功时也显示
       "没读到台账概览"（实测：KPI 有数，上面却红着一句没读到）。
  -->
  <template v-else-if="summary !== null">
    <!-- 六个 KPI 卡：全部来自 summary 这一块聚合结果，不是前端现算的 -->
    <div class="cards">
      <div class="kpi">
        <div class="kpi-n">{{ summary.farmers }}</div>
        <div class="kpi-l">农户账号</div>
      </div>
      <div class="kpi">
        <div class="kpi-n">{{ summary.active_last_7d }}</div>
        <div class="kpi-l">最近 7 天记过东西的</div>
      </div>
      <div class="kpi">
        <div class="kpi-n">{{ summary.farms }}</div>
        <div class="kpi-l">园区</div>
      </div>
      <div class="kpi">
        <div class="kpi-n">{{ summary.blocks }} / {{ summary.trees }}</div>
        <div class="kpi-l">地块 / 树</div>
      </div>
      <div class="kpi">
        <div class="kpi-n">{{ summary.operations }}</div>
        <div class="kpi-l">农事记录</div>
      </div>
      <div class="kpi">
        <div class="kpi-n">{{ kg(summary.harvest_kg) }}</div>
        <div class="kpi-l">累计采收（公斤）</div>
      </div>
    </div>

    <!-- 农户表：一行一个农户账号，号码列是不可逆指纹 -->
    <h2 class="sec">农户</h2>
    <p v-if="farmers.length === 0" class="muted">还没有农户账号。</p>
    <div v-else class="wrap">
      <table class="ct">
        <colgroup>
          <col style="width: 168px" />
          <col style="width: 180px" />
          <col style="width: 92px" />
          <col style="width: 118px" />
          <col style="width: 112px" />
        </colgroup>
        <thead>
          <tr>
            <th>号码指纹</th>
            <th>昵称</th>
            <th>农事记录</th>
            <th>累计采收（公斤）</th>
            <th>最后记录</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, i) in farmers" :key="row.user_id" :style="{ '--i': Math.min(i, 8) }">
            <td class="tag">{{ row.phone_tag }}</td>
            <td class="nowrap">{{ row.nickname ?? '—' }}</td>
            <td class="num">{{ row.operations }}</td>
            <td class="num">{{ kg(row.harvest_kg) }}</td>
            <!-- ⚠️ 从没记过就是"没记过"，不是"今天" -->
            <td class="nowrap">{{ row.last_activity ?? '还没记过' }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 园区表：一行一个园区，采收次数与净额不是一回事 -->
    <h2 class="sec">园区</h2>
    <p v-if="farms.length === 0" class="muted">还没有园区。</p>
    <div v-else class="wrap">
      <table class="ct">
        <colgroup>
          <col style="width: 168px" />
          <col style="width: 82px" />
          <col style="width: 82px" />
          <col style="width: 92px" />
          <col style="width: 92px" />
          <col style="width: 132px" />
          <col style="width: 118px" />
          <col style="width: 82px" />
        </colgroup>
        <thead>
          <tr>
            <th>户主指纹</th>
            <th>地块</th>
            <th>树</th>
            <th>农事</th>
            <th>采收</th>
            <th>净额（元）</th>
            <th title="只有'收入挂了采收批次'的才进这个均价">成交均价</th>
            <th>照片</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, i) in farms" :key="row.farm_id" :style="{ '--i': Math.min(i, 8) }">
            <td class="tag">{{ row.owner_tag }}</td>
            <td class="num">{{ row.blocks }}</td>
            <td class="num">{{ row.trees }}</td>
            <td class="num">{{ row.operations }}</td>
            <td class="num">{{ row.harvests }}</td>
            <td class="num" :class="Number(row.net_amount) < 0 ? 'neg' : ''">{{ money(row.net_amount) }}</td>
            <!-- ⚠️ 算不出来显示「—」：0 元/公斤是个假数字，跟"没挂过"是两回事 -->
            <td class="num">{{ row.avg_price_per_kg === null ? '—' : row.avg_price_per_kg + ' 元/公斤' }}</td>
            <td class="num">{{ row.media }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </template>
  <p v-else class="err">没读到台账概览（刷新看看，或看看后端日志）</p>
</template>

<style scoped src="../table.css"></style>

<style scoped>
  .note-card {
    margin: 0 0 14px;
    padding: 12px 14px;
    background: var(--bg);
    border-radius: 8px;
    font-size: 13px;
    line-height: 1.7;
    color: var(--ink2);
  }
  .cards {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    gap: 10px;
    margin-bottom: 8px;
  }
  .kpi {
    padding: 12px 14px;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: var(--radius);
  }
  .kpi-n {
    font-size: 22px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    color: var(--primary-dark);
  }
  .kpi-l {
    margin-top: 2px;
    font-size: 12px;
    color: var(--ink2);
  }
  .sec {
    margin: 20px 0 8px;
    font-size: 15px;
  }
  .tag {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    color: var(--ink2);
  }
  .neg {
    color: var(--garnet);
  }
</style>
