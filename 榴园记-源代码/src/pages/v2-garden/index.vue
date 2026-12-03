<script setup lang="ts">
/**
 * 果园与片区。区块顺序、表单字段照原型。
 *
 * ⚠️ 这个页面**不新建果园**：一个账号只有一个园子（注册时自动建好的）。
 *    它做的是"改园子信息 + 加片区"，片区才是这里真正新增的东西。
 *
 * ⚠️ 原型的删除事件绑在空容器上（初始没区域 → querySelector 返回 null → 整个 script 断掉），
 *    这里按它本来想做的写：绑在每个新生成的区域上。
 */
import { onMounted, ref } from 'vue'

import AmapPick from '@/components/AmapPick.vue'
import { useExit } from '@/components/useExit'
import Icon from '@/components/Icon.vue'
import V2Nav from '@/components/V2Nav.vue'
import { store } from '@/store'
import { plotMeta } from '@/store/backend'
import { saveGarden } from '@/store/garden-actions'

/** 表单里的一行片区。只在本页存在，保存时才转成 `saveGarden` 的 `zones` 入参 */
interface Zone {
  /** 本地行号，只用来 `v-for` 的 key 和删除定位，不是后端 id */
  id: number
  /** 片区名。后端要求 ≤80 字，空的条目保存时跳过 */
  name: string
  /** 面积（亩），用户原样输入，`saveGarden` 里补零成 3 位小数 */
  area: string
}
const zones = ref<Zone[]>([{ id: 1, name: '片区 1', area: '' }])
let seq = 2

const gardenName = ref('')
const gardenNote = ref('')

/**
 * ⚠️ **回填已有园子的名字和简述**。
 *    原来这两个 ref 初始就是空字符串、没人填 —— 页面永远是"请输入果园名称"，
 *    农户会以为是新建、随手再打一遍（或干脆不动），**看不出自己园子叫什么**。
 *    App 端实测就是这样：园子早叫「我的果园」，页面却全空。
 * ⚠️ 片区也回填：store 里已有的 block 列出来，不是每次从"片区 1"开始。
 *
 * 取什么：`store.plot.name`、`plotMeta.note`、`store.blocks` —— 都是登录时后端数据映射进来的。
 * 这里不发请求；取不到就是空串 / 空列表，页面按"没填"显示。
 */
onMounted(() => {
  gardenName.value = store.plot.name === '' ? '' : store.plot.name
  gardenNote.value = plotMeta.note ?? ''
  const existing = store.blocks.map((b, i) => ({ id: seq + i, name: b.name, area: '' }))
  if (existing.length > 0) {
    zones.value = existing
    seq += existing.length
  }
})
/** 成功弹窗是否显示。**保存失败不置它** —— 失败只 toast，让用户能就地重试 */
const saved = ref(false)
/** 离场：先播动画再卸载 */
const { leaving: savedLeaving, withExit: exitSaved } = useExit()
/**
 * 关掉成功弹窗。
 * @returns 无
 * @sideEffect 先播 `useExit` 的离场动画，动画完再把 `saved` 置 false
 */
function closeSaved() {
  exitSaved(() => {
    saved.value = false
  })
}
/** 提交中。**防连点** —— 连点两次会发两次请求（第二次可能撞版本冲突） */
const saving = ref(false)


/**
 * 添加一行空片区。
 * @returns 无
 * @sideEffect 往 `zones` 末尾 push 一行，序号取 `seq++`（本地行号，不是后端 id）
 */
function addZone() {
  zones.value.push({ id: seq++, name: `片区 ${zones.value.length + 1}`, area: '' })
}

/** ⚠️ 按每个片区自己的按钮删，不查全局容器 */
function removeZone(id: number) {
  zones.value = zones.value.filter((z) => z.id !== id)
}

/**
 * 拿当前位置。
 * ⚠️ **不需要地图 key** —— 这是系统定位能力，没配 key 也能用。
 * ⚠️ 坐标系用 **gcj02（火星坐标）** —— 高德用它。用 wgs84 存进去，
 *    在地图上会偏几百米，农户按这个坐标找地会找错地方。
 * ⚠️ H5 上浏览器要求**安全上下文**（https 或 localhost），
 *    用局域网 http 打开会直接失败 —— 这里如实报错，**不填 0**
 *    （0,0 是几内亚湾，不是"没有位置"）。
 * @returns 无
 * @sideEffect 成功写 `markLat/markLon`；失败弹 showModal 说清怎么开权限
 */
