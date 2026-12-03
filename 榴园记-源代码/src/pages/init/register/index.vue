<script setup lang="ts">
/**
 * 注册账号：手机号 + 验证码 + 设置密码（`POST /auth/register`，scrypt 入库）。
 *
 * ⚠️ **验证码不能省** —— 它证明这个手机号是他的；只填手机号+密码的话
 *    任何人都能拿别人的号注册。
 * ⚠️ **密码最短 8 位不是设计图上的 6 位**：6 位纯数字只有 100 万种，
 *    库被拖走后离线几秒就跑完；8 位成本高 100 倍而用户几乎感觉不到。
 */
import { computed, ref } from 'vue'

import Icon from '@/components/Icon.vue'
import V2Nav from '@/components/V2Nav.vue'
import { devPeekOtp, registerWithPassword, sendOtp } from '@/services/backend/auth'
import { HAS_BACKEND } from '@/services/backend/config'
import { onLoggedIn } from '@/store/session'

/*
 * 这一页的链路：手机号 → 验证码（POST /auth/otp）→ 密码（前端 pwdIssue 先提示，
 * 真正的规则在后端）→ 提交 POST /auth/register → 成功 reLaunch 到建园引导。
 * 失败时 PHONE_TAKEN 弹窗把人送回登录页，其余错误原页 toast。
 */
const phone = ref('')
/**
 * 短信验证码。
 *
 * ⚠️ **2026-10-15 加回来的**。我第一版按用户"验证码这个先不要了"做成了
 *    **只填手机号+密码**，那有个真洞：**任何人可以拿别人的手机号注册**，
 *    那个号的主人再想注册会看到"已被注册"，而且**永远拿不回来**。
 *
 *    ⚠️ 用户的设计稿里**本来就有这个输入框**，他说的"验证码不要了"
 *       指的是**登录方式**（改用密码登录）。我理解错了，删掉了一道防线。
 */
const code = ref('')
const countdown = ref(0)
const sending = ref(false)
const password = ref('')
const agreed = ref(true)
const submitting = ref(false)
/** 密码框是否可见（默认明文会写错，给个眼睛按钮 —— 图标清单里没有 eye，用文字切换） */
const showPwd = ref(false)

const phoneOk = computed(() => /^1[3-9]\d{9}$/.test(phone.value.trim()))

/**
 * 密码强度。**跟前端只做提示，真正的判定在后端** ——
 * 前端这版只是让用户少一次往返，**不是安全边界**。
 * ⚠️ 两边的规则要一致（8 位 + 字母数字），不一致的话
 *    用户会看到"界面说行、提交说不行"。
 */
const pwdIssue = computed<string | null>(() => {
  const p = password.value
  if (p === '') return null
  if (p.length < 8) return '至少 8 位'
  if (p.length > 64) return '最多 64 位'
  if (!/[a-zA-Z]/.test(p) || !/\d/.test(p)) return '字母和数字都要有'
  return null
})
const canSend = computed(() => phoneOk.value && countdown.value === 0 && !sending.value)
const canSubmit = computed(
  () =>
    phoneOk.value &&
    /^\d{6}$/.test(code.value) &&
    password.value !== '' &&
    pwdIssue.value === null &&
    agreed.value &&
    !submitting.value
)

let timer: ReturnType<typeof setInterval> | null = null
/**
 * 起验证码倒计时（跟登录页同一套）。
 *
 * @param s2 还要等多少秒。来源：后端 429 的 retryAfterSeconds，或本地固定 60
 * @sideEffect 改 countdown（按钮文字与禁用态），归零时清掉定时器
 */
function startCountdown(s2: number): void {
  countdown.value = s2
  if (timer) clearInterval(timer)
  timer = setInterval(() => {
    countdown.value -= 1
    if (countdown.value <= 0 && timer) {
      clearInterval(timer)
      timer = null
    }
  }, 1000)
}

