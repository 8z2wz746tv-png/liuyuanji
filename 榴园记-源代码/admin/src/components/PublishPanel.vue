<script setup lang="ts">
/**
 * 发布面板：点发布 + 看发布记录 + **看失败原因**。
 *
 * ⚠️ **发布不是"点完立刻生效"**：API 只把任务排进队列，**签名在 worker 里做**
 *    （私钥不给 API，见 docs/backend-v1/01-architecture.md）。
 *    所以这里的文案是"已排队"，不是"已发布" —— 写成"已发布"就是拿 200 冒充做完。
 *
 * ⚠️ **失败原因必须显示出来**：worker 没配密钥、守门没过、密钥跟 App 对不上……
 *    这些都会让发布失败。不显示的话运维看到的是"点了没反应"，而那是
 *    最难查的一种状态（没人会想到去翻队列日志）。
 */
// 无 props/emits 的整块面板，由 PublishView 直接挂上；数据全自己取。
import { computed, onMounted, ref } from 'vue'

import {
  listPublishJobs,
  listReleases,
  publishContent,
  publishStatus,
  type PublishJob,
  type PublishStatus,
  type ReleaseRow,
} from '../api'
import { fmtLocalMinute } from '../composables'

const releases = ref<ReleaseRow[]>([])
const jobs = ref<PublishJob[]>([])
const loading = ref(true)
const loadError = ref('')
const busy = ref(false)
const toast = ref('')
/** 「改了还没发」—— 让发布页第一屏就能看出"要不要点这个按钮" */
const status = ref<PublishStatus | null>(null)
/** 手机上现在该是这一版 —— 显示出来，"发布到底有没有生效"一眼能看到 */
const currentVersion = ref<number | null>(null)

// 自己的 6 秒飘条（没复用 composables 的 useToast：这份是组件内一次性写法）
function flash(msg: string): void {
  toast.value = msg
  setTimeout(() => {
    toast.value = ''
  }, 6000)
}

// 一次取三份：状态（要不要提示未发布）+ 发布记录 + 发布任务。
// 记录失败就整块报错停下；任务失败只当没有（记录能看就先给人看）
async function reload(): Promise<void> {
  const st = await publishStatus()
  status.value = st.ok ? st.data : null
  loading.value = true
  loadError.value = ''
  const [r, j] = await Promise.all([listReleases('kb'), listPublishJobs('kb')])
  loading.value = false
  if (!r.ok) {
    loadError.value = `${r.message}。${r.hint}`
    return
  }
  releases.value = r.data.items
  jobs.value = j.ok ? j.data.items : []
  currentVersion.value = releases.value[0]?.version ?? null
}

// 进发布页就取一次；发布成功后 publish() 会在 3 秒后自己再调一次
onMounted(reload)

/**
 * 点「发布现在这版」：先 confirm 再 prompt 要一句说明，然后 POST /admin/publish。
 * @sideEffect 排一个 worker 任务（不是立刻生效），并 3 秒后自动 reload 看结果
 * 失败时 flash 出 message+hint；说明留空则 note 传 null
 */
async function publish(): Promise<void> {
  if (busy.value) return
  /**
   * ⚠️ **发布前必须显式确认**：这是整套后台影响面最大的动作（整包替换、推到所有农户手机），
   *    只有"填说明的 prompt"顺带确认的话，回车就排队了。
   *    （对照：发布一条观测都有 confirm，发布整包反而没有——不对称。）
   */
  if (!window.confirm(`发布会**整包替换**农户手机上的全部内容（现在这一版 v${currentVersion.value ?? '—'} 将被覆盖）。确定发布吗？`)) return
  const note = window.prompt('这一版发了什么改动？（写一句，出事要能追）', '')
  if (note === null) return
  busy.value = true
  const r = await publishContent('kb', note.trim() === '' ? null : note.trim())
  busy.value = false
  if (!r.ok) {
    flash(`${r.message}。${r.hint}`)
    return
  }
  flash(`已排入发布队列（目标 v${r.data.targetVersion}）。签名在 worker 里做，几秒后刷新看结果`)
  // ⚠️ 隔一会儿自己刷一次：用户不该为了看结果手动点刷新
  setTimeout(() => void reload(), 3000)
}


