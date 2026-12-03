<script setup lang="ts">
/**
 * 改密码 / 设密码。同一个页面两种说法，靠 `hasPassword` 分：
 * 设过密码的（我的 → 修改密码）要填旧密码；验证码注册的老账号（设置密码）不显示旧密码框。
 *
 * ⚠️ 不一律要求旧密码，是因为验证码登录进来的账号**没有旧密码**，
 *    一律要求的话它永远设不了。而"能收到短信"本身就是更强的身份证明。
 * ⚠️ 「忘了旧密码」这条路：退出 → 验证码登录 → 我的 → 设置密码（页面上写出来了）。
 */
import { onShow } from '@dcloudio/uni-app'
import { computed, onMounted, ref } from 'vue'

import Icon from '@/components/Icon.vue'
import V2Nav from '@/components/V2Nav.vue'
import { changePassword, me } from '@/services/backend/entities'
import { HAS_BACKEND } from '@/services/backend/config'

/** 这个账号设过密码没有。**加载完之前是 null** —— 不猜 */
const hasPassword = ref<boolean | null>(null)
const current = ref('')
const next = ref('')
const again = ref('')
const showPwd = ref(false)
const saving = ref(false)
/** 页面在不在加载中（拉 /me） */
const loading = ref(true)

onMounted(async () => {
  if (!HAS_BACKEND) {
    loading.value = false
    return
  }
  // 拉 GET /me，只取 hasPassword：决定要不要显示「现在的密码」那一栏
  // 失败（没网 / 接口报错）时保持 null → 保存按钮一直不可用，不猜一个值糊过去
  const r = await me()
  if (r.ok) hasPassword.value = r.data.hasPassword
  loading.value = false
})

function toast(t: string): void {
  uni.showToast({ title: t, icon: 'none' })
}

/**
 * 新密码的强度提示。**只是前端提醒**，真正的判定在后端。
 * ⚠️ 两边规则要一致（8 位 + 字母数字），不一致会出现"界面说行、提交说不行"。
 */
const pwdIssue = computed<string | null>(() => {
  const p = next.value
  if (p === '') return null
  if (p.length < 8) return '至少 8 位'
  if (p.length > 64) return '最多 64 位'
  if (!/[a-zA-Z]/.test(p) || !/\d/.test(p)) return '字母和数字都要有'
  return null
})

/** 两次输入一致吗 */
const mismatch = computed(() => again.value !== '' && again.value !== next.value)

const canSave = computed(() => {
  if (saving.value) return false
  if (hasPassword.value === null) return false
  // ⚠️ **设过密码就必须填旧密码**（后端也会验，这里只是少一次往返）
  if (hasPassword.value && current.value === '') return false
  if (next.value === '' || pwdIssue.value !== null) return false
  if (again.value === '' || mismatch.value) return false
  return true
})

/**
 * 保存新密码。打 PUT /me/password（changePassword）。
 *
 * 没设过密码时 currentPassword 传 null —— 后端据此跳过「验旧密码」。
 * @sideEffect 成功后后端吊销其他设备会话，弹窗如实说被踢几台，确认后 navigateBack
 * @returns 无返回值。失败（旧密码不对 / 规则不符）只弹 toast，停在原页
 */
async function save(): Promise<void> {
  if (hasPassword.value === null) return
  if (hasPassword.value && current.value === '') return toast('先填现在的密码')
  if (pwdIssue.value !== null) return toast(`新密码${pwdIssue.value}`)
  if (mismatch.value) return toast('两次输入的新密码不一样')

  saving.value = true
  try {
    const r = await changePassword({
      newPassword: next.value,
      // ⚠️ 没设过密码时传 `null` —— 后端据此跳过"验旧密码"
      currentPassword: hasPassword.value ? current.value : null,
    })
    if (!r.ok) {
      toast(r.message)
      return
    }
    // ⚠️ **被踢掉的设备数要如实说**。用户会困惑"我另一台手机怎么退出了"，
    //    提前告诉他，比让他自己发现好。
    const n = r.data.revokedOtherSessions
    uni.showModal({
      title: hasPassword.value ? '密码改好了' : '密码设好了',
      content:
        n > 0
          ? `其他 ${n} 台设备已经退出登录，需要重新登。这台不受影响。`
          : '下次登录请用新密码。',
      showCancel: false,
      confirmText: '知道了',
      success: () => uni.navigateBack(),
    })
  } finally {
    saving.value = false
  }
}

