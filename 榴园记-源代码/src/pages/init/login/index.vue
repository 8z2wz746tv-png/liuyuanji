<script setup lang="ts">
/**
 * 登录页。密码登录和验证码登录都是真的
 * （`POST /auth/login` / `POST /auth/verify`，后者首次使用会自动注册）。
 *
 * ⚠️ 只有一个切换入口，所以它必须**双向**（密码 ↔ 验证码），单向的话切过去回不来。
 * ⚠️ 图上的「微信登录」换成了验证码登录 —— 微信通道不做。
 *    「忘记密码」指向验证码登录（没有找回流程，验证码登进去就是本人）。
 */
import { computed, ref } from 'vue'

import { APP_NAME, APP_SLOGAN } from '@/domain/brand'
import Icon from '@/components/Icon.vue'
import { devPeekOtp, loginWithPassword, sendOtp, verifyOtp } from '@/services/backend/auth'
import { HAS_BACKEND } from '@/services/backend/config'
import { lastFailure, lastRawFailure } from '@/services/backend/client'
import { diagnose } from '@/services/backend/endpoint'
import { onLoggedIn } from '@/store/session'

/*
 * 这一页的链路：输入 v-model 进 ref → 四个 computed 只决定按钮灰不灰 →
 * 点了才打接口（密码走 POST /auth/login，验证码走 POST /auth/verify）→
 * 失败弹 toast 或弹窗说明，成功后按 farmCreated 去新建果园或首页。
 * ⚠️ 灰按钮**仍然可点**：点击处理里自己再校验一次并给提示，
 *    不然「按了没反应」会被当成卡死。
 */
const tab = ref<'pwd' | 'otp'>('pwd') // ⚠️ 默认按图上的第一个 tab（账号登录）
const phone = ref('')
const password = ref('')
const code = ref('')
const remember = ref(false)
/**
 * 密码明/暗。
 *
 * ⚠️ **设计图上这里是个眼睛图标，但图标清单里没有 `eye`**
 *    （`src/static/icons/` 61 个里没有，设计给的源里也没有）。
 *    ⚠️ 拿形状接近的 `search` 顶上更糟 —— 语义不对，用户看不懂。
 *    所以用**文字**「显示/隐藏」：对老年农户来说，文字其实比图标更直白。
 *    ⚠️ 跟注册页同一套写法，两页别各写各的。
 */
const showPwd = ref(false)
const agreed = ref(true)
const countdown = ref(0)
const sending = ref(false)
const submitting = ref(false)

const phoneOk = computed(() => /^1[3-9]\d{9}$/.test(phone.value.trim()))
const canSend = computed(() => phoneOk.value && countdown.value === 0 && !sending.value)
const canSubmitPwd = computed(() => phoneOk.value && password.value.length >= 6 && agreed.value && !submitting.value)
const canSubmitOtp = computed(() => phoneOk.value && /^\d{6}$/.test(code.value) && agreed.value && !submitting.value)

function toast(t: string): void {
  uni.showToast({ title: t, icon: 'none' })
}

/**
 * ⚠️「登录成功但园子没开好」必须说出来，不说的话用户进去每页都报
 *    「还没有果园」，会以为登录没用。
 *    这个处理原来在已删的旧页里，重写时漏带了 —— **删旧页前要把功能逐条比一遍**。
 */
/**
 * @param created 接口返回的 farmCreated：这次登录顺带把果园建了没有
 * @param farmError 接口返回的 farmError：建园那步失败的原因，null 表示没出错
 * @returns 一句 toast 文案，调用方直接 toast 出去
 */
function loginToast(created: boolean, farmError: string | null): string {
  if (farmError !== null) return '登录成功，但果园没开好，请联系我们'
  return created ? '已为你创建果园' : '登录成功'
}

let timer: ReturnType<typeof setInterval> | null = null
/**
 * 起验证码倒计时。
 *
 * @param s 还要等多少秒。只有两个来源：后端 429 的 retryAfterSeconds，或本地固定 60
 * @sideEffect 改 countdown（按钮文字与禁用态），归零时清掉定时器
 */
function startCountdown(s: number): void {
  countdown.value = s
  if (timer) clearInterval(timer)
  timer = setInterval(() => {
    countdown.value -= 1
    if (countdown.value <= 0 && timer) {
      clearInterval(timer)
      timer = null
    }
  }, 1000)
}

