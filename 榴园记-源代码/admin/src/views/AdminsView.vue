<script setup lang="ts">
/**
 * 管理员账号：停用 / 启用 / 改名 / 改自己的密码。
 *
 * ⚠️ **界面上没有"新建账号"**（后端也没有）。那不是漏了 —— 见
 *    `backend/src/modules/admin/routes.ts` 文件头：HTTP 能建号的话，
 *    任何拿到有效 token 的人都能再开一个，权限就没法回收。建号走命令行。
 *    所以这一页要**明写这一点**，否则运维会一直找那个按钮。
 * ⚠️ 改密码**只能改自己的**：管理员之间互相改密码等于谁都能接管别人账号。
 */
// 侧栏「管理员账号」：进页面打 listAdmins()，写操作落 setAdminStatus / renameAdmin / changeOwnPassword。
// 表格列对应 AdminAccountRow（email/display_name/role/status/password_updated_at/actions）。
import { onMounted, ref } from 'vue'

import { changeOwnPassword, listAdmins, renameAdmin, setAdminStatus, type AdminAccountRow } from '../api'
import { fmtLocalMinute } from '../composables'
import { useList, useToast } from '../composables'

const { items, loading, error, reload } = useList<AdminAccountRow>(listAdmins)
const { toast, flash } = useToast()

const pwd = ref({ current: '', next: '', confirm: '' })
const savingPwd = ref(false)
const editingId = ref<string | null>(null)
const nameDraft = ref('')

/** 密码更新时间：null 有专门文案（"没改过"≠"没值"），格式化本身走公共实现 */
/**
 * 密码更新时间的显示串。
 * @param iso 来自 AdminAccountRow.password_updated_at，可空
 * @returns 只留日期（YYYY-MM-DD）；null 给"没改过"
 */
function at(iso: string | null): string {
  if (iso === null) return '没改过'
  return fmtLocalMinute(iso).slice(0, 10)
}

// 挂载取一次账号列表；三个写操作成功后各自 reload
onMounted(reload)

/**
 * 停用/启用账号（按钮按当前状态决定往哪边切）。
 * @param row 来自表格行；停用会 confirm，因为"他手里的登录立刻失效"
 * @sideEffect 打 POST /admin/admins/:id/status，成功后 reload
 */
async function toggleStatus(row: AdminAccountRow): Promise<void> {
  const next = row.status === 'active' ? 'disabled' : 'active'
  const ask =
    next === 'disabled'
      ? `停用「${row.display_name}」？他手里的登录立刻失效。`
      : `重新启用「${row.display_name}」？`
  if (!window.confirm(ask)) return
  const r = await setAdminStatus(row.id, next)
  if (!r.ok) {
    const fe = r.fieldErrors ?? []
    const detail = fe.join('；')
    flash(detail === '' ? `${r.message}。${r.hint}` : `${r.message}：${detail}`)
    return
  }
  flash(next === 'disabled' ? '停用了，他手里的登录立刻失效' : '启用了')
  await reload()
}

/**
 * 进入行内改名态。
 * @param row 来自表格行；先把当前名字填进草稿，避免从空开始打
 */
function startRename(row: AdminAccountRow): void {
  editingId.value = row.id
  nameDraft.value = row.display_name
}

/**
 * 提交改名。
 * @param row 目标行；新名字取 nameDraft（input 双向绑定）
 * @sideEffect 打 PUT /admin/admins/:id/name，成功后退出编辑态并 reload
 */
async function saveName(row: AdminAccountRow): Promise<void> {
  const r = await renameAdmin(row.id, nameDraft.value)
  if (!r.ok) {
    flash(`${r.message}。${r.hint}`)
    return
  }
  editingId.value = null
  flash('改好了')
  await reload()
}

/**
 * 改自己的密码（路径里没有 id，只能改自己）。
 * @sideEffect 打 POST /admin/me/password；成功后清空三个输入框并 reload（刷新"改过密码"列）
 * 两遍不一致靠按钮 disabled 挡，后端仍会再校验一次长度
 */
async function savePwd(): Promise<void> {
  if (savingPwd.value) return
  savingPwd.value = true
  const r = await changeOwnPassword(pwd.value.current, pwd.value.next)
  savingPwd.value = false
  if (!r.ok) {
    flash(`${r.message}。${r.hint}`)
    return
  }
  pwd.value = { current: '', next: '', confirm: '' }
  flash('密码改了。别的设备上的登录不受影响，下次登录用新密码')
  await reload()
}
</script>

