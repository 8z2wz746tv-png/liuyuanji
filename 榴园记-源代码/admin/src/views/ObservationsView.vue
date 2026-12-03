<script setup lang="ts">
/**
 * 区域观测：站里对这片产区的判断（病虫害 / 物候 / 灾害）。
 *
 * ⚠️ **跟农户自己的观测不是一回事**：那边是"我的园子"，这边是"这片产区"。
 *    界面上要写清楚，不然录的人会以为是替某个农户记的。
 * ⚠️ **状态是个明确的动作**：草稿 →（标为已发布）→ 才进签名包。
 *    所以列表里把「标为已发布」做成一个按钮，并说明"发了就上所有农户手机"。
 * ⚠️ 已发布的不许改内容：要改先退回草稿（后端会拒，界面上也把「改」藏掉）。
 */
// 侧栏「区域观测」：进页面打 listObservations()，写操作落 create/update/setStatus/deleteObservation。
// 状态机是 draft → published → archived，只有 published 会进签名包（后端决定，界面只负责说清）。
import { onMounted, ref } from 'vue'

import {
  createObservation,
  deleteObservation,
  listObservations,
  setObservationStatus,
  updateObservation,
  type ObservationPayload,
  type ObservationRow,
} from '../api'
import UnpublishedBar from '../components/UnpublishedBar.vue'
import { STAGE_OPTIONS, stageText } from '../labels'
import { useList, useToast, todayLocal } from '../composables'

/** 本地日期（公共实现，别各写一份） */
const today = todayLocal

const { items, loading, error, reload } = useList<ObservationRow>(listObservations)
const { toast, flash } = useToast()

// 三个枚举的中文名，键跟 ObservationRow 的 kind/level/status 对齐；下拉与徽标都从这里取
const KIND_NAME: Record<ObservationRow['kind'], string> = {
  pest: '虫害',
  disease: '病害',
  phenology: '物候',
  weather_damage: '灾害',
}
const LEVEL_NAME: Record<ObservationRow['level'], string> = { low: '轻', medium: '中', high: '重' }
const STATUS_NAME: Record<ObservationRow['status'], string> = {
  draft: '草稿',
  published: '已发布',
  archived: '已归档',
}

/**
 * 空表单初值。
 * @returns ObservationPayload；stages 给空数组（= 不限期别），日期默认今天，产区默认 'xx'
 */
const empty = (): ObservationPayload => ({
  region: 'xx', kind: 'disease', subject: '', level: 'medium', observedOn: today(),
  stages: [], detail: '', sourceRef: '', sourceDate: today(),
})
/** 打开表单时的快照：判断"有没有填了没存" */
let formSnapshot = ''

/** 关表单；填过又没存先 confirm，避免误点丢掉录入 */
function cancel(): void {
  if (formSnapshot !== '' && JSON.stringify(form.value) !== formSnapshot) {
    if (!window.confirm('表单里还有没保存的改动，确定丢掉吗？')) return
  }
  showing.value = false
  editingId.value = null
}

const form = ref<ObservationPayload>(empty())
const editingId = ref<string | null>(null)
const showing = ref(false)
const saving = ref(false)


// 挂载取一次列表；写操作成功后各函数自己 reload
onMounted(reload)

/** 打开"记一条"：清空编辑中的 id、表单回到 empty()，并记快照 */
function startCreate(): void {
  editingId.value = null
  showing.value = true
  form.value = empty()
  formSnapshot = JSON.stringify(form.value)
}

/**
 * 打开"改这一条"。
 * @param row 来自表格里点「改」的那一行（已发布的没有这个按钮）；stages 为空时补成空数组
 */
function startEdit(row: ObservationRow): void {
  editingId.value = row.id
  showing.value = true
  form.value = {
    region: row.region,
    kind: row.kind,
    subject: row.subject,
    level: row.level,
    observedOn: row.observed_on,
    stages: row.stages ?? [],
    detail: row.detail,
    sourceRef: row.source_ref,
    sourceDate: row.source_date,
  }
  formSnapshot = JSON.stringify(form.value)
}

/**
 * 多选期别：点一下加/去掉一个 id。
 * @param id 来自 STAGE_OPTIONS 的 s.id（期别词表的稳定串）
 * @sideEffect 改 form.stages；保存时随 payload 一起发
 */
