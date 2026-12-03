<script setup lang="ts">
/**
 * 登录页。**只有邮箱 + 密码**，没有注册入口 ——
 * 管理员账号只能用 CLI 建（`node scripts/admin-add.ts`），
 * HTTP 能建的话任何拿到管理员 token 的人都能再开一个，权限就没法回收了。
 */
// 由 App.vue 在 admin === null 时渲染；登录成功后往上抛 loggedIn，App.vue 负责切页面。
import { ref } from 'vue'

import { login, setToken, type AdminInfo } from '../api'

/**
 * 往上抛登录结果。
 * loggedIn 的载荷是 login 响应里的 admin（id/email/displayName/role），
 * 由 App.vue 的 onLoggedIn 接收并存进 admin；token 不在这里抛，本页自己 setToken。
 */
const emit = defineEmits<{ loggedIn: [AdminInfo] }>()

const email = ref('')
const password = ref('')
const busy = ref(false)
const error = ref('')

/**
 * 提交登录表单。
 * @sideEffect 打 POST /admin/login；成功时 setToken 写本地凭据并 emit loggedIn
 * 失败时把 message+hint 拼进 error（UNREACHABLE 换一种拼法，提示这是环境问题）
 */
async function submit(): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  const r = await login(email.value.trim(), password.value)
  busy.value = false
  if (!r.ok) {
    // ⚠️ 失败要说清是"邮箱密码不对"还是"连不上后端" —— 后者是环境问题，
    //    让人去改密码是白费功夫
    error.value = r.code === 'UNREACHABLE' ? `${r.message}：${r.hint}` : `${r.message}。${r.hint}`
    return
  }
  setToken(r.data.token)
  emit('loggedIn', r.data.admin)
}
</script>

<template>
  <div class="wrap">
    <!-- 单卡片表单：邮箱 + 密码 + 错误条 + 登录按钮；没有注册入口（账号只能 CLI 建） -->
    <form class="card" @submit.prevent="submit">
      <h1>石榴记账 · 后台</h1>
      <p class="sub">农技建议的录入与审定</p>

      <label>
        <span>邮箱</span>
        <input v-model="email" type="email" autocomplete="username" placeholder="name@example.com" />
      </label>
      <label>
        <span>密码</span>
        <input v-model="password" type="password" autocomplete="current-password" />
      </label>

      <p v-if="error" class="err">{{ error }}</p>

      <button type="submit" :disabled="busy || email === '' || password === ''">
        {{ busy ? '登录中…' : '登录' }}
      </button>

      <p class="tip">没有账号？找运维用命令行开：<code>node scripts/admin-add.ts</code></p>
    </form>
  </div>
</template>

<style scoped>
  .wrap {
    display: grid;
    place-items: center;
    min-height: 100vh;
  }
  .card {
    width: 360px;
    padding: 28px;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: var(--radius);
  }
  h1 {
    margin: 0 0 4px;
    font-size: 19px;
    color: var(--primary);
  }
  .sub {
    margin: 0 0 20px;
    font-size: 13px;
    color: var(--ink2);
  }
  label {
    display: block;
    margin-bottom: 14px;
  }
  label span {
    display: block;
    margin-bottom: 5px;
    font-size: 13px;
    color: var(--ink2);
  }
  input {
    width: 100%;
    padding: 9px 11px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: #fff;
  }
  input:focus {
    outline: 2px solid var(--primary-soft);
    border-color: var(--primary);
  }
  .err {
    margin: 0 0 12px;
    padding: 9px 11px;
    font-size: 13px;
    color: var(--garnet);
    background: #fdf2f4;
    border-radius: 8px;
  }
  button {
    width: 100%;
    padding: 10px;
    border: 0;
    border-radius: 8px;
    background: var(--primary);
    color: #fff;
    font-weight: 600;
  }
  button:disabled {
    background: var(--line);
    color: var(--ink2);
    cursor: not-allowed;
  }
  .tip {
    margin: 14px 0 0;
    font-size: 12px;
    color: var(--ink2);
  }
  code {
    padding: 1px 4px;
    background: var(--bg);
    border-radius: 4px;
  }
</style>