function getLocation() {
  uni.getLocation({
    type: 'gcj02',
    success: (r) => putMark(r.latitude, r.longitude),
    fail: (e) => {
      // ⚠️ 原来直接把 errMsg 抛出来，用户看到的是
      //    "getLocation:fail Get ipLocation failed.Geolocation permission denied."
      //    —— 英文、术语、还没说怎么办。这里翻译成**能照着做的中文**。
      const msg = String(e.errMsg ?? '')
      let why = '原因不明，可以手动点地图选点。'
      if (/denied|permission/i.test(msg)) {
        // 两种场景：浏览器/H5 是用户拒了授权；APK 是系统权限没开
        why =
          '没拿到定位授权。手机浏览器里请点地址栏左边的锁 → 允许位置；' +
          'APK 里请到「设置 → 应用 → 权限」打开位置。也可以直接点地图选点。'
      } else if (/https|secure|insecure/i.test(msg)) {
        why = '浏览器只在 https 或 localhost 下给定位。换 https 打开，或直接点地图选点。'
      } else if (/timeout/i.test(msg)) {
        why = '定位超时（室内或信号弱）。到空旷处再试，或直接点地图选点。'
      }
      uni.showModal({
        title: '定位没成功',
        content: why,
        showCancel: false,
        confirmText: '知道了',
      })
    },
  })
}

/**
 * 选址组件选好了。
 * ⚠️ 原来这里读的是 `e.detail.latitude`，而 uni 的 `<map>` **不传坐标**
 *    （传的是空对象，见 `services/amap.ts` 开头），所以拿到的永远是 `undefined`。
 *    现在坐标由 `AmapPick` 给 —— 它自己建高德地图，拿的是真 `e.lnglat`。
 * @param p 选点结果。`lat`/`lon` 是 gcj02 坐标（直接提交给后端），`address` 可能为 null
 * @sideEffect 写 `markLat/markLon`；简介还空着时顺手把地址填进 `gardenNote`
 */
function onPicked(p: { lat: number; lon: number; address: string | null }) {
  // ⚠️ 存进 `markLat/markLon`（保存时提交的就是这对），别另开一份 —— 两份必然漂
  putMark(p.lat, p.lon)
  // ⚠️ 只在用户**还没填**的时候自动带上 —— 他自己写过的不能被覆盖
  if (!gardenNote.value.trim() && p.address) gardenNote.value = p.address
}

/**
 * 地图中心点。**从 store 的园子坐标来**（没定过位就是 null）。
 * ⚠️ 不填 0 —— (0,0) 是几内亚湾，不是"没有位置"。
 */
const markLat = ref<number | null>(store.plot.lat ?? null)
const markLon = ref<number | null>(store.plot.lon ?? null)

/** 地图点击 / 定位成功后都走这里 */
function putMark(lat: number, lon: number) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return
  markLat.value = lat
  markLon.value = lon
}

/**
 * 保存。
 *
 * ❌ **原来这里只改内存**（`setPlotCoords` + `saved = true`）——
 *    连名字都没存，刷新就回到「我的果园」。
 *    页面自己的注释写着"存储是空的"，那是实话。
 *
 * ✅ 现在**真的写后端**：改那个自动建好的园子（名字/备注/坐标）。
 *    ⚠️ 顺序还是"先后端、成功再改内存" —— 失败时**不置 `saved`**，
 *       让用户看到失败原因、能重试。
 * @returns 无。`saveGarden` 成功才置 `saved` 弹窗；失败只 toast 并留在本页
 */