/**
 * 排队超过 90 秒还没人取 → 签名 Worker 大概没在跑。
 * ⚠️ 这是个**静默故障**：任务永远 pending、包永远不更新，而页面上只显示"排队中"。
 *    实测：worker 停了以后用户以为"发布按钮没反应"。
 */
const STUCK_MS = 90_000
// 挑出"排队超过 90 秒还没开始签名"的那条任务，模板用它换成红字警告
const stuckJob = computed(() => {
  const now = Date.now()
  return jobs.value.find((j) => j.status === 'pending' && now - new Date(j.requested_at).getTime() > STUCK_MS) ?? null
})

// 「有没有没发的改动」+ 「最新版本号」，模板的黄条就靠这两个值
const unpublished = computed(() => {
  const latest = releases.value[0]?.version ?? null
  return { latest, changed: status.value?.changed === true }
})

/**
 * 一条发布任务的人话状态。
 * @param j 来自 listPublishJobs 的一条，status 只有 pending/ok/failed
 * @returns 模板直接显示的句子；failed 且没 error 时明确说是 bug
 */
function jobText(j: PublishJob): string {
  if (j.status === 'pending') return '排队中…'
  if (j.status === 'ok') return `已发布 v${j.target_version}`
  return `失败：${j.error ?? '（没写原因，这是 bug）'}`
}
</script>

