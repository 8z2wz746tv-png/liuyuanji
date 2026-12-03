<script setup lang="ts">
/**
 * 行情：站里录的收购价。
 *
 * ⚠️ 价格一律**字符串**（`3.85`），从输入框到接口到数据库都是。
 *    过一遍 `Number` 再回来会漏出 `3.8499999999999996`，而它**会上屏**。
 * ⚠️ 涨跌是**算出来的**（跟同一把钥匙的上一条比），不是谁填的。
 *    只有一条报价时是"没有可比"——显示成"—"，不是 `0%`。
 */
// 侧栏「行情」对应的视图：进页面打 listPrices()，写操作落 create/update/deletePrice。
// 表格列与 PriceRow 一一对应（variety/grade/price/quoted_on/prev_price/source_ref）。
import { computed, onMounted, ref } from 'vue'

import {
  createPrice,
  deletePrice,
  listPrices,
  updatePrice,
  type PricePayload,
  type PriceRow,
} from '../api'
import UnpublishedBar from '../components/UnpublishedBar.vue'
import { useList, useToast, todayLocal } from '../composables'

/** 本地日期（公共实现，别各写一份） */
const today = todayLocal

const { items, loading, error, reload } = useList<PriceRow>(listPrices)
const { toast, flash } = useToast()

/** ⚠️ 品种不留默认值：默认成某个品种的话，录的时候很容易懒得改 */
/** 打开表单时的快照：判断"有没有填了没存" */
let formSnapshot = ''

const form = ref<PricePayload>({
  variety: '',
  grade: '',
  price: '',
  unit: '元/斤',
  quotedOn: today(),
  sourceRef: '',
  sourceDate: today(),
})
const editingId = ref<string | null>(null)
const showing = ref(false)
const saving = ref(false)


/** 涨跌。⚠️ 拿不到上一条报价时给 null，界面上显示"—"（不许折成 0） */
/**
 * 这一条跟同品种上一条的差价。
 * @param row 来自 listPrices 的行；prev_price 是后端按同品种+等级+单位找的上一条
 * @returns 差价（保留两位）；没有可比的上一条时给 null，模板据此显示"—"
 */
const changeOf = (row: PriceRow): number | null => {
  if (row.prev_price === null) return null
  const d = Number(row.price) - Number(row.prev_price)
  return Number.isFinite(d) ? Math.round(d * 100) / 100 : null
}

/** 价格格式：最多六位整数 + 恰好两位小数（跟后端 schema 一个口径） */
const PRICE_RE = /^(0|[1-9][0-9]{0,5})\.[0-9]{2}$/
// 表单一改价格就重算；false 时输入框标红、保存按钮另有拦截
const priceOk = computed(() => PRICE_RE.test(form.value.price.trim()))

// 挂载取一次列表；任何写操作成功后也 reload（失败只飘提示，不重取）
onMounted(reload)

/** 打开"录一条"：清空编辑中的 id、把表单重置成今天 + 元/斤，并留快照 */
function startCreate(): void {
  editingId.value = null
  showing.value = true
  form.value = {
    variety: '', grade: '', price: '', unit: '元/斤', quotedOn: today(), sourceRef: '', sourceDate: today(),
  }
  formSnapshot = JSON.stringify(form.value)
}

/**
 * 打开"改这一条"。
 * @param row 来自表格里点「改」的那一行；可空字段补成空串给 input，日期原样取 YYYY-MM-DD
 */
function startEdit(row: PriceRow): void {
  editingId.value = row.id
  showing.value = true
  form.value = {
    variety: row.variety,
    grade: row.grade ?? '',
    price: row.price,
    unit: row.unit,
    quotedOn: row.quoted_on,
    sourceRef: row.source_ref,
    sourceDate: row.source_date,
  }
  formSnapshot = JSON.stringify(form.value)
}

/** 关表单；填过又没存先 confirm 一次，避免误点丢掉录入 */
function cancel(): void {
  if (formSnapshot !== '' && JSON.stringify(form.value) !== formSnapshot) {
    if (!window.confirm('表单里还有没保存的改动，确定丢掉吗？')) return
  }
  showing.value = false
  editingId.value = null
}

/**
 * 保存报价：先本地校格式，再按 editingId 决定新建还是改。
 * @sideEffect 写 market_price（经 create/updatePrice）；成功后 cancel() + reload()
 * 失败时把 fieldErrors 拼进飘条（多条一起给，别让人来回试）
 */
