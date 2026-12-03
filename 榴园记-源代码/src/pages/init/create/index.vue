<script setup lang="ts">
/**
 * 初始化流程 · 新建果园。三步：基本信息 → 位置 → 完成。
 *
 * ⚠️ 保存的是**登录时后端自动建好的那个园子**（「我的果园」），不是新建一个 ——
 *    账号任何时候都得可用，引导页只把它改成用户要的样子。
 * ⚠️ 没有「果园类型」：这个 App 服务的就是石榴园，会变的只有品种。
 * ⚠️ 品种和面积必须真落库（`scopes.cultivar` / `area_mu`）——
 *    界面上写着"暂时不保存"等于让用户白填。
 */
import { computed, ref } from 'vue'

import AmapPick from '@/components/AmapPick.vue'

import Icon from '@/components/Icon.vue'
import V2Nav from '@/components/V2Nav.vue'
import { saveGarden } from '@/store/garden-actions'

import { CULTIVARS, CULTIVARS_LOCAL } from '@/domain/cultivars'

/** 当前第几步：1 基本信息 / 2 位置 / 3 完成 */
const step = ref(1)

const name = ref('')
const areaMu = ref('')
const cultivar = ref('')
const address = ref('')
const lat = ref<number | null>(null)
const lon = ref<number | null>(null)
const saving = ref(false)
/** 定位中 */
const locating = ref(false)


const canNext1 = computed(() => name.value.trim().length > 0)

function toast(t: string): void {
  uni.showToast({ title: t, icon: 'none' })
}

/** 拿当前位置。⚠️ 坐标系 gcj02 —— 高德用它，用 wgs84 会偏几百米 */
function useCurrentLocation(): void {
  locating.value = true
  uni.getLocation({
    type: 'gcj02',
    success: (r) => {
      lat.value = r.latitude
      lon.value = r.longitude
      locating.value = false
      toast('已定位')
    },
    fail: (e) => {
      locating.value = false
      // ⚠️ 把英文错误翻译成**能照着做的中文**（跟原来那页同一条规矩）
      const msg = String(e.errMsg ?? '')
      let why = '原因不明，可以点地图选点。'
      if (/denied|permission/i.test(msg)) {
        why = '没拿到定位授权。浏览器里点地址栏左边的锁 → 允许位置；APK 里到「设置 → 应用 → 权限」打开位置。'
      } else if (/https|secure/i.test(msg)) {
        why = '浏览器只在 https 或 localhost 下给定位。'
      } else if (/timeout/i.test(msg)) {
        why = '定位超时（室内或信号弱）。到空旷处再试。'
      }
      uni.showModal({ title: '定位没成功', content: why, showCancel: false, confirmText: '知道了' })
    },
  })
}

/**
 * 选址组件选好了。
 * ⚠️ **只在地名输入框还空着时才自动填** —— 用户自己敲过的地址不能被覆盖
 *    （他可能故意写得比高德返回的更具体，比如"村东头第三块地"）。
 */
/**
 * @param p 来自选址组件的 pick 事件：{ lat, lon, address }。
 *          address 是反查来的地名，反查不到就是 null —— 这时不动用户已填的地址
 */
function onPicked(p: { lat: number; lon: number; address: string | null }): void {
  lat.value = p.lat
  lon.value = p.lon
  if (!address.value.trim() && p.address) address.value = p.address
}

/**
 * 第 1 步 → 第 2 步。
 * ⚠️ **这一步不落库** —— 用户可能中途返回，只填一半就存了更乱。
 *    最后一次提交（第 2 步的"完成"）才写后端。
 */
function next1(): void {
  if (!canNext1.value) return toast('给果园起个名字')
  step.value = 2
}

/**
 * 第 2 步 → 保存 + 第 3 步。
 * ⚠️ **先写后端，成功才进第三步** —— 失败时留在原页，
 *    让用户看到原因（跟"记一笔"同一条规矩）。
 */