/** 切 tab。⚠️ 密码那条后端没有，切过去时**明确提示** */
function switchTab(t: 'pwd' | 'otp'): void {
  tab.value = t
}

/**
 * 在两种登录方式之间来回切。
 *
 * ⚠️ **必须双向** —— 去掉 tab 之后这是**唯一**的切换入口，
 *    只能单向的话切到验证码就回不去密码了。
 */
function toggleTab(): void {
  tab.value = tab.value === 'pwd' ? 'otp' : 'pwd'
}

/**
 * 账号密码登录。
 *
 * ⚠️ **`ACCOUNT_LOCKED` 要单独说** —— 它不是"密码错"，是"现在不许试"。
 *    混在一起说"密码不对"的话，用户会以为记错了密码，继续试 ——
 *    而每试一次锁得更久。
 */
async function submitPasswordLogin(): Promise<void> {
  if (!HAS_BACKEND) return toast('还没接后端')
  if (!canSubmitPwd.value) return toast('请填完手机号和密码')
  submitting.value = true
  try {
    const r = await loginWithPassword({
      phone: phone.value.trim(),
      password: password.value,
      deviceLabel: 'h5',
    })
    if (!r.ok) {
      if (r.code === 'ACCOUNT_LOCKED') {
        const min = r.retryAfterSeconds === null ? null : Math.ceil(r.retryAfterSeconds / 60)
        uni.showModal({
          title: '密码错误次数太多了',
          content:
            min === null
              ? '这个账号暂时被锁了，等一会儿再试，或者用验证码登录。'
              : `为了安全，这个账号锁了。等 ${min} 分钟再试，或者现在就用验证码登录。`,
          confirmText: '用验证码登录',
          cancelText: '知道了',
          success: (x) => {
            if (x.confirm) switchTab('otp')
          },
        })
        return
      }
      // ⚠️ 话术兜底：`r.message` 空了也要说人话，不能弹一个空白 toast（等于没提示）
      toast(r.message !== undefined && r.message !== '' ? r.message : '登录没成功，检查一下手机号和密码')
      return
    }
    /**
     * ⚠️ 这一段**必须兜错**：`onLoggedIn` 里要做本地落库/拉数据，
     *    万一它同步抛错，原来会连带把下面的跳转也跳过 ——
     *    表现是"登录按钮点了、后端也 200、界面就是不动"，且没有任何提示。
     */
    try {
      onLoggedIn(r.farmId).catch(() => {})
      toast(loginToast(r.farmCreated, r.farmError))
      const to = r.farmCreated ? '/pages/init/create/index' : '/pages/v2-home/index'
      setTimeout(() => uni.reLaunch({ url: to }), 400)
    } catch (e) {
      console.warn('[login] 登录后收尾失败：', e)
      uni.showModal({
        title: '登录成功了，但进不去',
        content: '这是程序问题，已经把入口记下来了。可以点「重试」再登一次。',
        confirmText: '重试',
        cancelText: '知道了',
        success: (x) => {
          if (x.confirm) void submitPasswordLogin()
        },
      })
    }
  } finally {
    submitting.value = false
  }
}

/**
 * 获取验证码。打 POST /auth/otp（sendOtp，匿名），只带手机号。
 *
 * 前端先拦两道：倒计时没走完、手机号不是 11 位 —— 省一次往返就给话。
 * @sideEffect 真发短信（开发模式不真发，后端如实返回 reallySent）；成功后起 60 秒倒计时；
 *             开发模式下读 /dev/otp-inbox 把验证码自动填进输入框
 * @returns 无返回值。失败只弹 toast，不抛错（调用方是模板点击）
 */
