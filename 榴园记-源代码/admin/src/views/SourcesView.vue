<script setup lang="ts">
/**
 * 来源库：手册 / 论文 / 网站 / 专家口述。
 *
 * ⚠️ 界面上要显示**引用数**：一条来源到底还有人用没有，直接决定"能不能删"。
 *    不显示的话，运维点了删除才被告知"被 3 条内容引着"。
 * ⚠️ 改一条来源**不会**改动已经用过它的内容 —— 内容上那三个字段是**快照**
 *    （见 backend/migrations/026 的说明）。所以这里不提供"同步到内容"这种按钮：
 *    要让某条内容换来源，得去编辑那条内容（会退回草稿、重新审定）。
 */
// 侧栏「来源库」对应的视图：进页面打 listSources()，写操作落 create/update/deleteSource。
// 表格里每列对应 SourceRow 的字段（ref / org / source_type / ref_date / used_by）。
import { onMounted, ref } from 'vue'

import {
  createSource,
  deleteSource,
  listSources,
  updateSource,
  type SourcePayload,
  type SourceRow,
} from '../api'
import { SOURCE_TYPE_IDS, SOURCE_TYPE_LABELS } from '../labels'
import { useList, useToast } from '../composables'

const { items, loading, error, reload } = useList<SourceRow>(listSources)
const { toast, flash } = useToast()

/**
 * 空表单初值。
 * @returns SourcePayload；类型默认 manual，日期留空等用户选（必填项靠按钮 disabled 挡）
 */
const empty = (): SourcePayload => ({
  ref: '', sourceType: 'manual', refDate: '', org: '', note: '',
})
/** 打开表单时的快照：判断"有没有填了没存" */
let formSnapshot = ''

/**
 * 关表单，填过又没存就先问一句。
 * @sideEffect 改 showing / editingId，回到列表
 */
function cancel(): void {
  if (formSnapshot !== '' && JSON.stringify(form.value) !== formSnapshot) {
    if (!window.confirm('表单里还有没保存的改动，确定丢掉吗？')) return
  }
  showing.value = false
  editingId.value = null
}

const form = ref<SourcePayload>(empty())
const editingId = ref<string | null>(null)
const showing = ref(false)
const saving = ref(false)
const filter = ref('')

onMounted(reload)

/** 按引用数倒序 + 关键字过滤。⚠️ 过滤只在本地做，列表一次最多给 500 条 */
// 关键字匹配 ref 或 org（都不区分大小写）；排序先按 used_by 降序，同引用数时日期新的在前
const shown = () => {
  const kw = filter.value.trim().toLowerCase()
  const list = items.value.filter(
    (s) => kw === '' || s.ref.toLowerCase().includes(kw) || (s.org ?? '').toLowerCase().includes(kw)
  )
  return [...list].sort((a, b) => b.used_by - a.used_by || b.ref_date.localeCompare(a.ref_date))
}

/** 打开"加一条"：清空 editingId、重置表单，并记下快照给 cancel() 判断有没有改动 */
function startCreate(): void {
  editingId.value = null
  showing.value = true
  form.value = empty()
  formSnapshot = JSON.stringify(form.value)
}

/**
 * 打开"改这一条"：把行数据搬进表单（snake_case → camelCase）。
 * @param row 来自表格里点「改」的那一行；可空字段在这里补成空串给 input 用
 */
function startEdit(row: SourceRow): void {
  editingId.value = row.id
  showing.value = true
  form.value = {
    ref: row.ref,
    sourceType: row.source_type ?? 'manual',
    refDate: row.ref_date,
    org: row.org ?? '',
    note: row.note ?? '',
  }
  formSnapshot = JSON.stringify(form.value)
}

/**
 * 保存表单：editingId 为空走新建，否则走改。
 * @sideEffect 第一次失败时把 fieldErrors 一起飘出来（守门一次会报多条），成功后关表单并 reload
 */
async function save(): Promise<void> {
  if (saving.value) return
  saving.value = true
  const p: SourcePayload = {
    ...form.value,
    org: form.value.org === '' ? null : (form.value.org ?? null),
    note: form.value.note === '' ? null : (form.value.note ?? null),
  }
  const r = editingId.value === null ? await createSource(p) : await updateSource(editingId.value, p)
  saving.value = false
  if (!r.ok) {
    const fe = r.fieldErrors ?? []
    const detail = fe.join('；')
    flash(detail === '' ? `${r.message}。${r.hint}` : `${r.message}：${detail}`)
    return
  }
  showing.value = false
  editingId.value = null
  flash('存好了')
  await reload()
}