function toggleStage(id: string): void {
  const cur = form.value.stages ?? []
  form.value.stages = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]
}

/**
 * 保存观测：按 editingId 决定 create 还是 update。
 * @sideEffect 成功后关表单 + reload；新建时飘的是"草稿，确认之后再发布"，
 * 因为草稿不进签名包，不这么说录的人会以为农户已经看到了
 */
async function save(): Promise<void> {
  if (saving.value) return
  saving.value = true
  const r = editingId.value === null ? await createObservation(form.value) : await updateObservation(editingId.value, form.value)
  saving.value = false
  if (!r.ok) {
    const fe = r.fieldErrors ?? []
    const detail = fe.join('；')
    flash(detail === '' ? `${r.message}。${r.hint}` : `${r.message}：${detail}`)
    return
  }
  // ⚠️ 先算再清 editingId（否则编辑保存也显示"记下了"）
  const wasEdit = editingId.value !== null
  showing.value = false
  editingId.value = null
  flash(wasEdit ? '改好了' : '记下了（草稿，确认之后再发布）')
  await reload()
}

/**
 * 改状态（标为已发布 / 退回草稿 / 归档）。
 * @param row 来自表格行；@param status 只要 published 会先 confirm（发出去上所有农户手机）
 * @sideEffect 打 POST /admin/observations/:id/status，成功后 reload
 */
async function setStatus(row: ObservationRow, status: ObservationRow['status']): Promise<void> {
  if (status === 'published' && !window.confirm(`把「${row.subject}」标为已发布？发布之后所有农户手机上都会看到。`)) return
  const r = await setObservationStatus(row.id, status)
  if (!r.ok) {
    flash(`${r.message}。${r.hint}`)
    return
  }
  flash(status === 'published' ? '已发布，下次发布进签名包' : `已改为「${STATUS_NAME[status]}」`)
  await reload()
}

/**
 * 删一条观测（界面上已发布的不给删，要先退回草稿）。
 * @param row 来自表格行；confirm 里提醒"归档能留痕，删掉就没了"
 * @sideEffect 成功后 reload
 */