async function doSend(): Promise<void> {
  if (!HAS_BACKEND) {
    toast('还没接后端：请在 .env 里配 VITE_API_BASE')
    return
  }
  /**
   * ⚠️ **倒计时里再点，前端先拦一道**。
   *    原来只靠按钮变灰 + 后端 429 兜底，点下去要等一次往返才说
   *    「操作太频繁了」—— 对老年农户来说"点了没反应"就是卡住了。
   *    ⚠️ 话术要**说清还要等多久**。
   */
  if (countdown.value > 0) {
    toast(`还要等 ${countdown.value} 秒才能重新获取`)
    return
  }
  if (sending.value) return
  if (!phoneOk.value) {
    toast('手机号要填 11 位')
    return
  }
  sending.value = true
  try {
    const r = await sendOtp(phone.value.trim())
    if (!r.ok) {
      if (r.retryAfterSeconds !== null) startCountdown(r.retryAfterSeconds)
      // ⚠️ 话术兜底：`r.message` 空了也要说人话，不能弹一个空白 toast（等于没提示）
      toast(r.message !== undefined && r.message !== '' ? r.message : '登录没成功，检查一下手机号和密码')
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

/**
 * 验证码登录。打 POST /auth/verify（verifyOtp），首次使用的号会被自动注册。
 *
 * 入参：手机号、6 位验证码、协议版本（termsVersion / privacyVersion 固定 v1，
 * 协议页还没做，所以只由后端记下版本号）、设备标签固定 h5。
 * @sideEffect 写会话（onLoggedIn）→ 新账号 reLaunch 到建园引导，老账号到首页
 * @returns 无返回值。失败保留在原页并弹 toast
 */
async function submitOtp(): Promise<void> {
  if (!HAS_BACKEND) {
    toast('还没接后端')
    return
  }
  if (!canSubmitOtp.value) {
    toast('请填完手机号和 6 位验证码')
    return
  }
  submitting.value = true
  try {
    const r = await verifyOtp({
      phone: phone.value.trim(),
      code: code.value,
      termsVersion: 'v1',
      privacyVersion: 'v1',
      deviceLabel: 'h5',
    })
    if (!r.ok) {
      // ⚠️ 话术兜底：`r.message` 空了也要说人话，不能弹一个空白 toast（等于没提示）
      toast(r.message !== undefined && r.message !== '' ? r.message : '登录没成功，检查一下手机号和密码')
      return
    }
    onLoggedIn(r.farmId).catch(() => { /* 首页会显示错误态和重试 */ })
    toast(loginToast(r.farmCreated, r.farmError))
    // ⚠️ 新账号 → 进新建果园引导；老账号 → 直接进首页
    const to = r.farmCreated ? '/pages/init/create/index' : '/pages/v2-home/index'
    setTimeout(() => uni.reLaunch({ url: to }), 400)
  } finally {
    submitting.value = false
  }
}

/**
 * 忘记密码 → 走验证码登录。
 *
 * ⚠️ **没有"找回密码"流程** —— 验证码登进去就是本人，
 *    所以不需要再设计一套"重置密码"。这是**有意的简化**，不是没做。
 */
function forgotPassword(): void {
  uni.showModal({
    title: '忘记密码？',
    content: '用手机号验证码登录就行 —— 收到的验证码能证明这个号是你的。',
    confirmText: '用验证码登录',
    cancelText: '取消',
    success: (r) => {
      if (r.confirm) switchTab('otp')
    },
  })
}

/** 连接诊断：把"打哪个地址、哪些候选能通、最后一次报错"摊开给用户看 */
async function showDiagnosis(): Promise<void> {
  uni.showLoading({ title: '正在测连接…', mask: true })
  const d = await diagnose()
  uni.hideLoading()
  const lines = d.items.map((x) => `${x.ok ? '✓' : '✗'} ${x.base}  ${x.ms}ms`)
  const f = lastFailure()
  const raw = lastRawFailure()
  const tail =
    f === null
      ? '还没有失败记录'
      : `最后一次失败：${f.code}\n${f.url}\n${f.message}${raw === null ? '' : `\n原始错误：${raw}`}`
  uni.showModal({
    title: '连接诊断',
    content: `当前使用：${d.base === '' ? '同源部署' : d.base}\n\n${lines.join('\n')}\n\n${tail}`,
    showCancel: false,
    confirmText: '知道了',
  })
}

/** 去注册页。注册成功后会 reLaunch 到建园引导，不会再回到这一页 */
function goRegister(): void {
  uni.navigateTo({ url: '/pages/init/register/index' })
}

/**
 * 纯演示版专用：没有后端时直接进首页。
 *
 * ⚠️ 用 `reLaunch` 不是 `navigateTo`：首页是主页面，用 navigateTo 会把它堆在
 *    登录页上面，用户按返回就又回到这个进不去的登录页。
 *
 * @sideEffect 重定向到首页；首页数据来自包内演示种子（`restoreDemoData`）
 */
function enterDemo(): void {
  uni.reLaunch({ url: '/pages/v2-home/index' })
}
</script>

<template>
  <view class="page">
    <view class="form enter-page">
      <!-- ① Logo + 名字（跟欢迎页同一套） -->
      <view class="brand">
        <image class="brand-logo" src="/static/init/logo-tight.png" mode="aspectFit" />
        <view class="brand-txt">
          <text class="brand-name">{{ APP_NAME }}</text>
          <text class="brand-slogan">{{ APP_SLOGAN }}</text>
        </view>
      </view>

      <!-- ③ 手机号 -->
      <view class="field">
        <Icon name="user" :size="17" />
        <input v-model="phone" class="fin" type="number" maxlength="11" placeholder="请输入手机号" placeholder-class="ph" />
      </view>

      <!-- ④ 密码 / 验证码（按 tab 切） -->
      <view v-if="tab === 'pwd'" class="field">
        <Icon name="shield" :size="17" />
        <input v-model="password" class="fin" :password="!showPwd" maxlength="64" placeholder="请输入密码" placeholder-class="ph" />
        <!-- ⚠️ 设计图上这里是眼睛图标，但图标清单里**没有 `eye`** ——
             用文字代替（对老年农户更直白）。跟注册页同一套。 -->
        <text class="eye" @click="showPwd = !showPwd">{{ showPwd ? '隐藏' : '显示' }}</text>
      </view>
      <view v-else class="field">
        <Icon name="shield" :size="17" />
        <input v-model="code" class="fin" type="number" maxlength="6" placeholder="请输入验证码" placeholder-class="ph" />
        <view hover-class="pressed-shrink" class="sendbtn" :class="{ dim: !canSend }" @click="doSend">
          <text>{{ countdown > 0 ? `${countdown}s` : sending ? '…' : '获取验证码' }}</text>
        </view>
      </view>

      <!-- ⑤ 记住账号 / 忘记密码 -->
      <view class="row">
        <view hover-class="pressed" class="chk" @click="remember = !remember">
          <view class="box" :class="{ on: remember }"><Icon v-if="remember" name="check" :size="12" /></view>
          <text class="chk-t">记住账号</text>
        </view>
        <!-- ⚠️ **只在密码模式显示** —— 验证码模式本来就是"忘了密码"的走法，
             在那个模式里再给一个「忘记密码？」是自相矛盾的
             （点了它切到的正是你当前这个模式）。 -->
        <text v-if="tab === 'pwd'" class="link" @click="forgotPassword">忘记密码？</text>
      </view>

      <!-- ⑥ 主按钮 -->
      <view
        v-if="tab === 'pwd'"
        class="btn"
        :class="{ dim: !canSubmitPwd }"
        @click="submitting ? null : submitPasswordLogin()"
      >
        <text>{{ submitting ? '登录中…' : '登录' }}</text>
      </view>
      <view
        v-else
        class="btn"
        :class="{ dim: !canSubmitOtp }"
        @click="submitting ? null : submitOtp()"
      >
        <text>{{ submitting ? '登录中…' : '登录 / 注册' }}</text>
      </view>

      <!-- ⑦ 或 -->
      <view class="or">
        <view class="or-line" />
        <text class="or-t">或</text>
        <view class="or-line" />
      </view>

      <!-- ⑧ **另一种登录方式**（原来这里是"微信登录"）。
           ⚠️ 用户定的方案：**去掉上面那两个 tab，只留这一个入口** ——
              「只保留一个，保留或下面的那个」。
           ⚠️ 所以它必须**双向**：现在是密码就切验证码，是验证码就切回密码。
              单向的话切过去就回不来了。 -->
      <view hover-class="pressed-shrink" class="alt" @click="toggleTab">
        <Icon name="shield" :size="18" />
        <text>{{ tab === 'pwd' ? '用验证码登录' : '用账号密码登录' }}</text>
      </view>

      <!-- ⑨ 立即注册 -->
      <view class="reg">
        <text class="reg-t">还没有账号？</text>
        <text class="reg-l" @click="goRegister">立即注册</text>
      </view>

      <!-- ⑨-b **纯演示版专用**：没有后端时的唯一出口。
           ⚠️ 2026-10-25 补：`!HAS_BACKEND` 时上面那些按钮点下去只会 toast
              「还没接后端」然后原地不动 —— 从「我的 → 退出登录」回来就再也进不去了。
              这里给一条明确的、能走的路：直接进首页（数据是包内演示数据）。 -->
      <view v-if="!HAS_BACKEND" hover-class="pressed-shrink" class="demo-enter" @click="enterDemo">
        <Icon name="camera" :size="20" />
        <text>进入演示模式（不连服务器）</text>
      </view>

      <!-- ⑩ 连不上时能自己看明白：打哪个地址、哪个候选通、最后一次报错什么 -->
      <view class="diag" @click="showDiagnosis">
        <text class="diag-t">连不上服务器？点这里看诊断</text>
      </view>

    </view>

    <!-- ⚠️ **插画在表单外面**。
         原来它在带 `padding` 的 `.scroll` **里面**，于是图片下面还留着内边距 ——
         看起来"浮在中间"，而设计图上它是**贴着屏幕底边、边到边**的。 -->
    <view class="art-wrap">
      <image class="bottom-art" src="/static/init/bottom-strip.jpg" mode="aspectFill" />
    </view>
  </view>
</template>

<style scoped>
/**
 * ⚠️ 间距是按设计图量的（CSS px，375 宽为基准），不是"塞进视口就算"。
 *    曾经在比例不对的视口里调布局（headless 最小宽 500，设计图 375×812），
 *    越调越偏、呼吸感全没了 —— **按错的尺子量**。
 * ⚠️ 页面比视口高时会滚动，这是对的：短屏滚一下，长屏正好贴底，
 *    不用为了短屏砍间距。
 */
.page {
  /* ⚠️ 同注册页：`min-height:100vh` 与 `padding-top` 相加会多出一截可滚空白，必须 border-box */
  box-sizing: border-box;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  /**
   * ⚠️ **手机宽上限**。
   *    这套间距是按**设计图的 375 宽**量的（绝对值 px）。
   *    在桌面浏览器里窗口可能 1400 宽 —— 不给上限的话输入框会拉成一根长条，
   *    而设计图是竖屏手机的排版。
   *    ⚠️ 手机上（≤430）这条不生效，就是全宽。
   */
  max-width: 430px;
  margin: 0 auto;
}
.form {
  /* ⚠️ `flex: 1` 把插画挤到底部；没有它插画紧跟在表单后面，下面留一大块空白 */
  flex: 1;
  /* 左右 28（设计：按钮左 28.3、宽 320） */
  padding: 0 28px 24px;
}

/* ① 品牌区 —— **居中**（设计：logo 块左 81、宽 232，即水平居中） */
.brand {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 14px;
  /* 设计：logo 顶 y=109 */
  padding-top: calc(109px + env(safe-area-inset-top));
  /**
   * ⚠️ 这里的值跟**有没有 tab** 直接相关：
   *    设计图是 `logo 底 179 →(56)→ tab 235..267 →(31)→ 输入框 298`，一共 119。
   *    tab 去掉之后照搬 119 就成了**一块真空**（截图里很明显）。
   *    所以减掉 tab 文字那截（32），留 **87** —— 节奏跟设计图一致，只是少了一样东西。
   */
  padding-bottom: 87px;
}
.brand-logo {
  /**
   * 设计图里 logo 是 **68 宽 × 64 高**（1.06:1）。
   * ⚠️ 用 `logo.png` 会**压扁** —— 它的画布是 256×256 正方形，
   *    内容只占 180×168（70%），按 68×64 显示时内容会被缩到 ~45×42。
   *    所以这里用裁掉画布留白的 `logo-tight.png`。
   */
  width: 68px;
  height: 64px;
  flex: none;
}
.brand-txt {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.brand-name {
  /* 设计：字高约 30 */
  font-size: 30px;
  font-weight: 700;
  color: var(--ink);
  letter-spacing: 1px;
}
.brand-slogan {
  font-size: 14px;
  color: var(--muted);
}

/* ③ 输入行（设计：框高约 50，两个框间距 13） */
.field {
  display: flex;
  align-items: center;
  gap: 11px;
  /* 设计：框高 51，两个框之间 17 */
  height: 51px;
  padding: 0 16px;
  margin-bottom: 17px;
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
.sendbtn.dim {
  opacity: 0.45;
}
/* 显示/隐藏密码。⚠️ 图标库里没有 `eye`，用文字（对老年农户更直白） */
.eye {
  flex: none;
  font-size: 13px;
  color: var(--primary);
  padding: 4px 2px;
}

/* ④ 记住 / 忘记（设计：y 464..481） */
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  /* 设计：密码框底 417 → 这一行顶 434，间距 17（框自带的 margin-bottom 正好 17） */
  margin: 0 2px;
}

/* ⑤ 主按钮（设计：y 513..566，**高 53**） */
/* 结构（高 54 / 圆角 14 / 字号 18 / 字重 700 / 占满宽）由 App.vue 的全局 .btn 提供。
   2026-10-15 统一：本页原来自己写了 width / height / border-radius / font-size / font-weight / display / align-items / justify-content / transition。
   其中 init/login 的按钮高 47 还低于 docs/前端设计.md §5 的 48dp 最小点击区。
   这里只留本页真正专属的：margin-top / background / color */
.btn {
  margin-top: 25px;
}
.btn:active {
  transform: scale(0.98);
}
.btn.dim {
  opacity: 0.45;
}

/* ⑥ 或（设计：y 591..603） */
.or {
  display: flex;
  align-items: center;
  gap: 14px;
  /* 设计：按钮底 523 → 或 553，间距 30 */
  margin: 30px 0 14px;
}
.or-line {
  flex: 1;
  height: 1px;
  background: rgba(52, 61, 45, 0.1);
}
.or-t {
  font-size: 13px;
  color: var(--faint);
}

/* ⑦ 第二个按钮（设计：y 626..678，**高 52**） */
.alt {
  width: 100%;
  /* 设计：第二个按钮高 49 */
  height: 49px;
  border-radius: 25px;
  border: 1px solid rgba(52, 61, 45, 0.15);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  font-size: 17px;
  color: var(--ink);
  transition: transform 120ms ease;
}
.alt:active {
  transform: scale(0.98);
}

/* ⑨-b 演示模式入口。**只在没有后端时出现**，是这一页唯一能走通的路，
   所以按主按钮的规格做（高 60、实心主色）—— 而不是做成一个不起眼的链接。
   颜色全部取自已登记的对比度配对（--primary / #fff 实测 7:1）。 */
.demo-enter {
  width: 100%;
  height: 60px;
  margin-top: 14px;
  border-radius: var(--r-btn);
  background: var(--primary);
  color: #ffffff;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 18px;
  font-weight: 600;
  transition: transform var(--dur-tap) var(--ease);
}
.demo-enter:active {
  transform: scale(0.98);
}

/* ⑧ 立即注册（设计：y 708..722） */
.reg {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  /* 设计：按钮底 633 → 这一行 664，间距 31 */
  margin: 31px 0 25px;
}
.reg-t {
  font-size: 15px;
  color: var(--muted);
}
.diag {
  display: flex;
  justify-content: center;
  padding: 18px 0 6px;
}
.diag-t {
  font-size: 15px;
  color: var(--faint);
  text-decoration: underline;
}
.reg-l {
  font-size: 15px;
  color: var(--primary);
  font-weight: 600;
}

/* ⑨ 底部插画 —— **通栏贴底**（设计：高 137 / 宽 375 = 2.74:1） */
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
  /* 137 / 375 = 36.5% */
  padding-top: 36.5%;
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
.link:active {
  opacity: 0.6;
  transition: opacity var(--dur-tap) var(--ease-tap);
}
/* ⚠️ `<text>` **不支持 `hover-class`**（uni-h5 里只有 View/Button/Navigator 有 useHover），
   所以按压反馈写在它自己的类上 —— CSS 的 `:active` 在 H5 和 App 的 webview 里都触发。 */
.reg-l:active {
  opacity: 0.6;
  transition: opacity var(--dur-tap) var(--ease-tap);
}
</style>