/**
 * ⚠️ 从「我的」滚到底再点进来时，页面会**带着上一页的滚动位置**，
 *    页眉标题因此被裁掉半截（实测）。进来先强制回顶。
 */
onShow(() => {
  uni.pageScrollTo({ scrollTop: 0, duration: 0 })
})
</script>

<template>
  <view class="page">
    <!-- ⚠️ **不要给 `@back`** —— `V2Nav` 没有这个事件，
         它内部的返回键自己处理"有历史就退、没有就回首页"。
         挂一个不存在的监听是空操作，而且会被误读成"返回逻辑写在这里"。 -->
    <V2Nav :title="hasPassword ? '修改密码' : '设置密码'" />

    <view class="body">
      <!-- ⚠️ 还在拉 `/me` 时**不显示任何表单** —— 不知道要不要旧密码框，
           先渲染出来再换掉会让界面跳一下 -->
      <view v-if="loading" class="loading">
        <text class="loading-t">正在读取…</text>
      </view>

      <template v-else-if="!HAS_BACKEND">
        <view class="note">
          <Icon name="info" :size="14" />
          <text class="note-t">这个版本没接后端，改密码用不了。</text>
        </view>
      </template>

      <template v-else>
        <!-- 旧密码。**只有设过密码才显示** -->
        <template v-if="hasPassword">
          <text class="lbl">现在的密码</text>
          <view class="field">
            <Icon name="shield" :size="17" />
            <input v-model="current" class="fin" :password="!showPwd" maxlength="64" placeholder="输入现在的密码" placeholder-class="ph" />
          </view>
        </template>
        <!-- 没设过密码时说明为什么不用填 —— 不然用户会想"怎么不问旧密码" -->
        <view v-else class="note ok">
          <Icon name="info" :size="14" />
          <text class="note-t ok-t">你用手机验证码登录的，本来就没有密码。这里直接设一个新的就行。</text>
        </view>

        <text class="lbl">新密码</text>
        <view class="field">
          <Icon name="shield" :size="17" />
          <input
            v-model="next"
            class="fin"
            :password="!showPwd"
            maxlength="64"
            placeholder="至少 8 位，字母 + 数字"
            placeholder-class="ph"
          />
          <!-- ⚠️ 图标清单里没有 `eye`，用文字切换；放个形状像但语义不对的更糟 -->
          <text class="eye" @click="showPwd = !showPwd">{{ showPwd ? '隐藏' : '显示' }}</text>
        </view>
        <view v-if="pwdIssue !== null" class="warn-inline">
          <Icon name="alert" :size="13" />
          <text class="warn-inline-t">新密码{{ pwdIssue }}</text>
        </view>

        <text class="lbl">再输一次新密码</text>
        <view class="field">
          <Icon name="shield" :size="17" />
          <input v-model="again" class="fin" :password="!showPwd" maxlength="64" placeholder="再输一次" placeholder-class="ph" />
        </view>
        <view v-if="mismatch" class="warn-inline">
          <Icon name="alert" :size="13" />
          <text class="warn-inline-t">两次输入的不一样</text>
        </view>

        <view class="btn" :class="{ dim: !canSave }" @click="save">
          <text>{{ saving ? '保存中…' : hasPassword ? '改密码' : '设密码' }}</text>
        </view>

        <!-- ⚠️ **忘了旧密码的出口要写出来** —— 不写的话用户会在这个页面反复试旧密码，
             而正确的路是"退出去用验证码登录再回来" -->
        <view v-if="hasPassword" class="forgot">
          <text class="forgot-t">忘了现在的密码？</text>
          <text class="forgot-l" @click="toast('退出登录后，在登录页选「验证码登录」，进来再设新密码')">怎么办</text>
        </view>

        <view class="tip">
          <Icon name="info" :size="13" />
          <text class="tip-t">改完密码，其他设备会被退出登录，这台不用重登。</text>
        </view>
      </template>
    </view>
  </view>
</template>