async function save(): Promise<void> {
  if (saving.value) return
  if (!priceOk.value) {
    flash('价格要形如 3.85（两位小数）')
    return
  }
  saving.value = true
  const p: PricePayload = { ...form.value, grade: form.value.grade === '' ? null : (form.value.grade ?? null) }
  const r = editingId.value === null ? await createPrice(p) : await updatePrice(editingId.value, p)
  saving.value = false
  if (!r.ok) {
    const fe = r.fieldErrors ?? []
    const detail = fe.join('；')
    flash(detail === '' ? `${r.message}。${r.hint}` : `${r.message}：${detail}`)
    return
  }
  cancel()
  flash(editingId.value === null ? '录好了' : '改好了')
  await reload()
}

/**
 * 删一条报价。
 * @param row 来自表格行，confirm 里带上品种/价格/单位以免删错
 * @sideEffect 成功后 reload
 */
async function remove(row: PriceRow): Promise<void> {
  if (!window.confirm(`删掉「${row.variety} ${row.price} ${row.unit}」这条报价？`)) return
  const r = await deletePrice(row.id)
  if (!r.ok) {
    flash(`${r.message}。${r.hint}`)
    return
  }
  flash('删掉了')
  await reload()
}
</script>

<template>
  <p v-if="toast" class="toast">{{ toast }}</p>

  <UnpublishedBar />

  <!-- 顶部工具条：条数 + 打开录入表单 -->
  <div class="bar">
    <p class="muted">{{ items.length }} 条报价</p>
    <button class="primary" @click="startCreate">录一条报价</button>
  </div>

  <!-- 录入/修改共用一张卡；价格不合格式时输入框走 bad 样式 -->
  <section v-if="showing" class="card enter">
    <h2>{{ editingId === null ? '录一条报价' : '改这一条' }}</h2>
    <div class="grid">
      <label>
        <span>品种<em>必填</em></span>
        <input v-model="form.variety" placeholder="例如：净皮甜" />
      </label>
      <label>
        <span>等级</span>
        <input v-model="form.grade" placeholder="统货 / 一级 / 精品（可留空）" />
      </label>
      <label>
        <span>价格<em>必填</em></span>
        <input v-model="form.price" placeholder="3.85" :class="{ bad: form.price !== '' && !priceOk }" />
      </label>
      <label>
        <span>单位<em>必填</em></span>
        <input v-model="form.unit" placeholder="元/斤" />
      </label>
      <label>
        <span>报价日期<em>必填</em></span>
        <input v-model="form.quotedOn" type="date" />
      </label>
      <label>
        <span>报价来源<em>必填</em></span>
        <input v-model="form.sourceRef" placeholder="哪个市场 / 哪个收购商" />
      </label>
    </div>
    <p class="hint">
      价格只填数字：<strong>3.85</strong>，不要写「约 4 元」。单位跟数字分开填，不然比不了。
    </p>
    <div class="acts">
      <button class="primary" :disabled="saving || form.variety === '' || form.sourceRef === ''" @click="save">
        {{ saving ? '保存中…' : '保存' }}
      </button>
      <button @click="cancel">取消</button>
    </div>
  </section>

  <p v-if="loading" class="muted">读取中…</p>
  <p v-else-if="error" class="err">{{ error }}</p>
  <p v-else-if="items.length === 0" class="muted">还没有报价。点右上角「录一条报价」。</p>

  <!-- 列表四态：读取中 / 出错 / 空 / 表格；涨跌列由 changeOf 算，不来自后端字段 -->
  <div v-else class="wrap">
    <table class="ct">
      <thead>
        <tr>
          <th>品种 / 单位</th>
          <th>等级</th>
          <th>价格</th>
          <th>涨跌</th>
          <th>报价日</th>
          <th>上一条</th>
          <th>来源</th>
          <th class="op">操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(row, i) in items" :key="row.id" :style="{ '--i': Math.min(i, 8) }">
          <td>
            <div class="t">{{ row.variety }}</div>
            <div class="b">{{ row.unit }}</div>
          </td>
          <td class="nowrap">{{ row.grade ?? '—' }}</td>
          <td class="num">{{ row.price }}</td>
          <td class="num">
            <span v-if="changeOf(row) !== null" :class="(changeOf(row) ?? 0) > 0 ? 'up' : (changeOf(row) ?? 0) < 0 ? 'down' : ''">
              {{ (changeOf(row) ?? 0) > 0 ? '+' : '' }}{{ changeOf(row) }}
            </span>
            <!-- ⚠️ 只有一条报价时是"没有可比"，不是"没涨没跌" -->
            <span v-else class="muted" title="还没有更早的报价可比">—</span>
          </td>
          <td class="nowrap">{{ row.quoted_on }}</td>
          <td class="nowrap">{{ row.prev_price === null ? '—' : `${row.prev_price}（${row.prev_on}）` }}</td>
          <td class="src" :title="row.source_ref">{{ row.source_ref }}</td>
          <td class="op">
            <button class="mini" @click="startEdit(row)">改</button>
            <button class="mini warn" @click="remove(row)">删</button>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped src="../table.css"></style>