async function finish(): Promise<void> {
  saving.value = true
  try {
    const r = await saveGarden({
      name: name.value,
      // ⚠️ 空串传 `null`（没填），不传空字符串 ——
      //    空串会被后端当成一个真实的品种名存下来
      cultivar: cultivar.value === '' ? null : cultivar.value,
      areaMu: areaMu.value.trim() === '' ? null : areaMu.value.trim(),
      lat: lat.value,
      lon: lon.value,
      // ⚠️ 2026-10-15 起落库了（存 plot.note）——「我的」页顶部卡片
      //    第二行要显示果园定位，用户填的"详细地址"就是最直接的定位文字。
      //    （原来这里写着"仍然不落库"，当时界面也如实说"只存坐标"。）
      ...(address.value.trim() === '' ? {} : { note: address.value.trim() }),
    })
    if (!r.ok) {
      toast(r.message ?? '没保存上')
      return
    }
    step.value = 3
  } finally {
    saving.value = false
  }
}

/**
 * 返回上一步 / 退出。
 * ⚠️ **必须是函数** —— 模板里写 `uni.navigateBack()` 会报
 *    `Property 'uni' does not exist`（模板作用域没有全局 `uni`）。
 */
/**
 * 返回。
 * ⚠️ 由 `V2Nav` 的 `onBack` 调用（见模板注释）——
 *    三步流程里按返回是"回上一步"，不是"退出整个流程"。
 */
function goBack(): void {
  if (step.value > 1) {
    step.value -= 1
    return
  }
  uni.navigateBack()
}

/*
 * 两个出口都用 reLaunch：建园引导是登录链路的终点，不该留在返回栈里 ——
 * 否则用户在果园页按返回会回到「完成」页，再返回又回到引导流程。
 */
/** 第三步「进入果园」→ 果园页（替换整个返回栈） */
function enterOrchard(): void {
  uni.reLaunch({ url: '/pages/v2-orchard/index' })
}
/** 第三步「返回首页」→ 首页（跟进入果园一样是 reLaunch，不留上一页） */
function backHome(): void {
  uni.reLaunch({ url: '/pages/v2-home/index' })
}
</script>