<style scoped>
.page {
  min-height: 100vh;
  background: var(--bg);
}
.body {
  padding: 14px 22px calc(20px + env(safe-area-inset-bottom));
}

.loading {
  padding: 40px 0;
  display: flex;
  justify-content: center;
}
.loading-t {
  font-size: 15px;
  color: var(--muted);
}

.lbl {
  display: block;
  font-size: 16px;
  font-weight: 600;
  color: var(--ink);
  margin: 16px 2px 9px;
}
.field {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 50px;
  padding: 0 15px;
  border-radius: 25px;
  background: var(--card);
  border: 1px solid rgba(52, 61, 45, 0.07);
  color: var(--faint);
}
  /* ⚠️ `.field` 胶囊**里面**那个输入框。
     为什么改名：`App.vue` 里有个**全局 `.input`**（自带背景/边框/圆角），
     是给"裸输入框"那套模式用的。而这里输入框的外观由外层 `.field` 给，
     自己只管 `flex:1 + 字号`。两类同叫 `.input` 时，Vue 的 scoped
     **只覆盖它声明过的属性** —— 背景/边框/圆角照样从全局漏进来，
     实测就是"胶囊里又套一个带边框的框"（用户截图指出）。
     ⚠️ 两个模式两个名字，**不要拿 CSS 去打架**（加 `:not()` 或反向覆盖都更脆）。 */
.fin {
  flex: 1;
  font-size: 16px;
  color: var(--ink);
}
.ph {
  color: var(--faint);
}
.eye {
  flex: none;
  font-size: 13px;
  color: var(--primary);
  padding: 4px 2px;
}

.note {
  display: flex;
  gap: 6px;
  align-items: flex-start;
  margin: 6px 0 4px;
  padding: 10px 12px;
  border-radius: 12px;
  background: rgba(197, 60, 46, 0.07);
  color: var(--garnet);
}
.note.ok {
  background: rgba(69, 107, 67, 0.08);
}
.note-t {
  font-size: 13px;
  line-height: 1.5;
  flex: 1;
}
.ok-t {
  color: var(--primary-dark);
}

.warn-inline {
  display: flex;
  align-items: center;
  gap: 5px;
  margin: 7px 4px 0;
  color: var(--garnet);
}
.warn-inline-t {
  font-size: 13px;
}

/* 结构（高 54 / 圆角 14 / 字号 18 / 字重 700 / 占满宽）由 App.vue 的全局 .btn 提供。
   2026-10-15 统一：本页原来自己写了 width / height / border-radius / font-size / font-weight / display / align-items / justify-content / transition。
   其中 init/login 的按钮高 47 还低于 docs/前端设计.md §5 的 48dp 最小点击区。
   这里只留本页真正专属的：margin-top / background / color */
.btn {
  margin-top: 24px;
}
.btn:active {
  transform: scale(0.98);
}
.btn.dim {
  opacity: 0.45;
}

.forgot {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  margin-top: 16px;
}
.forgot-t {
  font-size: 14px;
  color: var(--muted);
}
.forgot-l {
  font-size: 14px;
  color: var(--primary);
}

.tip {
  display: flex;
  gap: 6px;
  align-items: flex-start;
  margin-top: 22px;
  padding: 10px 12px;
  border-radius: 12px;
  background: rgba(52, 61, 45, 0.04);
  color: var(--muted);
}
.tip-t {
  font-size: 13px;
  line-height: 1.5;
  flex: 1;
}

/* ⚠️ `<text>` **不支持 `hover-class`**（uni-h5 里只有 View/Button/Navigator 有 useHover），
   所以按压反馈写在它自己的类上 —— CSS 的 `:active` 在 H5 和 App 的 webview 里都触发。 */
.eye:active {
  opacity: 0.6;
  transition: opacity var(--dur-tap) var(--ease-tap);
}
/* ⚠️ `<text>` **不支持 `hover-class`**（uni-h5 里只有 View/Button/Navigator 有 useHover），
   所以按压反馈写在它自己的类上 —— CSS 的 `:active` 在 H5 和 App 的 webview 里都触发。 */
.forgot-l:active {
  opacity: 0.6;
  transition: opacity var(--dur-tap) var(--ease-tap);
}
</style>