<template>
  <p v-if="toast" class="toast">{{ toast }}</p>

  <p class="note-card">
    ⚠️ 这里<strong>不能新建管理员</strong>。能建号的人必须是"已经有一个管理员账号的人" ——
    开放这个接口等于任何拿到登录的人都能再开一个，权限就收不回来了。
    要建号，在服务器上跑 <code>node scripts/admin-add.ts &lt;邮箱&gt; &lt;密码&gt; "名字"</code>。
  </p>

  <!-- 改密卡：三个输入框 + 一致性提示；服务端只认 current/next，confirm 只在本地校验 -->
  <section class="card enter">
    <h2>改我自己的密码</h2>
    <div class="grid">
      <label>
        <span>当前密码<em>必填</em></span>
        <input v-model="pwd.current" type="password" autocomplete="current-password" />
      </label>
      <label>
        <span>新密码（8~64 位）<em>必填</em></span>
        <input v-model="pwd.next" type="password" autocomplete="new-password" />
      </label>
      <!-- ⚠️ 必须再输一遍：密码是遮住的，输错只能等下次登录失败才发现 -->
      <label>
        <span>再输一遍新密码<em>必填</em></span>
        <input v-model="pwd.confirm" type="password" autocomplete="new-password" />
      </label>
    </div>
    <div class="acts">
      <button
        class="primary"
        :disabled="savingPwd || pwd.current === '' || pwd.next.length < 8 || pwd.next !== pwd.confirm"
        @click="savePwd"
      >
        {{ savingPwd ? '保存中…' : '改密码' }}
      </button>
    </div>
    <p v-if="pwd.next !== '' && pwd.confirm !== '' && pwd.next !== pwd.confirm" class="err">
      两遍新密码不一样
    </p>
    <p class="hint">只能改自己的：管理员之间能互相改密码的话，等于谁都能接管别人的账号。</p>
  </section>

  <p v-if="loading" class="muted">读取中…</p>
  <p v-else-if="error" class="err">{{ error }}</p>

  <!-- 账号表四态；操作列＝改名 + 停用/启用（没有新建，也没有改别人密码） -->
  <div v-else class="wrap">
    <table class="ct">
      <colgroup>
        <col />
        <col style="width: 88px" />
        <col style="width: 84px" />
        <col style="width: 112px" />
        <col style="width: 108px" />
        <col style="width: 176px" />
      </colgroup>
      <thead>
        <tr>
          <th>邮箱 / 名字</th>
          <th>角色</th>
          <th>状态</th>
          <th>改过密码</th>
          <th>写操作</th>
          <th class="op">操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="items.length === 0">
          <td :colspan="8" class="empty-cell">还没有管理员账号（用 CLI 建：node scripts/admin-add.ts）</td>
        </tr>
        <tr v-for="(row, i) in items" :key="row.id" :style="{ '--i': Math.min(i, 8) }">
          <td>
            <div class="t">{{ row.email }}</div>
            <div v-if="editingId !== row.id" class="b">{{ row.display_name }}</div>
            <div v-else class="rename">
              <input v-model="nameDraft" @keyup.enter="saveName(row)" />
              <button class="mini" @click="saveName(row)">存</button>
              <button class="mini" @click="editingId = null">取消</button>
            </div>
          </td>
          <td class="nowrap">{{ row.role }}</td>
          <td>
            <span class="st" :class="row.status">{{ row.status === 'active' ? '启用' : '停用' }}</span>
          </td>
          <td class="nowrap">{{ at(row.password_updated_at) }}</td>
          <td class="num">{{ row.actions }}</td>
          <td class="op">
            <button class="mini" @click="startRename(row)">改名</button>
            <button v-if="row.status === 'active'" class="mini warn" @click="toggleStatus(row)">停用</button>
            <button v-else class="mini ok" @click="toggleStatus(row)">启用</button>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped src="../table.css"></style>

<style scoped>
  .note-card {
    margin: 0 0 14px;
    padding: 12px 14px;
    background: #fdf8ee;
    border-radius: 8px;
    font-size: 13px;
    line-height: 1.7;
    color: var(--attn);
  }
  code {
    padding: 1px 5px;
    background: #fff;
    border-radius: 4px;
    font-size: 12px;
    color: var(--ink);
  }
  .rename {
    display: flex;
    gap: 4px;
    margin-top: 4px;
  }
  .rename input {
    padding: 4px 8px;
    font-size: 12px;
  }
  .st {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 12px;
    background: var(--bg);
    color: var(--ink2);
  }
  .st.active {
    background: var(--primary-soft);
    color: var(--primary-dark);
  }
  .st.disabled {
    background: #fdf2f4;
    color: var(--garnet);
  }
</style>