async function remove(row: ObservationRow): Promise<void> {
  if (!window.confirm(`删掉「${row.subject}」这条观测？归档能留痕，删掉就没了。`)) return
  const r = await deleteObservation(row.id)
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
  <!-- ⚠️ 第二个静默陷阱：观测存成草稿时**既不进包、也不算"未发布改动"**，
       用户会以为"发布了却没更新"。这条说明把规则摆在脸上。 -->
  <p class="rulehint">
    观测的「草稿」<b>不会进签名包</b> —— 确认无误后点「标为已发布」，再点「发布」才会到农户手机上。
  </p>

  <!-- 顶部工具条：条数 + 打开录入表单 -->
  <div class="bar">
    <p class="muted">{{ items.length }} 条记录</p>
    <button class="primary" @click="startCreate">记一条观测</button>
  </div>

  <section v-if="showing" class="card enter">
    <h2>{{ editingId === null ? '记一条观测' : '改这一条' }}</h2>
    <p class="hint">
      ⚠️ 这里记的是<strong>这片产区</strong>的情况（"今年干腐病偏重"），
      不是某个农户自己园子里的 —— 那个是农户自己在 App 里拍的。
    </p>
    <!-- 表单：基本字段 + 期别多选（chip 按钮）+ 说明 -->
    <div class="grid">
      <label>
        <span>产区<em>必填</em></span>
        <input v-model="form.region" placeholder="xx" />
      </label>
      <label>
        <span>类别<em>必填</em></span>
        <select v-model="form.kind">
          <option v-for="(n, k) in KIND_NAME" :key="k" :value="k">{{ n }}</option>
        </select>
      </label>
      <label>
        <span>对象<em>必填</em></span>
        <input v-model="form.subject" placeholder="干腐病 / 桃蛀螟 / 萌芽期" />
      </label>
      <label>
        <span>发生程度<em>必填</em></span>
        <select v-model="form.level">
          <option v-for="(n, k) in LEVEL_NAME" :key="k" :value="k">{{ n }}</option>
        </select>
      </label>
      <label>
        <span>观测日期<em>必填</em></span>
        <input v-model="form.observedOn" type="date" />
      </label>
      <label>
        <span>来源<em>必填</em></span>
        <input v-model="form.sourceRef" placeholder="本站巡查 / 区农技站通报" />
      </label>
      <div class="full">
        <span class="lbl">关联期别（可多选，留空表示不限）</span>
        <div class="picks">
          <button
            v-for="s in STAGE_OPTIONS"
            :key="s.id"
            type="button"
            class="pick"
            :class="{ on: (form.stages ?? []).includes(s.id) }"
            :title="s.full"
            @click="toggleStage(s.id)"
          >
            {{ s.short }}
          </button>
        </div>
      </div>
      <label class="full">
        <span>说明<em>必填</em></span>
        <textarea v-model="form.detail" rows="3" placeholder="看到什么、建议怎么做" />
      </label>
    </div>
    <div class="acts">
      <button class="primary" :disabled="saving || form.subject === '' || form.detail === '' || form.sourceRef === ''" @click="save">
        {{ saving ? '保存中…' : '保存' }}
      </button>
      <button @click="cancel">取消</button>
    </div>
  </section>

  <p v-if="loading" class="muted">读取中…</p>
  <p v-else-if="error" class="err">{{ error }}</p>
  <p v-else-if="items.length === 0" class="muted">还没有记录。</p>

  <!-- 列表四态；操作列按状态互斥：草稿可改/发布/删，已发布只能退回草稿或归档 -->
  <div v-else class="wrap">
    <table class="ct">
      <colgroup>
        <col style="width: 300px" />
        <col style="width: 78px" />
        <col style="width: 76px" />
        <col style="width: 104px" />
        <col style="width: 106px" />
        <col style="width: 88px" />
        <col style="width: 176px" />
      </colgroup>
      <thead>
        <tr>
          <th>对象 / 说明</th>
          <th>类别</th>
          <th>程度</th>
          <th>期别</th>
          <th>观测日</th>
          <th>状态</th>
          <th class="op">操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(row, i) in items" :key="row.id" :style="{ '--i': Math.min(i, 8) }">
          <td :title="row.detail">
            <div class="t">{{ row.subject }}</div>
            <div class="b">{{ row.detail }}</div>
          </td>
          <td class="nowrap">{{ KIND_NAME[row.kind] }}</td>
          <td class="nowrap" :class="row.level === 'high' ? 'lv-high' : ''">{{ LEVEL_NAME[row.level] }}</td>
          <td class="nowrap" :title="stageText(row.stages, 9)">{{ stageText(row.stages) }}</td>
          <td class="nowrap">{{ row.observed_on }}</td>
          <td><span class="st" :class="row.status">{{ STATUS_NAME[row.status] }}</span></td>
          <td class="op">
            <button v-if="row.status !== 'published'" class="mini" @click="startEdit(row)">改</button>
            <button v-else class="mini" title="已发布的不许直接改，先退回草稿" @click="setStatus(row, 'draft')">退回草稿</button>
            <button v-if="row.status === 'draft'" class="mini ok" @click="setStatus(row, 'published')">标为已发布</button>
            <button v-if="row.status === 'published'" class="mini" @click="setStatus(row, 'archived')">归档</button>
            <button v-if="row.status !== 'published'" class="mini warn" @click="remove(row)">删</button>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped src="../table.css"></style>

<style scoped>
.rulehint {
  margin: 0 0 10px;
  padding: 8px 12px;
  border-radius: 10px;
  background: #f4f7f4;
  border: 1px solid var(--line2);
  color: var(--ink2);
  font-size: 12px;
}

  .picks {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .pick {
    padding: 5px 12px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: #fff;
    font-size: 12px;
    color: var(--ink2);
  }
  .pick:hover {
    border-color: var(--primary);
    color: var(--primary-dark);
  }
  .pick.on {
    border-color: var(--primary);
    background: var(--primary-soft);
    color: var(--primary-dark);
    font-weight: 600;
  }
  .st {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    white-space: nowrap;
    font-size: 12px;
    background: var(--bg);
    color: var(--ink2);
  }
  .st.published {
    background: var(--primary-soft);
    color: var(--primary-dark);
  }
  .st.draft {
    background: #fdf8ee;
    color: var(--attn);
  }
  .st.archived {
    opacity: 0.6;
  }
  .lv-high {
    color: var(--garnet);
    font-weight: 600;
  }
</style>