async function save() {
  if (!gardenName.value.trim()) {
    uni.showToast({ title: '果园名称不能为空', icon: 'none' })
    return
  }
  saving.value = true
  try {
    const r = await saveGarden({
      name: gardenName.value,
      // ⚠️ 备注**空就是空**，不填"已记录"这种空话
      ...(gardenNote.value.trim() !== '' ? { note: gardenNote.value.trim() } : {}),
      lat: markLat.value,
      lon: markLon.value,
      /**
       * ⚠️ **区域必须传下去**。
       *    原来这里只传名字/备注/坐标 —— 上面「添加区域」收集的 `zones`
       *    **一个都没提交**，保存还说"已保存"。
       *    后果是每个新用户园子里 0 个片区，而**建树要求上级是片区** →
       *    「建一株」必失败。这是那条死路的根因。
       */
      zones: zones.value.map((z) => ({ name: z.name, areaMu: z.area })),
    })
    if (!r.ok) {
      uni.showToast({ title: r.message ?? '没保存上', icon: 'none' })
      return
    }
    saved.value = true
    uni.showToast({ title: '已保存', icon: 'none' })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <view class="page">
    <!-- ⚠️ 标题原来叫「新增果园」——**误导**：一个账号只有一个园子（注册时自动建的），
         这页实际做的是"改园子信息 + 加片区"。片区才是这页真正新增的东西。 -->
    <V2Nav overlay title="果园与片区" />

    <scroll-view class="scroll" scroll-y>
      <view class="body">
        <!-- ① 基本信息 -->
        <view class="card">
          <text class="card-h">基本信息</text>
          <view class="field">
            <text class="label">果园名称 <text class="req">*</text></text>
            <!-- ⚠️ `maxlength="80"` 跟后端一致（`label: Type.String({ maxLength: 80 })`）。
               原来这里没写，浏览器默认给到 **140** —— 用户能输 140 字，
               保存时被后端拒成「填的内容有问题」，而错在哪一栏并没说清。
               ⚠️ 前端收得比后端松 = 让用户白填一遍，是**注定要失败**的输入。 -->
            <input v-model="gardenName" class="input" maxlength="80" placeholder="请输入果园名称" placeholder-class="ph" />
          </view>
          <view class="field">
            <text class="label">果园情况简述</text>
            <textarea v-model="gardenNote" class="input ta" maxlength="2000" placeholder="例如：山坡地，老树为主" placeholder-class="ph" />
          </view>
        </view>

        <!-- ② 片区 -->
        <view class="card">
          <view class="card-head">
            <text class="card-h">片区</text>
            <view hover-class="pressed-shrink" class="addbtn" @click="addZone"><Icon name="plus" :size="16" /><text>添加片区</text></view>
          </view>
          <view v-for="z in zones" :key="z.id" class="zone">
            <input v-model="z.name" class="input zi" maxlength="80" placeholder="片区名称" placeholder-class="ph" />
            <input v-model="z.area" class="input zi" placeholder="面积（亩）" placeholder-class="ph" />
            <view hover-class="pressed-shrink" class="del" @click="removeZone(z.id)"><Icon name="close" :size="18" /></view>
          </view>
          <text v-if="!zones.length" class="empty">还没有片区，点右上「添加片区」。树要挂在片区下</text>
        </view>

        <!-- ③ 地图定位 -->
        <view class="card">
          <text class="card-h">地图定位</text>
          <!--
            ⚠️ **换成自己的选址组件**，原因见 `services/amap.ts` 开头：
               uni 的 `<map>` 点击回调**不传坐标**（传的是空对象），
               而且会把 `lat` 写成 `undefined` —— 点一下反而把坐标写坏。
            ⚠️ **手输经纬度那对输入框删掉了**（用户 2026-10-15 定的）：
               农户不会用，填错了（漏负号、小数点点错）差好几百米，比不填更危险。
               搜地址 / 点地图 / 用当前位置三条路够用了。
          -->
          <AmapPick :lat="markLat" :lon="markLon" height="200px" @pick="onPicked" />
          <view class="btn btn-g" @click="getLocation"><Icon name="source" :size="18" /><text>获取当前位置</text></view>
        </view>


        <!-- ④ 保存 -->
        <!-- ⚠️ `saving` 期间按钮变灰且不可点 —— 只靠 `save()` 里的标志挡不住 UI，
             连点两下第二次在第一次 await 完成前就进去了 -->
        <view
          class="btn btn-p big"
          :class="{ dim: saving }"
          @click="saving ? null : save()"
        >
          <text>{{ saving ? '保存中…' : '保存' }}</text>
        </view>
      </view>
    </scroll-view>

    <!-- 成功弹窗（照原型） -->
    <view
      v-if="saved"
      class="mask"
      :class="savedLeaving ? 'sheet-mask-out' : 'sheet-mask-in'"
      @click="closeSaved"
    >
      <view class="dialog" :class="savedLeaving ? 'dialog-out' : 'dialog-in'">
        <view class="dlg-ic"><Icon name="check" :size="30" /></view>
        <text class="dlg-t">保存成功</text>
        <!-- ⚠️ 这句话原来写着"已保存到系统中"，但当时**根本没落库**（只改了内存）。
             现在它是真的了 —— 所以补一句"下次进来还在"，让承诺和事实对上。 -->
        <text class="dlg-s">果园信息和片区都存好了。下次打开还在。</text>
        <view hover-class="pressed" class="dlg-btn" @click="closeSaved"><text>确定</text></view>
      </view>
    </view>
  </view>
</template>

<style scoped>
.page {
  height: 100vh;
  display: flex;
  flex-direction: column;
  /* 透明 —— 让全局底图透上来（见 App.vue 的 page::before） */
  background: transparent;
}
.scroll {
  flex: 1;
  overflow: hidden;
}
.body {
    /* ⚠️ 2026-10-14 统一页边距：横向 16、上 8、下 24。
     原来是 0/6/14/18/40 各写各的，切页时第一张卡片的位置会跳。 */
  padding: calc(var(--nav-h) + 8px) 16px 24px;
}

.card {
  background: var(--card);
  border-radius: 18px;
  padding: 16px;
  margin-bottom: 14px;
  box-shadow: var(--shadow-soft);
}
.card-h {
  display: block;
  font-size: 18px;
  font-weight: 700;
  color: var(--ink);
  margin-bottom: 12px;
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}
.card-head .card-h {
  margin-bottom: 0;
}
.addbtn {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 15px;
  color: var(--primary);
  min-height: 34px;
  padding: 0 10px;
  border-radius: var(--r-pill);
  background: var(--primary-soft);
}

.field {
  margin-bottom: 12px;
}
.field:last-child {
  margin-bottom: 0;
}
.label {
  display: block;
  font-size: 15px;
  color: var(--ink2);
  margin-bottom: 6px;
}
.req {
  color: var(--cta);
}
.input {
  width: 100%;
  box-sizing: border-box;
  min-height: 48px;
  padding: 0 14px;
  border-radius: 12px;
  background: var(--surface);
  border: 1px solid var(--line);
  font-size: 16px;
  color: var(--ink);
}
.ta {
  min-height: 88px;
  padding: 12px 14px;
}
.ph {
  color: var(--faint);
}

.zone {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.zi {
  flex: 1;
  min-width: 0;
}
.del {
  width: 44px;
  height: 44px;
  border-radius: 12px;
  background: var(--danger-bg);
  color: var(--danger);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.empty {
  display: block;
  font-size: 15px;
  color: var(--muted);
  padding: 8px 0;
}

.mapbox-t {
  font-size: 15px;
}
.btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 48px;
  border-radius: var(--r-btn);
  font-size: 17px;
  font-weight: 600;
}
.btn-p {
  background: var(--primary);
  color: #fff;
}
.btn-g {
  background: var(--primary-soft);
  color: var(--primary-dark);
}
.big {
  min-height: 54px;
  font-size: 18px;
  margin-top: 4px;
}

/* 成功弹窗 */
.mask {
  position: fixed;
  left: 0;
  right: 0;
  top: 0;
  bottom: 0;
  background: rgba(19, 78, 74, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10;
}
.dialog {
  width: 78%;
  background: var(--card);
  border-radius: var(--r-card);
  padding: 24px 20px 18px;
  text-align: center;
}
.dlg-ic {
  width: 60px;
  height: 60px;
  border-radius: var(--r-pill);
  background: var(--primary-soft);
  color: var(--primary);
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0 auto 12px;
}
.dlg-t {
  display: block;
  font-size: 20px;
  font-weight: 700;
  color: var(--ink);
}
.dlg-s {
  display: block;
  font-size: 15px;
  color: var(--muted);
  margin-top: 6px;
}
.dlg-btn {
  margin-top: 18px;
  min-height: 48px;
  border-radius: var(--r-btn);
  background: var(--primary);
  color: #fff;
  font-size: 17px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
}

/* 地图：给个确定高度，不然 uni 的 <map> 渲染不出来 */
</style>