/**
 * 删一条来源。
 * @param row 来自表格行；被内容引用时后端会拒，这里只如实飘出 message+hint
 * @sideEffect 成功后 reload 列表
 */
async function remove(row: SourceRow): Promise<void> {
  if (!window.confirm(`删掉来源「${row.ref}」？`)) return
  const r = await deleteSource(row.id)
  if (!r.ok) {
    // ⚠️ "被引用了不能删"是**预期内**的拒绝，把下一步说清楚
    flash(`${r.message}。${r.hint}`)
    return
  }
  flash('删掉了')
  await reload()
}
</script>

<template>
  <p v-if="toast" class="toast">{{ toast }}</p>

  <!-- 顶部工具条：本地关键字过滤 + 打开新增表单 -->
  <div class="bar">
    <div class="searchbox">
      <input v-model="filter" placeholder="搜资料名或机构" aria-label="搜索来源" />
    </div>
    <button class="primary" @click="startCreate">加一条来源</button>
  </div>

  <!-- 新增/编辑共用一张卡：editingId 为 null 是新增，否则是改 -->
  <section v-if="showing" class="card enter">
    <h2>{{ editingId === null ? '加一条来源' : '改这一条' }}</h2>
    <div class="grid">
      <label class="full">
        <span>资料名（要指得到）<em>必填</em></span>
        <input v-model="form.ref" placeholder="《xx石榴栽培手册》2023 版 p42，或者一个网址" />
      </label>
      <label>
        <span>类型<em>必填</em></span>
        <select v-model="form.sourceType">
          <option v-for="t in SOURCE_TYPE_IDS" :key="t" :value="t">{{ SOURCE_TYPE_LABELS[t] }}</option>
        </select>
      </label>
      <label>
        <span>资料日期<em>必填</em></span>
        <input v-model="form.refDate" type="date" />
      </label>
      <label>
        <span>机构</span>
        <input v-model="form.org" placeholder="xx区农技站（可留空）" />
      </label>
      <label class="full">
        <span>备注</span>
        <input v-model="form.note" placeholder="可留空" />
      </label>
    </div>
    <p class="hint">
      同一份资料（同名同日期）只能有一条。⚠️ 改这里<strong>不会</strong>改动已经用过它的内容 ——
      内容上存的是当时的快照，要让某条内容换来源得去编辑那条内容。
    </p>
    <div class="acts">
      <button class="primary" :disabled="saving || form.ref === '' || form.refDate === ''" @click="save">
        {{ saving ? '保存中…' : '保存' }}
      </button>
      <button @click="cancel">取消</button>
    </div>
  </section>

  <p v-if="loading" class="muted">读取中…</p>
  <p v-else-if="error" class="err">{{ error }}</p>
  <p v-else-if="items.length === 0" class="muted">还没有来源。录内容时的「来源」是必填的，先在这儿把常用的资料录进来。</p>

  <!-- 列表：加载中 / 出错 / 空 / 表格 四态互斥 -->
  <div v-else class="wrap">
    <table class="ct">
      <colgroup>
        <col style="width: 280px" />
        <col style="width: 150px" />
        <col style="width: 140px" />
        <col style="width: 118px" />
        <col style="width: 80px" />
        <col style="width: 120px" />
      </colgroup>
      <thead>
        <tr>
          <th>资料</th>
          <th>机构</th>
          <th>类型</th>
          <th>日期</th>
          <th>引用</th>
          <th class="op">操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(row, i) in shown()" :key="row.id" :style="{ '--i': Math.min(i, 8) }">
          <td>
            <div class="t">{{ row.ref }}</div>
            <div v-if="row.note" class="b">{{ row.note }}</div>
          </td>
          <td class="nowrap">{{ row.org ?? '—' }}</td>
          <td class="nowrap">{{ row.source_type ? SOURCE_TYPE_LABELS[row.source_type] : '—' }}</td>
          <td class="nowrap">{{ row.ref_date }}</td>
          <td class="num">{{ row.used_by }}</td>
          <td class="op">
            <button class="mini" @click="startEdit(row)">改</button>
            <button class="mini warn" :title="row.used_by > 0 ? '被内容引用着，删不掉' : '删掉'" @click="remove(row)">删</button>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped src="../table.css"></style>

<style scoped>
  .searchbox {
    width: 300px;
  }
  .searchbox input {
    font-size: 13px;
  }
</style>