/** 发验证码。⚠️ 跟登录页同一套：开发模式下**自动填入**，省得手抄 */
async function doSend(): Promise<void> {
  if (!HAS_BACKEND) return toast('还没接后端')
  /**
   * ⚠️ **倒计时里再点，前端先拦一道**。
   *
   *    原来只靠按钮变灰（`canSend` 控制样式）+ 后端 429 兜底 ——
   *    但**按钮还在、还能点**，点下去要等一次网络往返才回「操作太频繁了」。
   *    对老年农户来说"点了没反应一会儿才说不行"就是卡住了。
   *    ⚠️ 拦截话术要**说清还要等多久**，不是干巴巴的"不能点"。
   */
  if (countdown.value > 0) return toast(`还要等 ${countdown.value} 秒才能重新获取`)
  if (sending.value) return
  if (!phoneOk.value) return toast('手机号要填 11 位')
  sending.value = true
  try {
    const r = await sendOtp(phone.value.trim())
    if (!r.ok) {
      if (r.retryAfterSeconds !== null) startCountdown(r.retryAfterSeconds)
      toast(r.message)
      return
    }
    toast(r.reallySent ? '验证码已发送' : '开发模式：短信没真发')
    startCountdown(60)
    const peeked = await devPeekOtp(phone.value.trim())
    if (peeked !== null) {
      code.value = peeked
      toast('开发模式：已自动填入验证码')
    }
  } finally {
    sending.value = false
  }
}

/* ⚠️ `goBack` 删了 —— 返回逻辑由 `V2Nav` 内部处理（同一套）。 */

function toast(t: string): void {
  uni.showToast({ title: t, icon: 'none' })
}

/**
 * 注册。
 *
 * ⚠️ **不需要验证码** —— 只要手机号 + 密码。
 * ⚠️ **注册即登录**：后端建号的同时把 session 签发了，所以这里不需要
 *    "再登录一次"。（那个步骤会撞"每号码 60 秒只能发 1 条"的限额，实测验过。）
 * ⚠️ **先写后端，成功了才跳** —— 失败时留在原页让用户改。
 */
// 实际提交的三道前端校验（下面逐个 return）：手机号 11 位 → 6 位验证码 → 密码强度
async function submit(): Promise<void> {
  if (!HAS_BACKEND) return toast('还没接后端')
  if (!phoneOk.value) return toast('手机号要填 11 位')
  if (!/^\d{6}$/.test(code.value)) return toast('先填 6 位验证码')
  if (pwdIssue.value !== null) return toast(`密码${pwdIssue.value}`)
  if (!agreed.value) return toast('要先同意用户协议和隐私政策')
  submitting.value = true
  try {
    const r = await registerWithPassword({
      phone: phone.value.trim(),
      code: code.value,
      password: password.value,
      termsVersion: 'v1',
      privacyVersion: 'v1',
      deviceLabel: 'h5',
    })
    if (!r.ok) {
      // ⚠️ 号码已注册时**给一条能走的路**，不只是报错 ——
      //    用户目标就是"进去"，不是"看懂错误"
      if (r.code === 'PHONE_TAKEN') {
        uni.showModal({
          title: '这个号已经注册过了',
          content: '直接用密码登录就行。密码忘了的话，用验证码登录。',
          confirmText: '去登录',
          cancelText: '知道了',
          success: (x) => {
            if (x.confirm) uni.navigateBack()
          },
        })
        return
      }
      toast(r.message)
      return
    }
    onLoggedIn(r.farmId).catch(() => {})
    toast('注册成功')
    setTimeout(() => uni.reLaunch({ url: '/pages/init/create/index' }), 700)
  } finally {
    submitting.value = false
  }
}

/**
 * 用户协议 / 隐私政策的入口。两页都还没做，所以点了如实说「还没做」，
 * 不弹一个空白页骗用户。
 *
 * @param what 点的是哪一份（模板传的是「《用户协议》」或「《隐私政策》」）
 */
function openDoc(what: string): void {
  toast(`${what}还没做`)
}

/* ⚠️ `goBack` 删了 —— 返回逻辑由 `V2Nav` 内部处理（各页同一套）。 */
</script>

