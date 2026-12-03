<script setup lang="ts">
/**
 * 操作记录：谁在什么时候改了什么、改动前后是什么。
 *
 * ⚠️ **默认就显示全部**（不过滤）：这一页的主要用法是"出事了翻记录"，
 *    而不是"查某一项"。过滤是缩小范围的工具，不是入口。
 * ⚠️ 改动前后**按字段列出来**，不直接甩 JSON：甩 JSON 的话
 *    "title 从 A 变成 B"要人去两个大括号里对，而这是最常看的东西。
 *    想看原始的可以展开（原始值是唯一不会骗人的）。
 */
// 侧栏「操作记录」：进页面打 listAudit(筛选条件)，只读，没有任何写操作。
// 一行对应一条 audit_log 记录，before/after 是改动前后的整行快照。
import { computed, onMounted, ref } from 'vue'

import { listAudit, type AuditRow } from '../api'
import { fmtLocalMinute } from '../composables'
import { useList, useToast } from '../composables'

/**
 * ⚠️ 过滤条件在**服务端**做（`?entity=&entityId=&actorEmail=`）。
 *    拉全量再本地筛的话，超过 500 条之后"最近的事"就看不全了。
 */
const filter = ref({ entity: '', entityId: '', actorEmail: '' })
const { items, loading, error, reload } = useList<AuditRow>(() =>
  listAudit({
    entity: filter.value.entity,
    entityId: filter.value.entityId,
    actorEmail: filter.value.actorEmail,
  })
)
const { toast, flash } = useToast()

/** 展开了哪些行的原始 JSON。⚠️ 用 Set 而不是给每行加字段：列表会被整体替换 */
const open = ref<Set<number>>(new Set())

// action 串 → 人话。键必须跟后端写审计时的 action 一致，漏了会退回显示原始串
const ACTION_NAME: Record<string, string> = {
  'content.create': '新建内容',
  'content.update': '改动内容',
  'content.submit': '提交审定',
  'content.review': '审定',
  'content.deprecate': '作废',
  'source.create': '加来源',
  'source.update': '改来源',
  'source.delete': '删来源',
  'price.create': '录行情',
  'price.update': '改行情',
  'price.delete': '删行情',
  'observation.create': '记观测',
  'observation.update': '改观测',
  'observation.status': '改观测状态',
  'observation.delete': '删观测',
  'admin.login': '登录',
  'admin.login_failed': '登录失败',
  'admin.status': '停用/启用管理员',
  'admin.rename': '改管理员名字',
  'admin.password': '改密码',
  'publish.request': '排了一次发布',
}

/**
 * 字段名 → 人话。
 * ⚠️ 不翻译的话，界面上是 `superseded_kb_id`、`review_org` 这种列名，
 *    而看记录的人（站长，不是开发）对不上。
 */
const FIELD_NAME: Record<string, string> = {
  kb_id: '条目编号',
  title: '标题',
  body: '正文',
  stages: '期别',
  region: '产区',
  dosage: '剂量',
  review: '审定人',
  review_org: '审定人单位',
  superseded_kb_id: '替代条目',
  source_ref: '来源',
  source_date: '来源日期',
  source_type: '来源类型',
  advice_kind: '建议类型',
  source_id: '来源库链接',
  summary: '摘要',
  tag: '标签',
  published_on: '文件日期',
  status: '状态',
  detail: '说明',
  level: '程度',
  target_version: '目标版本',
  display_name: '名字',
  email: '邮箱',
  password_changed: '改了密码',
}

// 状态值 → 人话；fmt() 用它把 before/after 里的状态字段翻掉，不用把整行甩给读者
const STATUS_NAME: Record<string, string> = {
  draft: '草稿',
  unreviewed: '待审定',
  expert_approved: '已审定',
  deprecated: '已废弃',
  published: '已发布',
  archived: '已归档',
  active: '启用',
  disabled: '停用',
}

/**
 * 把快照里一个字段值变成能上屏的文本。
 * @param v 来自 audit 行的 before/after 里的某个值（可能是 null、数组、对象、状态串）
 * @returns null 给"（空）"、状态串给中文、数组用"、"连、对象降级成 JSON
 */