<template>
  <view class="page">
    <!-- 顶栏。⚠️ 2026-10-15：换成 `V2Nav` 组件，跟其他页同一个返回键。
         ⚠️ **返回行为要自定义**：这一页是三步流程，返回该"回上一步"，
            不是"退出页面" —— 走到第 2 步按返回应该回第 1 步，
            否则用户填的东西全丢。所以用 `V2Nav` 的 `onBack` 钩子。 -->
    <V2Nav :title="step === 3 ? '完成' : '新建果园'" :on-back="goBack" />

    <!-- 步骤条 -->
    <view v-if="step < 3" class="steps">
      <view class="st">
        <view class="st-dot" :class="{ done: step > 1, on: step === 1 }">
          <Icon v-if="step > 1" name="check" :size="13" />
          <text v-else>1</text>
        </view>
        <text class="st-t" :class="{ on: step === 1 }">基本信息</text>
      </view>
      <view class="st-line" :class="{ done: step > 1 }" />
      <view class="st">
        <view class="st-dot" :class="{ on: step === 2 }"><text>2</text></view>
        <text class="st-t" :class="{ on: step === 2 }">位置信息</text>
      </view>
      <view class="st-line" />
      <view class="st">
        <view class="st-dot"><text>3</text></view>
        <text class="st-t">完成</text>
      </view>
    </view>

    <view class="body">
      <!-- ① 基本信息 -->
      <template v-if="step === 1">
        <text class="lbl">果园名称</text>
        <input v-model="name" class="input" placeholder="请输入果园名称（如：老家石榴园）" placeholder-class="ph" />

        <!-- ⚠️ **果园类型整块删掉了**。
             用户说：「果园类型就不需要了，我们这绑定就是石榴园，也就品种不一样」。
             原来那个"石榴园 / 其他果园"二选一是个**假选择** ——
             这个 App 服务的就是石榴园，选"其他"也没有对应的功能。 -->
        <text class="lbl">种植面积</text>
        <view class="input-row">
          <input v-model="areaMu" class="input f1" type="digit" placeholder="请输入面积" placeholder-class="ph" />
          <text class="unit">亩</text>
        </view>

        <text class="lbl">主要品种</text>
        <view class="chips">
          <view
            v-for="c in CULTIVARS"
            :key="c"
            class="chip"
            :class="{ on: cultivar === c }"
            @click="cultivar = cultivar === c ? '' : c"
          >
            <text>{{ c }}</text>
            <!-- ⚠️ 本地品种标一下，免得用户以为这些是一类。
                 跟建株页同一个 `CULTIVARS_LOCAL`，不各写各的 -->
            <text v-if="CULTIVARS_LOCAL.includes(c)" class="local-tag">本地</text>
          </view>
        </view>

        <view class="btn" :class="{ dim: !canNext1 }" @click="next1"><text>下一步</text></view>
      </template>

      <!-- ② 位置信息 -->
      <template v-else-if="step === 2">
        <!--
          ⚠️ **换成自己的选址组件**。
             原来用的是 uni 的 `<map>` + `@tap="onMapTap"`，实测**点地图拿不到坐标**
             （uni 的回调传的是空对象，见 `services/amap.ts` 开头），
             而且会把 `lat` 写成 `undefined` —— **点一下反而把坐标写坏**。
             `AmapPick` 自己建高德地图，拿到真实 `e.lnglat`，
             顺带把"搜地址"和"显示地名"都做了。
        -->
        <AmapPick :lat="lat" :lon="lon" height="220px" @pick="onPicked" />

        <view hover-class="pressed" class="loc" @click="useCurrentLocation">
          <Icon name="source" :size="17" />
          <text>{{ locating ? '定位中…' : '使用当前位置' }}</text>
        </view>

        <text class="lbl">详细地址</text>
        <input v-model="address" class="input" placeholder="请输入详细地址" placeholder-class="ph" />
        <text class="hint">地址会和坐标一起存下来</text>

        <view class="btn" :class="{ dim: saving }" @click="saving ? null : finish()">
          <text>{{ saving ? '保存中…' : '完成' }}</text>
        </view>
      </template>

      <!-- ③ 完成 -->
      <template v-else>
        <view class="finish">
          <!-- ⚠️ **原来这里是个 emoji（🍎）** —— 两处不对：
               ① 项目规矩：不用 emoji，用图标或图片
               ② 🍎 在多数设备上渲染成**苹果**，而我们做的是**石榴**
                  （截图里就是一个苹果，很出戏）
               换成设计给的透明底 PNG。 -->
          <view class="finish-art">
            <image class="finish-img" src="/static/init/done-pomegranate.png" mode="aspectFit" />
            <view class="finish-badge"><Icon name="check" :size="22" /></view>
          </view>
          <text class="finish-t">果园创建成功</text>
          <text class="finish-s">你可以开始记录果园的收支和生长情况了</text>

          <view class="btn" @click="enterOrchard"><text>进入果园</text></view>
          <view class="btn btn-s btn-ghost" @click="backHome"><text>返回首页</text></view>
        </view>
      </template>
    </view>
  </view>
</template>

<style scoped>
.page {
  min-height: 100vh;
  background: var(--bg);
  /**
   * ⚠️ 顶部留白 110：设计图里这几页的返回键+标题在 y≈122~142（不贴顶）。
   *    原来各写各的，换 `V2Nav` 后统一成 110。
   * ⚠️ 不用额外加状态栏高度 —— uni-app 的 webview 本来就起在状态栏下面。
   */
  padding-top: calc(110px + env(safe-area-inset-top));
}