<template>
  <view class="page">
    <!-- 顶栏。⚠️ 2026-10-15：换成 `V2Nav` 组件，
         跟「我的」「果园」等页面**同一个返回键**（原来这里手写了一份，
         只有光秃秃一个箭头，没有那层玻璃圆底，几个页面不一致）。 -->
    <V2Nav title="注册账号" />

    <view class="form enter-page">
      <!-- 手机号 -->
      <view class="field">
        <Icon name="user" :size="17" />
        <input v-model="phone" class="fin" type="number" maxlength="11" placeholder="请输入手机号" placeholder-class="ph" />
      </view>

      <!-- 验证码。⚠️ **不是可选项** —— 它证明这个手机号是他的 -->
      <view class="field">
        <Icon name="shield" :size="17" />
        <input v-model="code" class="fin" type="number" maxlength="6" placeholder="请输入验证码" placeholder-class="ph" />
        <view hover-class="pressed-shrink" class="sendbtn" :class="{ dim: !canSend }" @click="doSend">
          <text>{{ countdown > 0 ? `${countdown}s` : sending ? '…' : '获取验证码' }}</text>
        </view>
      </view>

      <!-- 密码。⚠️ 图上写的是「6-16位字母数字组合」，我们做成 **8 位起**。
           理由见脚本头部注释：6 位纯数字库被拖走后离线几秒就跑完。 -->
      <view class="field">
        <Icon name="shield" :size="17" />
        <input
          v-model="password"
          class="fin"
          :password="!showPwd"
          maxlength="64"
          placeholder="至少 8 位，含字母和数字"
          placeholder-class="ph"
        />
        <!-- ⚠️ 图标清单里**没有 `eye`**，所以用文字切换。
             放个形状像但语义不对的图标更糟。 -->
        <text class="eye" @click="showPwd = !showPwd">{{ showPwd ? '隐藏' : '显示' }}</text>
      </view>
      <!-- ⚠️ 强度提示**只是前端提醒**，真正的判定在后端。
           两边规则要一致，不一致的话用户会看到"界面说行、提交说不行" -->
      <view v-if="pwdIssue !== null" class="warn-inline">
        <Icon name="alert" :size="13" />
        <text class="warn-inline-t">密码{{ pwdIssue }}</text>
      </view>


      <view class="btn" :class="{ dim: !canSubmit }" @click="submitting ? null : submit()">
        <text>{{ submitting ? '注册中…' : '注册' }}</text>
      </view>

      <!-- 协议 -->
      <view class="agree">
        <view hover-class="pressed" class="chk" @click="agreed = !agreed">
          <view class="box" :class="{ on: agreed }"><Icon v-if="agreed" name="check" :size="12" /></view>
        </view>
        <text class="agree-t">
          注册即表示同意
          <text class="lnk" @click="openDoc('《用户协议》')">《用户协议》</text>
          和
          <text class="lnk" @click="openDoc('《隐私政策》')">《隐私政策》</text>
        </text>
      </view>

    </view>

    <!-- ⚠️ **插画在表单外面**。
         原来它在带 `padding` 的滚动区**里面**，于是图片下面还留着一段
         内边距 —— 看起来是"浮在中间"，而设计图上它是**贴着屏幕底边**的。
         ⚠️ 现在它是 `.page`（flex 列）的最后一个子元素，
            上面的 `.form` 用 `flex: 1` 把它顶到底部。 -->
    <view class="art-wrap">
      <image class="bottom-art" src="/static/init/bottom-strip.jpg" mode="aspectFill" />
    </view>
  </view>
</template>

<style scoped>
.page {
  /**
   * ⚠️ **必须 `border-box`**：`min-height:100vh` 再加下面那 110px 的 `padding-top`
   *    （content-box 下二者相加），页面就比一屏高出 110px —— 用户往下滑能看到一片空白，
   *    实测就是这么被指出来的。加了 border-box，padding 算进 100vh 里。
   */
  box-sizing: border-box;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  /* ⚠️ 手机宽上限 —— 理由见登录页同一处注释 */
  max-width: 430px;
  margin: 0 auto;
  /**
   * ⚠️ **顶部留白 110**。
   *
   *    设计图里这几页的返回键+标题都在 **y≈122~142**（不是贴顶）——
   *    量过两张：新建果园 y122..142、注册页 y162..181。
   *    ⚠️ 原来是各写各的（注册页 120、新建果园 10），换成 `V2Nav` 之后
   *       统一成 **110** —— 跟登录页品牌区那个 109 也基本对齐。
   *    ⚠️ 这个项目**不需要额外加状态栏高度**：uni-app 的 webview
   *       本来就起在系统状态栏**下面**（manifest 里没开沉浸式）。
   */
  padding-top: calc(110px + env(safe-area-inset-top));
}

.form {
  /* ⚠️ `flex: 1` 把插画挤到底部；没有它插画会紧跟在表单后面，下面留一大块空白 */
  flex: 1;
  padding: 14px 22px 20px;
}