const fmt = (v: unknown): string => {
  if (v === null || v === undefined) return '（空）'
  if (typeof v === 'string' && STATUS_NAME[v] !== undefined) return STATUS_NAME[v]
  if (Array.isArray(v)) return v.length === 0 ? '（空）' : v.join('、')
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/** 这次改动涉及哪些字段（前后任一有值就算） */
/**
 * 这次改动涉及哪些字段名（前后任一有值就算）。
 * @param row 来自 listAudit 的一条；before 为空（新建）/after 为空（删除）时也对
 * @returns 字段名数组，模板拿去逐字段取 FIELD_NAME 中文名
 */
function changedFields(row: AuditRow): string[] {
  const keys = new Set([...Object.keys(row.before ?? {}), ...Object.keys(row.after ?? {})])
  return [...keys]
}

/** ⚠️ 本地时间显示。用 `toISOString()` 直接截的话，东八区的记录会显示成 UTC（差 8 小时） */
// 时间列直接用公共格式化（这里起个别名，模板里写 at(row.at) 更短）
const at = fmtLocalMinute

/**
 * 展开/收起某一行的原始 JSON。
 * @param id 来自 audit 行的 id（数字主键）
 * @sideEffect 换一个新 Set 赋给 open，让 Vue 认到变化
 */
function toggle(id: number): void {
  const s = new Set(open.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  open.value = s
}

/**
 * 按当前三个输入框重新筛。
 * @sideEffect 重新打 listAudit（条件走查询串，服务端筛），并用飘条报筛出多少条
 */
async function apply(): Promise<void> {
  await reload()
  flash(`筛出 ${items.value.length} 条`)
}

/**
 * 清空三个条件再取一遍。
 * @sideEffect 同样的接口，只是不带查询串
 */
async function clearFilter(): Promise<void> {
  filter.value = { entity: '', entityId: '', actorEmail: '' }
  await reload()
}

// 挂载就取全部记录（不过滤）：这一页的主用法是"出事了翻记录"
onMounted(reload)

/** 有几次是"被拒绝"，单独提示一下 —— 那是安全事件 */
const rejectedCount = computed(() => items.value.filter((r) => r.action === 'admin.login_failed').length)
</script>

<template>
  <p v-if="toast" class="toast">{{ toast }}</p>

  <!-- 顶部筛选条：三个条件都走后端查询串，回车或点「筛」才生效 -->
  <div class="bar">
    <div class="filters">
      <input v-model="filter.actorEmail" placeholder="按操作人邮箱" aria-label="操作人邮箱" @keyup.enter="apply" />
      <input v-model="filter.entity" placeholder="按对象（content_items…）" aria-label="对象" @keyup.enter="apply" />
      <input v-model="filter.entityId" placeholder="按对象 id" aria-label="对象 id" @keyup.enter="apply" />
      <button class="mini" @click="apply">筛</button>
      <button class="mini" @click="clearFilter">清空</button>
    </div>
    <p class="muted">{{ items.length }} 条</p>
  </div>

  <p v-if="rejectedCount > 0" class="warnbar">
    这段时间里有 <strong>{{ rejectedCount }}</strong> 次登录失败。如果不是自己敲错了密码，就得看看是谁在试。
  </p>

  <p v-if="loading" class="muted">读取中…</p>
  <p v-else-if="error" class="err">{{ error }}</p>
  <p v-else-if="items.length === 0" class="muted">没有匹配的记录。</p>

  <!-- 记录表：一行一条审计，"改动"列按 新建 / 删除 / 改动 三种形态分别渲染 -->
  <div v-else class="wrap">
    <table class="ct">
      <colgroup>
        <col style="width: 158px" />
        <col style="width: 190px" />
        <col />
      </colgroup>
      <thead>
        <tr>
          <th>时间</th>
          <th>谁 / 干了什么</th>
          <th>改动</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(row, i) in items" :key="row.id" :style="{ '--i': Math.min(i, 8) }">
          <td class="nowrap">{{ at(row.at) }}</td>
          <td>
            <div class="t">{{ row.actor_email }}</div>
            <div class="b">
              {{ ACTION_NAME[row.action] ?? row.action }}
              <span v-if="row.entity_id" class="muted">· {{ row.entity_id.slice(0, 12) }}</span>
            </div>
          </td>
          <td>
            <!-- 新建：只有"改成什么" -->
            <template v-if="row.before === null && row.after !== null">
              <div class="line">
                <span class="fv">新建</span>
                <span v-for="k in changedFields(row)" :key="k" class="pair">
                  <span class="fk">{{ FIELD_NAME[k] ?? k }}</span>
                  <span class="fv">{{ fmt((row.after ?? {})[k]) }}</span>
                </span>
              </div>
            </template>
            <!-- 删除：只有"原来是什么" -->
            <template v-else-if="row.after === null && row.before !== null">
              <div class="line">
                <span class="fv del">删除</span>
                <span v-for="k in changedFields(row)" :key="k" class="pair">
                  <span class="fk">{{ FIELD_NAME[k] ?? k }}</span>
                  <span class="fv">{{ fmt((row.before ?? {})[k]) }}</span>
                </span>
              </div>
            </template>
            <!-- 改动：逐字段列出 前 → 后 -->
            <template v-else>
              <div v-for="k in changedFields(row)" :key="k" class="line">
                <span class="fk">{{ FIELD_NAME[k] ?? k }}</span>
                <span class="was">{{ fmt((row.before ?? {})[k]) }}</span>
                <span class="arrow">→</span>
                <span class="now">{{ fmt((row.after ?? {})[k]) }}</span>
              </div>
            </template>
            <p v-if="row.note" class="note">{{ row.note }}</p>
            <button class="raw" @click="toggle(row.id)">{{ open.has(row.id) ? '收起原始' : '看原始' }}</button>
            <pre v-if="open.has(row.id)" class="json">{{ JSON.stringify({ before: row.before, after: row.after }, null, 2) }}</pre>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped src="../table.css"></style>

<style scoped>
  .filters {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .filters input {
    width: 210px;
    padding: 6px 10px;
    font-size: 13px;
  }
  .warnbar {
    margin: 0 0 12px;
    padding: 10px 12px;
    background: #fdf8ee;
    border-radius: 8px;
    font-size: 13px;
    color: var(--attn);
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
    margin-bottom: 2px;
    line-height: 1.6;
  }
  .pair {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
  }
  .fk {
    color: var(--ink2);
    font-size: 12px;
  }
  .fv,
  .was,
  .now {
    word-break: break-word;
    font-size: 13px;
  }
  .was {
    color: var(--ink2);
    text-decoration: line-through;
    text-decoration-color: var(--line);
  }
  .now {
    color: var(--primary-dark);
    font-weight: 600;
  }
  .arrow {
    color: var(--ink2);
  }
  .fv.del {
    color: var(--garnet);
  }
  .note {
    margin: 4px 0 0;
    font-size: 12px;
    color: var(--attn);
  }
  .raw {
    margin-top: 4px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--ink2);
    font-size: 12px;
    text-decoration: underline;
  }
  .json {
    max-height: 240px;
    margin: 6px 0 0;
    padding: 8px 10px;
    overflow: auto;
    background: var(--bg);
    border-radius: 6px;
    font-size: 11px;
    line-height: 1.5;
  }
</style>