<template>
  <section class="pub">
    <header>
      <p class="lead">手机上装的建议、政策资讯、行情、区域观测，都在这一份包里</p>
      <button class="primary" :disabled="busy" @click="publish">
        {{ busy ? '排队中…' : '发布现在这版' }}
      </button>
    </header>

    <p class="sub">
      手机里自带一份建议，<strong>只有签过名的包它才收</strong>；
      发的是<strong>整包替换</strong>（少一条就等于把那条删掉）。
      签名在 worker 里做，所以点完是「排队」，<strong>不是立刻生效</strong>。
    </p>

    <!-- 第一屏两种静默故障：排队卡住（红）优先于「改了还没发」（黄） -->
    <!-- 「改了还没发」/「排队卡住」两种静默故障，都放在第一屏 -->
    <p v-if="stuckJob !== null" class="err">
      ⚠️ v{{ stuckJob.target_version }} 的任务已经排队超过 90 秒还没开始签名 ——
      签名 Worker 可能没在运行。启动 worker 后它会自动接上，不用重新点发布。
    </p>
    <p v-else-if="unpublished.changed" class="hintbar">
      当前库里有<strong>未发布的改动</strong>，农户手机上看不到 —— 点右上角「发布现在这版」才会生效。
      库里现在：建议 {{ status?.current.entries }} · 政策资讯 {{ status?.current.notices }} ·
      行情 {{ status?.current.market }} · 观测 {{ status?.current.observations }}
    </p>

    <p v-if="toast" class="toast">{{ toast }}</p>
    <p v-if="loadError" class="err">{{ loadError }}</p>

    <!-- 左右两栏：左＝已发布的历史版本表，右＝最近的发布请求列表 -->
    <div class="cols">
      <div>
        <h3>发布记录</h3>
        <p v-if="loading" class="muted">读取中…</p>
        <p v-else-if="releases.length === 0" class="muted">还没发过。手机上现在是自带的那一版。</p>
        <table v-else>
          <thead>
            <tr>
              <th>版本</th>
              <th title="建议 + 政策资讯 + 行情 + 观测 的合计">条数</th>
              <th>谁发的</th>
              <th>时间</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in releases" :key="r.version">
              <td class="ver">
                v{{ r.version }}
                <span v-if="r.version === currentVersion" class="now" title="手机上该是这个版本">当前</span>
              </td>
              <td>{{ r.entry_count }}</td>
              <td>{{ r.released_by_email }}</td>
              <td class="t">{{ fmtLocalMinute(r.released_at) }}</td>
              <td class="t">{{ r.note ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div>
        <h3>最近的发布请求</h3>
        <p v-if="jobs.length === 0" class="muted">没有记录。</p>
        <ul v-else class="jobs">
          <li v-for="j in jobs" :key="j.id" :class="j.status">
            <span class="st">{{ j.status === 'ok' ? '成功' : j.status === 'failed' ? '失败' : '排队中' }}</span>
            <span class="jt">{{ jobText(j) }}</span>
            <span class="jm">{{ j.requested_by_email }} · {{ fmtLocalMinute(j.requested_at) }}</span>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>

<style scoped>
/* 「有未发布改动」提示条：黄色，跟错误（红）区分开 —— 这不是出错，是还没点发布 */
.hintbar {
  margin: 10px 0;
  padding: 10px 14px;
  border-radius: 10px;
  background: #fdf3e3;
  border: 1px solid #f0dcb4;
  color: #7a4e10;
  font-size: 13px;
}

  .pub {
    /* ⚠️ 不再有上边框和上边距：它现在是**一个独立页面**，不是挂在内容页末尾的一块 */
    margin-top: 0;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .lead {
    margin: 0;
    font-size: 13px;
    color: var(--ink2);
  }
  h3 {
    margin: 0 0 8px;
    font-size: 13px;
    color: var(--ink2);
  }
  .primary {
    padding: 9px 18px;
    border: 0;
    border-radius: 8px;
    background: var(--primary);
    color: #fff;
    font-weight: 600;
  }
  .primary:disabled {
    background: var(--line);
    color: var(--ink2);
  }
  .sub {
    max-width: 780px;
    margin: 6px 0 0;
    font-size: 13px;
    line-height: 1.7;
    color: var(--ink2);
  }
  /* 当前生效那一版：小徽标，不占一行 */
  .now {
    display: inline-block;
    margin-left: 6px;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--primary-soft);
    color: var(--primary-dark);
    font-size: 11px;
    font-weight: 600;
  }
  .sub strong {
    color: var(--ink);
  }
  code {
    padding: 1px 5px;
    background: var(--bg);
    border-radius: 4px;
  }
  .toast {
    margin: 12px 0 0;
    padding: 9px 12px;
    background: var(--primary-soft);
    border-radius: 8px;
    color: var(--primary-dark);
  }
  .err {
    padding: 10px 12px;
    color: var(--garnet);
    background: #fdf2f4;
    border-radius: 8px;
  }
  .cols {
    display: grid;
    grid-template-columns: 1.4fr 1fr;
    gap: 22px;
    margin-top: 16px;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    overflow: hidden;
  }
  th,
  td {
    padding: 8px 10px;
    text-align: left;
    border-bottom: 1px solid var(--line);
    font-size: 13px;
  }
  th {
    background: var(--bg);
    color: var(--ink2);
    font-weight: 600;
  }
  tbody tr:last-child td {
    border-bottom: 0;
  }
  .t {
    color: var(--ink2);
  }
  .jobs {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .jobs li {
    padding: 8px 10px;
    margin-bottom: 6px;
    background: var(--card);
    border: 1px solid var(--line);
    border-left-width: 3px;
    border-radius: 6px;
    font-size: 13px;
  }
  .jobs li.ok {
    border-left-color: var(--primary);
  }
  /* ⚠️ 失败用红：这个颜色在这一页只表示"要人来看一眼" */
  .jobs li.failed {
    border-left-color: var(--garnet);
    color: var(--garnet);
  }
  .jobs li.pending {
    border-left-color: var(--attn);
  }
  .st {
    display: inline-block;
    margin-right: 6px;
    font-weight: 600;
  }
  .jm {
    display: block;
    margin-top: 2px;
    font-size: 12px;
    color: var(--ink2);
  }
  .muted {
    color: var(--ink2);
    font-size: 13px;
  }
</style>