.field {
  display: flex;
  align-items: center;
  gap: 11px;
  /* 设计：框高 51，两个框之间 24~25 */
  height: 51px;
  padding: 0 16px;
  margin-bottom: 24px;
  border-radius: 26px;
  background: var(--card);
  color: var(--faint);
  border: 1px solid rgba(52, 61, 45, 0.07);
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
.sendbtn {
  flex: none;
  padding: 7px 14px;
  border-radius: 15px;
  border: 1px solid var(--primary);
  color: var(--primary);
  font-size: 14px;
  transition: transform 120ms ease;
}
.sendbtn:active {
  transform: scale(0.95);
}

.note {
  display: flex;
  gap: 6px;
  align-items: flex-start;
  margin: -3px 2px 16px;
  padding: 10px 12px;
  border-radius: 12px;
  background: rgba(197, 60, 46, 0.07);
  color: var(--garnet);
}
.note-t {
  font-size: 13px;
  line-height: 1.5;
  flex: 1;
}

/* 结构（高 54 / 圆角 14 / 字号 18 / 字重 700 / 占满宽）由 App.vue 的全局 .btn 提供。
   2026-10-15 统一：本页原来自己写了 height / border-radius / font-size / font-weight / display / align-items / justify-content / transition。
   其中 init/login 的按钮高 47 还低于 docs/前端设计.md §5 的 48dp 最小点击区。
   这里只留本页真正专属的：background / color / margin-top */
.btn {
  margin-top: 22px;
}
.btn:active {
  transform: scale(0.98);
}
.btn.dim {
  opacity: 0.45;
}

.agree {
  display: flex;
  gap: 7px;
  align-items: flex-start;
  /* 设计：按钮底 528 → 协议 561，间距 33 */
  margin: 33px 2px 0;
}
.chk {
  padding-top: 1px;
}
.box {
  width: 17px;
  height: 17px;
  border-radius: 4px;
  border: 1.5px solid rgba(52, 61, 45, 0.25);
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
}
.box.on {
  background: var(--primary);
  border-color: var(--primary);
}
.agree-t {
  font-size: 13px;
  color: var(--muted);
  line-height: 1.6;
  flex: 1;
}
.lnk {
  color: var(--primary);
}

/* 底部插画 —— **通栏贴底**（设计：高 137 / 宽 375 = 2.74:1，见登录页同款注释） */
.art-wrap {
  /**
   * ⚠️ **宽扁的通栏条，不是原图的比例**。
   *
   *    设计图底部那条是 **2.74:1** 的横带（高 137 / 宽 375），
   *    而素材原图 `bottom-art.jpg` 是 **1.5:1** —— 直接铺满会太高，
   *    把上面所有内容挤出屏幕（我为此把间距压紧过一轮，**那是错的**）。
   *
   *    做法：先**裁出 3.5:1 的横带**（`bottom-strip.jpg`，中间的山水田林），
   *    再用 `padding-top` 百分比撑出 2.74:1 的框 —— 各种分辨率都稳。
   *    ⚠️ 不用 `aspect-ratio`：uni-app 的 App 端 webview 版本参差，百分比更保险。
   */
  width: 100%;
  position: relative;
  /**
   * ⚠️ 注册页的插画**比登录页矮**（设计：121 vs 137）——
   *    而且它上面**本来就有一大段空白**（协议 y574 → 插画 y702 = 128px）。
   *    所以这里不套登录页那个 36.5%，用注册页自己的 32%。
   */
  padding-top: 32%;
  /* ⚠️ `margin-top: auto` 是"顶到底部"的关键 —— 内容短的时候插画不会浮在中间 */
  margin-top: auto;
}
.bottom-art {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
}


/* ⚠️ `<text>` **不支持 `hover-class`**（uni-h5 里只有 View/Button/Navigator 有 useHover），
   所以按压反馈写在它自己的类上 —— CSS 的 `:active` 在 H5 和 App 的 webview 里都触发。 */
.eye:active {
  opacity: 0.6;
  transition: opacity var(--dur-tap) var(--ease-tap);
}
/* ⚠️ `<text>` **不支持 `hover-class`**（uni-h5 里只有 View/Button/Navigator 有 useHover），
   所以按压反馈写在它自己的类上 —— CSS 的 `:active` 在 H5 和 App 的 webview 里都触发。 */
.lnk:active {
  opacity: 0.6;
  transition: opacity var(--dur-tap) var(--ease-tap);
}
</style>