/* 步骤条 */
.steps {
  display: flex;
  align-items: flex-start;
  padding: 12px 30px 6px;
}
/**
 * ⚠️ `flex: none` 是必须的：这一步打勾后圆点里多一个 `<Icon>`，
 *    flex 会把圆点和连接线一起拉长（26×26 → 26×56）。
 * ⚠️ 症状极误导：`getComputedStyle().height` 仍报 `26px`，
 *    只有 `getBoundingClientRect()` 才看得出 —— 必须去量，看代码看不出来。
 *    定死尺寸的元素一律 `flex: none`。
 */
.st { flex: none; display: flex; flex-direction: column; align-items: center; gap: 5px; }
.st-dot {
  flex: none;
  width: 26px; height: 26px; border-radius: 13px;
  background: rgba(52, 61, 45, 0.09);
  color: var(--muted);
  font-size: 13px;
  display: flex; align-items: center; justify-content: center;
  transition: background-color 200ms ease, color 200ms ease;
}
.st-dot.on, .st-dot.done { background: var(--primary); color: #fff; }
.st-t { font-size: 12px; color: var(--muted); }
.st-t.on { color: var(--ink); font-weight: 600; }
.st-line {
  /* ⚠️ 横向撑满，但**纵向锁死** —— 原来只写 `flex: 1`，
     打勾后这条线被拉到 32px 高（截图里是一根粗绿条） */
  flex: 1 1 0;
  align-self: flex-start;
  height: 2px;
  min-height: 2px;
  margin-top: 12px;
  background: rgba(52, 61, 45, 0.1);
  /* ⚠️ 用 280ms 不用 300ms —— 动效白名单里只有 40/120/200/280/600/1s 这几档，
     300ms 会被守门警告。280ms 跟 300ms 看不出差别，但守门能过。 */
  transition: background-color 280ms ease;
}
.st-line.done { background: var(--primary); }

.body { padding: 16px 22px calc(20px + env(safe-area-inset-bottom)); }

.lbl {
  display: block;
  font-size: 16px;
  font-weight: 600;
  color: var(--ink);
  margin: 16px 2px 9px;
}
.input {
  height: 50px;
  padding: 0 16px;
  border-radius: 25px;
  background: var(--card);
  border: 1px solid rgba(52, 61, 45, 0.07);
  font-size: 16px;
  color: var(--ink);
}
.ph { color: var(--faint); }
.input-row { display: flex; align-items: center; gap: 10px; }
.input.f1 { flex: 1; }
.unit { font-size: 16px; color: var(--muted); }

/* 品种 */
.chips { display: flex; flex-wrap: wrap; gap: 9px; }
.chip {
  padding: 8px 16px;
  border-radius: 18px;
  background: var(--card);
  border: 1px solid rgba(52, 61, 45, 0.09);
  font-size: 14px;
  color: var(--ink);
  transition: border-color 200ms ease, background-color 200ms ease, transform 120ms ease;
}
.chip:active { transform: scale(0.96); }
.chip.on { border-color: var(--primary); background: rgba(69, 107, 67, 0.08); color: var(--primary); }

.hint { display: block; font-size: 12px; color: var(--faint); margin: 8px 2px 0; }
/* ⚠️ 「本地」＝本地本地品种。
   ⚠️ **类名从 `.loc` 改成 `.local-tag`** —— 原来叫 `.loc`，
      而这个文件里 **`.loc` 已经被「使用当前位置」那个按钮占了**
      （48px 高、白卡片底、24px 圆角）。两条同名规则里**后写的那条赢**，
      所以标签渲染成了一个 48px 高的白圆角块，把文字盖住了（截图能看到）。
      **症状是"样式不对"，真因是"类名撞车"** —— 排这个别只看样式本身。 */
.local-tag {
  font-size: 11px;
  margin-left: 5px;
  padding: 1px 5px;
  border-radius: var(--r-pill);
  background: var(--primary-soft);
  color: var(--primary-dark);
}


/* 地图 */
.map-wrap { border-radius: 16px; overflow: hidden; }
.map { width: 100%; height: 210px; }
.map-na {
  height: 120px;
  border-radius: 16px;
  background: var(--card);
  border: 1px dashed rgba(52, 61, 45, 0.15);
  display: flex; align-items: center; justify-content: center; gap: 7px;
  color: var(--muted);
}
.map-na-t { font-size: 13px; }

.loc {
  height: 48px;
  margin-top: 14px;
  border-radius: 24px;
  background: var(--card);
  border: 1px solid rgba(52, 61, 45, 0.07);
  display: flex; align-items: center; justify-content: center; gap: 8px;
  color: var(--primary);
  font-size: 15px;
  transition: transform 120ms ease;
}
.loc:active { transform: scale(0.98); }

.coord { margin: 10px 2px 0; }
.coord-t { font-size: 12px; color: var(--faint); }

/* 按钮 */
/* 结构（高 54 / 圆角 14 / 字号 18 / 字重 700 / 占满宽）由 App.vue 的全局 .btn 提供。
   2026-10-15 统一：本页原来自己写了 width / height / border-radius / font-size / font-weight / display / transition。
   其中 init/login 的按钮高 47 还低于 docs/前端设计.md §5 的 48dp 最小点击区。
   这里只留本页真正专属的：margin-top / background / color */
.btn {
  margin-top: 26px;
}
.btn:active { transform: scale(0.98); }
.btn.dim { opacity: 0.45; }
/* 「返回首页」描边按钮。
   ⚠️ 2026-10-15：本类**独立命名**（markup 是 `class="btn-ghost"`，没有挂 `btn`），
      所以按 `.btn {` 扫重名类的脚本扫不到它，结构值是硬编码的。
      改成挂全局 `.btn`（拿到高 54 / 圆角 14 / 字号 18 / 字重 700 / 占满宽）
      + 全局 `.btn-s`（描边），本页只留外边距 —— 与其它 8 个页面同一套。
      ⚠️ 原来那句 `height: 50px` 现在由 `.btn` 的 `min-height: 54px` 接管：
         点击区反而更大，符合 §5 的 48dp 下限。
      ⚠️ `align-items: center` 让子元素按内容宽排，所以 `width: 100%` 仍要显式写
         （这就是原来那个"窄胶囊"bug 的成因，不能丢）。 */
.btn-ghost {
  width: 100%;
  margin-top: 12px;
}
.btn-ghost:active { transform: scale(0.98); }

/* 完成 */
/**
 * 完成页的容器。
 *
 * ⚠️ 类名必须跟步骤条的圆点区分开：圆点打勾后也加 `done` 类，
 *    会继承这里的 `padding-top` 和 `display:flex` 而被撑成 26×56。
 * ⚠️ 这是本项目第二次栽在类名撞车上（上一次是 `.loc`），
 *    `check-css-dup.mjs` 因此加了"一个元素挂两个自带布局属性的类"这条规则。
 */
.finish {
  display: flex; flex-direction: column; align-items: center;
  padding-top: 30px;
}
/* ⚠️ 用 `relative` 让那个对勾徽章能绝对定位到图的右下角 */
.finish-art { position: relative; margin-bottom: 22px; }
.finish-img {
  /* ⚠️ 给**固定宽高**而不是靠图自身尺寸 —— 图是透明底的，
     尺寸不稳的话对勾徽章的位置会飘。
     比例按裁完的图 480x371 算（≈1.294） */
  width: 190px;
  height: 147px;
}
.finish-badge {
  /* ⚠️ 徽章压在石榴右下角（设计图就是这样）。位置按 `.done-img` 的尺寸调 ——
     改图片尺寸时这里要跟着改，不然会飘到图外面 */
  position: absolute; right: 10px; bottom: 10px;
  width: 44px; height: 44px; border-radius: 22px;
  background: var(--card);
  color: var(--primary);
  display: flex; align-items: center; justify-content: center;
  box-shadow: 0 3px 12px rgba(52, 61, 45, 0.16);
}
.finish-t { font-size: 23px; font-weight: 700; color: var(--ink); }
.finish-s { font-size: 14px; color: var(--muted); margin-top: 8px; text-align: center; }
</style>
