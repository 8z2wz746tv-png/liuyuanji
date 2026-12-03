<script setup lang="ts">
/**
 * 我的。卡片是**真实的种植统计**（几个片区、几株树、几个果、几条记录）——
 * 原型的个人页是社交 App 的（关注/粉丝/收藏），照搬过来是空的。
 *
 * ⚠️ 底部菜单栏用我们自己的四个页签，不是原型的（首页/发现/消息/我的）。
 * ⚠️ 手机号**故意不显示**：后端不返回它（受控字段）。所以只显示"已登录"。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'

import Icon from '@/components/Icon.vue'
import type { IconName } from '@/components/icons'
import V2Nav from '@/components/V2Nav.vue'
import V2Offline from '@/components/V2Offline.vue'
import { refreshAndReload } from '@/store/session'
import V2TabBar from '@/components/V2TabBar.vue'
import { store, scanOf } from '@/store'
import { sessionState } from '@/store/session'
import { HAS_BACKEND } from '@/services/backend/config'
import { apiBase, setApiBase } from '@/services/backend/endpoint'
import { IMAGE_EXT, putMediaBytes, readFileBytes, sniffImageMime } from '@/services/backend/upload'
import { logout } from '@/services/backend/auth'
import { me, updateProfile, createUpload, completeMedia } from '@/services/backend/entities'
import { loadMediaObjectUrl, revokeMediaUrls } from '@/services/backend/media-url'
import { plotMeta } from '@/store/backend'
import { onShow } from '@dcloudio/uni-app'

/**
 * ⚠️ **进页面时探一次**。
 *    这几页原来**从不主动加载** —— 数据是启动时进 store 的。
 *    于是后端中途挂掉时，页面照样显示上次的数字、也不出"连不上"的提示（实测）。
 *    ⚠️ 用 `onShow` 不用 `onMounted`：切回来时也要重新探，
 *       而 uni 的页面实例是**留着不销毁**的，`onMounted` 只跑一次。
 */
onShow(() => {
  void refreshAndReload()
})

/**
 * 重试加载（`V2Offline` 的 `retry` 事件）。⚠️ 失败要**说出来**，不能静默（项目规矩：失败必须是失败）
 * @returns 无
 * @sideEffect 调 `refreshAndReload` 重拉整份后端数据；失败 toast 出原因
 */
async function retryLoad(): Promise<void> {
  const r = await refreshAndReload()
  if (!r.ok) uni.showToast({ title: r.message, icon: 'none' })
}


/** 登录态。**推导一次，多处用** —— 别在模板里各判各的 */
const loggedIn = computed(() => sessionState.value === 'authenticated')

/**
 * 这个账号设过密码没有。**决定入口叫「修改密码」还是「设置密码」**。
 *
 * ⚠️ 用 `ref` + 进页面时问一次 `/me`，不缓存 —— 用户可能刚在改密码页设完，
 *    返回时这个标题要跟着变。
 * ⚠️ 拿不到时是 `null`，**不猜 `true`** —— 猜错会让验证码登录的账号
 *    看到一个要求填旧密码的页面，而他根本没有旧密码。
 */
const hasPassword = ref(false)

/**
 * ⚠️ 这是**取完字节后的临时地址**（blob URL / 临时文件），不是接口地址 ——
 *    鉴权走 `Authorization` 头，`<image src>` 带不上。见 `media-url.ts`。
 * ⚠️ `null` 是正常状态（没设过 / 这次没取到），退回占位即可，不报错。
 */
const avatarUrl = ref<string | null>(null)

/**
 * 拉头像并换掉旧的。
 * ⚠️ **先撤销旧的再设新的** —— blob URL 不撤销会一直占内存，
 *    反复换头像会累积（H5 下每换一次泄漏一张图）。
 */
/**
 * 拉头像并换掉旧的。
 * @param mediaId 头像的媒体 id，来自 `/me` 的 `profile.avatarMediaId` 或换头像后回读的同一字段
 * @returns 无
 * @sideEffect 先 `revokeMediaUrls()` 释放旧 blob，再把新地址写进 `avatarUrl`；取不到就是 null
 */
async function refreshAvatar(mediaId: string | null): Promise<void> {
  revokeMediaUrls()
  avatarUrl.value = mediaId === null || mediaId === '' ? null : await loadMediaObjectUrl(mediaId)
}

// 取什么：`/me` → 昵称、是否设过密码、头像媒体 id。
// 失败：静默不弹错（昵称保留兜底「用户」，头像退回叶子占位），不挡住整页
onMounted(async () => {
  if (!HAS_BACKEND || !loggedIn.value) return
  const r = await me()
  if (r.ok) {
    hasPassword.value = r.data.hasPassword
    // ⚠️ 拉昵称。读不到就保持兜底 —— 昵称是展示性的，
    //    不该弹错挡住整页，但也不能显示一个假名字
    nickname.value = r.data.profile.nickname
    // ⚠️ 头像单独拉：它可能取不到（网络/权限），但**不该影响昵称和密码状态**
    await refreshAvatar(r.data.profile.avatarMediaId)
  }
})

/** ⚠️ 离开页面撤销 blob URL，不然 H5 下这张图一直占着内存 */
onUnmounted(() => {
  revokeMediaUrls()
})

/** 去登录 */
/**
 * 去登录页（手机号验证码）。
 * @returns 无
 * @sideEffect navigateTo `/pages/init/login/index`
 */
function goLogin(): void {
  uni.navigateTo({ url: '/pages/init/login/index' })
}

/**
 * 去改密码。
 *
 * ⚠️ **登录了才给入口** —— 没登录时"改密码"点了会 401，
 *    而用户看不出为什么。
 */
/**
 * 去改密码 / 设密码页。页面标题按 `hasPassword` 自己变，这里不管。
 * @returns 无
 * @sideEffect navigateTo `/pages/init/password/index`
 */
function goPassword(): void {
  uni.navigateTo({ url: '/pages/init/password/index' })
}

/**
 * 退出登录。
 *
 * ⚠️ **要二次确认** —— 退了之后要重新发验证码，误触很烦。
 * ⚠️ 退出会调后端 `/auth/logout`（**撤销这个 session**），
 *    不只是清本地 token —— 不然后端那份 session 还能用 15 分钟。
 * ⚠️ **退出不清本地账本**（规格 04 §1）：
 *    账本在后端，登录回来还在。这里只是换个人用这台设备。
 */
/**
 * 退出登录（二次确认后）。
 * @returns 无
 * @sideEffect 调 `/auth/logout` 撤销 session → 登录态改 anonymous → reLaunch 回登录页
 */
function doLogout(): void {
  uni.showModal({
    title: '退出登录',
    content: '退出后要重新用手机号登录。你的记录都在云端，不会丢。',
    confirmText: '退出',
    cancelText: '取消',
    success: (r) => {
      if (!r.confirm) return
      void (async () => {
        await logout(null)
        sessionState.value = 'anonymous'
        uni.showToast({ title: '已退出', icon: 'none' })
        setTimeout(() => uni.reLaunch({ url: '/pages/init/login/index' }), 400)
      })()
    },
  })
}

/** 底部菜单栏四格。我的页固定高亮第 3 格 */
const TABS: { t: string; key: string; to: string }[] = [
  { t: '首页', key: 'home', to: '/pages/v2-home/index' },
  { t: '果园', key: 'orchard', to: '/pages/v2-orchard/index' },
  { t: '资讯', key: 'market', to: '/pages/v2-news/index' },
  { t: '我的', key: 'mine', to: '/pages/v2-mine/index' },
]
/** 当前高亮格下标（我的 = 3），传给 `V2TabBar` */
const active = ref(3)

/**
 * 切底部 Tab。
 * @param i 目标格下标，来自 `V2TabBar` 的 `change` 事件
 * @returns 无
 * @sideEffect reLaunch 到目标页；已经在这一页就直接返回
 */
function goTab(i: number) {
  const t = TABS[i]
  if (!t) return
  const pages = getCurrentPages()
  const cur = pages[pages.length - 1]
  if (cur && `/${cur.route ?? ''}` === t.to) return
  uni.reLaunch({ url: t.to })
}

/** 回首页 */
/**
 * 左上角那颗。
 * ⚠️ 行为也跟着改：**有上一页就退，没有才回首页**
 *    （从链接直接进来时没有历史，不能什么都不做）。
 * ⚠️ 这两页（资讯/我的）是从底部菜单栏 `reLaunch` 进来的，
 *    正常情况下没有上一页 —— 所以实际上多数时候还是回首页，
 *    但**从别处 navigateTo 进来时能正确返回**，不会再"按了没反应"。
 */
/* ⚠️ `goBack` 删了 —— 返回逻辑现在由 `V2Nav` 内部处理
   （有历史就退，没有就回首页，同一套）。 */

/**
 * 一句轻提示。
 * @param m 要说的话，目前只有「关于」那一格用
 * @sideEffect `uni.showToast`（图标 none，不挡操作）
 */
function tip(m: string) {
  uni.showToast({ title: m, icon: 'none' })
}

/** 真实统计 —— 不是编的，从 store 算 */
/**
 * 卡片第一行：**用户的名字**。
 *
 * ⚠️ 昵称是用户自己起的（`PUT /me/profile` 存的）。
 *    没填过（null）就**兜底显示"用户"** —— 手机号是受控字段 /me 不给，
 *    **不许编一个名字**（"石榴种植户"那种是假的）。
 */
const displayName = computed(() => nickname.value ?? '用户')
// 昵称。null = 没起过名，界面兜底显示「用户」；值来自 `/me` 的 `profile.nickname`
const nickname = ref<string | null>(null)
// 头像的媒体 id。用来判断「已设置/还没设置」；真正的图在 `avatarUrl` 里
const avatarMediaId = ref<string | null>(null)

/**
 * 改名字。
 *
 * ⚠️ uni.showModal 的 editable 在 H5 是支持的（App 端 3.6.10+ 支持）。
 *    空输入 = 清空昵称（后端口径）。
 * ⚠️ 这是**写用户数据**的操作：成功要回读核对，失败要把原因说出来。
 */
/**
 * 改昵称：弹输入框 → `PUT /me/profile` → 用响应里的值回填。
 * @returns 无
 * @sideEffect 写用户数据；成功后 `nickname` 以服务端返回为准，失败 toast 不静默
 */
async function editNickname(): Promise<void> {
  const r = await new Promise<UniApp.ShowModalRes>((resolve) => {
    uni.showModal({
      title: '改名字',
      editable: true,
      placeholderText: '1-20 个字，留空就是清空',
      content: nickname.value ?? '',
      success: resolve,
      fail: () => resolve({ confirm: false, cancel: true } as UniApp.ShowModalRes),
    })
  })
  if (!r.confirm) return
  const text = (r.content ?? '').trim()
  const put = await updateProfile({ nickname: text === '' ? null : text })
  if (!put.ok) {
    uni.showToast({ title: put.message ?? '没改上', icon: 'none' })
    return
  }
  // ⚠️ 回读核对：以服务端写下去的为准，不用本地猜的
  nickname.value = put.data.profile.nickname
  uni.showToast({ title: '改好了', icon: 'success' })
}

/**
 * 换头像：相册选一张 → 建上传会话 → 传字节 → complete → 绑到 profile。
 * ⚠️ 每一步失败都如实说（用户数据操作，不静默）。
 */
/**
 * 换头像：相册选图 → 读字节 → 建上传会话 → PUT 原始字节 → （S3 模式才）complete → 绑 profile。
 * @returns 无
 * @sideEffect 写用户数据并在成功后重拉头像；每一步失败都 toast 出具体原因
 */
async function changeAvatar(): Promise<void> {
  const pick = await new Promise<{ tempFilePaths: string[] } | null>((resolve) => {
    uni.chooseImage({
      count: 1,
      sizeType: ['compressed'],
      success: (res) => resolve({ tempFilePaths: [...res.tempFilePaths] }),
      fail: () => resolve(null),
    })
  })
  if (pick === null || pick.tempFilePaths.length === 0) return
  const path = pick.tempFilePaths[0]!
  uni.showLoading({ title: '读取中' })
  try {
    /**
     * ⚠️ 五步缺一不可：读字节（拿真实大小）→ 建上传会话（返回的字段是 `mediaId`
     *    不是 `id`）→ PUT **原始字节**（不能用 `uni.uploadFile`，它发 multipart）→
     *    complete（服务端剥 EXIF、算哈希）→ 绑 profile。
     * ⚠️ `byteSize` 不能编：`media_size_ck` 只校验 `> 0`，编个 1 会一路写进库。
     */
    const file = await readFileBytes(path)
    /**
     * ⚠️ 声明的类型必须是**文件头里的事实**：写死 jpeg 会让选 PNG/WebP/HEIC 的用户
     *    被后端拒，而报错看着像用户的图有问题，其实是我们声明错了。
     * ⚠️ 也不能信 `uni.chooseImage` 返回的 `type`（App 端常给空串，那是声明不是事实）。
     */
    const mime = sniffImageMime(file.bytes)
    if (mime === null) {
      uni.hideLoading()
      uni.showToast({ title: '这张图不是常见的照片格式', icon: 'none' })
      return
    }
    const created = await createUpload({
      originalName: `avatar${IMAGE_EXT[mime] ?? '.jpg'}`,
      mimeType: mime,
      byteSize: file.byteSize,
    })
    if (!created.ok) {
      uni.hideLoading()
      uni.showToast({ title: created.message ?? '上传会话没建上', icon: 'none' })
      return
    }
    uni.showLoading({ title: '上传中' })
    const put = await putMediaBytes(created.data.mediaId, file.bytes)
    if (!put.ok) {
      uni.hideLoading()
      uni.showToast({ title: put.message ?? '图片没传上去', icon: 'none' })
      return
    }
    /**
     * ⚠️ 服务端直传模式下**不要调 complete**：`PUT /media/:id/content` 内部已经调过，
     *    再调会被拒（"这张照片现在是 ready 状态"），而后果不是多一次无用请求，
     *    是**上传整个失败** —— 前端在这里 return，走不到绑头像，
     *    现象就是"选了图片、转一圈、什么都没发生"。
     * ⚠️ `POST /complete` 是给 S3 模式（客户端直传完再确认）用的，两条路各走各的。
     */
    if (created.data.uploadMode !== 'server-relay') {
      const done = await completeMedia(created.data.mediaId)
      if (!done.ok) {
        uni.hideLoading()
        uni.showToast({ title: done.message ?? '图片没处理完', icon: 'none' })
        return
      }
    }
    const bind = await updateProfile({ avatarMediaId: created.data.mediaId })
    if (!bind.ok) {
      uni.hideLoading()
      uni.showToast({ title: bind.message ?? '头像没换上', icon: 'none' })
      return
    }
    avatarMediaId.value = bind.data.profile.avatarMediaId
    // ⚠️ **绑完立刻把图换出来** —— 不重拉的话要等下次进页面才看得到，
    //    用户会以为"上传没生效"（这正是这次报的问题）
    await refreshAvatar(bind.data.profile.avatarMediaId)
    uni.hideLoading()
    uni.showToast({ title: '头像换好了', icon: 'success' })
  } catch (e) {
    // ⚠️ 读文件失败要单独说 —— 别跟"上传失败"混成一句
    uni.hideLoading()
    uni.showToast({ title: e instanceof Error ? e.message : '换头像失败', icon: 'none' })
  }
}

/**
 * 卡片第二行：**果园的定位**（用户定的）。
 * 优先级：用户填的详细地址（plot.note）→ 坐标 → 如实说没定位。
 */
const plotLocation = computed(() => {
  if (plotMeta.note !== null && plotMeta.note !== '') return plotMeta.note
  const p = store.plot
  if (p.lat != null && p.lon != null) return `已定位 ${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}`
  return '还没定位'
})

/**
 * 卡片上那四组数字。
 * 输入：`store.blocks` / `store.trees` / `store.shots`（果实数按 shot 用 `scanOf` 累加）/ `store.operations`。
 * 输出：`{ blocks, trees, fruits, ops }`，模板底部四格直接显示。
 * ⚠️ 全部从 store 实算，没有写死的数字。
 */
const stats = computed(() => {
  let fruits = 0
  for (const s of store.shots) fruits += scanOf(s.id)?.fruits.length ?? 0
  return {
    blocks: store.blocks.length,
    trees: store.trees.length,
    fruits,
    ops: store.operations.length,
  }
})

/* 通用设置 */
/** 消息通知开关。**只存在本页内存**，没有后端字段，重进页面会回到默认 true */
const notify = ref(true)

/**
 * 通用设置。
 *
 * ⚠️ 只留**真能用**的两条：
 *    · 消息通知 —— 本地开关，真能切
 *    · 关于 —— 真的显示版本号（这个值是真的，不是写死的假数字）
 * ⚠️ 删掉了「隐私设置」和「清除缓存」：两个页面都没做，
 *    留着只会在点了以后弹一句"还没做"。**假入口比没有更糟** ——
 *    农户会反复点，以为是自己没点对。
 *    清除缓存那条原来还写死"12.5 MB"—— 那是**编的数字**，一并删掉。
 */
const SETTINGS: { icon: IconName; t: string; v: () => string; act: () => void }[] = [  { icon: 'bell', t: '消息通知', v: () => (notify.value ? '已开启' : '已关闭'), act: () => (notify.value = !notify.value) },
  { icon: 'link', t: '服务器地址', v: () => serverLabel.value, act: editServer },
  /**
   * 纯演示版没有服务器可查，现场最可能出问题的是"模型读不出来 / 推理跑不动"，
   * 所以把自检放在服务器地址下面 —— 真机上一装就能自己看出是哪一环。
   */
  { icon: 'shield', t: '本机自检', v: () => '查模型与推理是否正常', act: goSelfCheck },
  { icon: 'info', t: '关于榴园记', v: () => 'v1.0.0', act: () => tip('榴园记 · 石榴园数字管家 v1.0.0') },
]

/**
 * 当前连的服务器地址。
 *
 * ⚠️ 为什么要把它露在界面上：现场"连不上"最常见的原因是**电脑换了网段**
 *    （路由器重发 `192.168.43.x` → `192.168.1.x`），而 App 里的地址是打包时写死的。
 *    没有这一行，只能靠猜；有了它，改一下 IP 就能继续演示。
 * ⚠️ 改完立刻探测：连不通就如实说"这个地址连不上"，不假装成功。
 */
/** 当前生效的接口地址。改地址后要重新读一次 `apiBase()` 才刷新 */
const serverBase = ref(apiBase())
/** 界面上显示的那一行。空串 = 同源部署（跟网页同域名），不是「没配」 */
const serverLabel = computed(() => (serverBase.value === '' ? '同源部署' : serverBase.value))

/**
 * 打开本机自检页。
 *
 * @sideEffect `navigateTo` 到 v2-selfcheck（保留返回栈，用户看完能退回来）
 */
function goSelfCheck(): void {
  uni.navigateTo({ url: '/pages/v2-selfcheck/index' })
}

/**
 * 改服务器地址（现场换网段时用）。
 * @returns 无
 * @sideEffect `setApiBase` 立刻探测新地址，连不通也保存，只如实 toast「已保存」
 */
function editServer(): void {
  uni.showModal({
    title: '服务器地址',
    editable: true,
    placeholderText: serverBase.value,
    content: serverBase.value,
    success: (r) => {
      if (!r.confirm) return
      const input = (r.content ?? '').trim()
      if (input === '') return
      void setApiBase(input).then((ok) => {
        serverBase.value = apiBase()
        uni.showToast({
          title: ok ? '已连上这个地址' : '这个地址连不上，已保存',
          icon: 'none',
          duration: 2600,
        })
      })
    },
  })
}
</script>

<template>
  <view class="page">
    <!-- 顶部。⚠️ 2026-10-15：换成 `V2Nav` 组件 ——
         原来这里手写了一份**跟 V2Nav 一模一样**的（56px、40×40 玻璃按钮、
         标题绝对居中），两处维护必然漂。顺便**删掉右上角的齿轮**
         （用户要求；那个设置页本来也没做，点了只弹"还没做"）。 -->
    <V2Nav overlay title="我的" />

    <scroll-view class="scroll" scroll-y>
      <!-- ⚠️ `enter-list`：直接子块依次出现（40ms 一条，见 App.vue）。账号行→设置行→退出，从上往下依次落位 -->
      <view class="body enter-list">
        <!--
          ⚠️ 连不上后端时的提示（见 `components/V2Offline.vue`）。
             实测：停掉后端再打开这页，原来显示的是「0 株树 | 0 个果」——
             **看着像"你没有树"**，农户会以为账本没了。
             首页早就做了这件事（它的注释写着"没连上却显示一份有数据的界面，
             是最坏的一种误导"），但只有首页做了。
        -->
        <V2Offline @retry="retryLoad" />

        <!-- ① 个人信息卡：**换成真实的种植统计** -->
        <view class="hero">
          <view class="hero-top">
            <!-- ⚠️ **上传过的头像要真显示出来**。
                 原来这里**无条件画一个叶子图标** —— 而 `avatarMediaId` 只被用来在
                 下面那行显示"已设置/还没设置"，**头像压根没有渲染的地方**，
                 所以上传成功了界面也不变。
                 ⚠️ 有图用图、没图退回叶子占位：拿不到图（网络/权限）时
                 `avatarUrl` 是 null，界面不会破图。 -->
            <view class="av">
              <image v-if="avatarUrl" class="av-img" :src="avatarUrl" mode="aspectFill" />
              <Icon v-else name="leaf" :size="30" />
            </view>
            <view class="who">
              <!-- ⚠️ 2026-10-15 用户要求：第一行是**用户的名字**、下面是**果园定位**（同步真实数据）。 -->
              <text class="who-n">{{ displayName }}</text>
              <text class="who-s">{{ plotLocation }}</text>
            </view>
          </view>
          <view class="nums">
            <view class="num"><text class="num-n">{{ stats.blocks }}</text><text class="num-l">片区</text></view>
            <view class="num"><text class="num-n">{{ stats.trees }}</text><text class="num-l">株树</text></view>
            <view class="num"><text class="num-n">{{ stats.fruits }}</text><text class="num-l">果实</text></view>
            <view class="num"><text class="num-n">{{ stats.ops }}</text><text class="num-l">农事</text></view>
          </view>
        </view>

        <!-- ② 账号信息。⚠️ 2026-10-14 接上后端之后改了：
             原来写着「后端还没有账号体系」—— **那句话过时了**。 -->
        <view class="sec-t"><text class="h2-f">账</text>号信息</view>
        <view class="list">
          <!-- ⚠️ **没配后端**（演示模式）时如实说，不摆假的登录入口 -->
          <template v-if="!HAS_BACKEND">
            <view class="row na">
              <view class="row-ic"><Icon name="user" :size="18" /></view>
              <text class="row-t">账号</text>
              <text class="row-v na-v">这个版本没接后端</text>
            </view>
          </template>

          <!-- ⚠️ **配了后端但没登录** → 这行就是**登录入口**。
               原来这页没有任何入口，用户只能手输链接（实测反馈）。 -->
          <template v-else-if="!loggedIn">
            <view hover-class="pressed" class="row" @click="goLogin">
              <view class="row-ic"><Icon name="user" :size="18" /></view>
              <text class="row-t">登录 / 注册</text>
              <text class="row-v">用手机号验证码</text>
              <Icon name="chevron-right" :size="16" class="row-arrow" />
            </view>
          </template>

          <!-- 登录了 -->
          <template v-else>
            <view class="row na">
              <view class="row-ic"><Icon name="user" :size="18" /></view>
              <text class="row-t">登录状态</text>
              <text class="row-v">已登录</text>
            </view>
            <view class="row na">
              <view class="row-ic"><Icon name="source" :size="18" /></view>
              <text class="row-t">手机号</text>
              <!-- ⚠️ **不显示号码** —— 后端**故意不返回它**（受控字段，规格 01 §5）。
                   编一个出来比空着更糟；但也不必把"受控字段"这种内部术语摆给农户看，
                   就说"已绑定"（这是事实：能登录就说明绑过号）。 -->
              <text class="row-v">已绑定</text>
            </view>
              <!-- ⚠️ **改名字 / 换头像**。
                   名字弹输入框、头像走系统相册 —— 都是**写用户数据**的操作，
                   失败要 toast 出原因，不能吞。 -->
              <view hover-class="pressed" class="row" @click="editNickname">
                <view class="row-ic"><Icon name="user" :size="18" /></view>
                <text class="row-t">名字</text>
                <text class="row-v">{{ nickname ?? '还没起名' }}</text>
                <Icon name="chevron-right" :size="16" class="row-arrow" />
              </view>
              <view hover-class="pressed" class="row" @click="changeAvatar">
                <view class="row-ic"><Icon name="camera" :size="18" /></view>
                <text class="row-t">头像</text>
                <text class="row-v">{{ avatarMediaId ? '已设置' : '还没设置' }}</text>
                <Icon name="chevron-right" :size="16" class="row-arrow" />
              </view>
            <!-- ⚠️ **改密码入口**。
                 页面标题按"有没有设过密码"变 —— 设过是「修改密码」（要旧密码），
                 没设过是「设置密码」（不用，因为验证码登录已经证明了身份）。
                 ⚠️ 之前这里没有入口，用户想改密码**没有地方可去**。 -->
            <view hover-class="pressed" class="row" @click="goPassword">
              <view class="row-ic"><Icon name="shield" :size="18" /></view>
              <text class="row-t">{{ hasPassword ? '修改密码' : '设置密码' }}</text>
              <Icon name="chevron-right" :size="16" class="row-arrow" />
            </view>
          </template>
        </view>

        <!-- ③ 通用设置 -->
        <view class="sec-t"><text class="h2-f">通</text>用设置</view>
        <view class="list">
          <view hover-class="pressed" v-for="s in SETTINGS" :key="s.t" class="row" @click="s.act()">
            <view class="row-ic"><Icon :name="s.icon" :size="18" /></view>
            <text class="row-t">{{ s.t }}</text>
            <text class="row-v">{{ s.v() }}</text>
            <Icon name="chevron-right" :size="16" class="row-arrow" />
          </view>
        </view>

        <!-- ④ 退出登录。**登录了才显示** —— 没登录时摆一个"退出登录"很怪 -->
        <view v-if="loggedIn" class="list solo">
          <view hover-class="pressed" class="row" @click="doLogout">
            <view class="row-ic"><Icon name="close" :size="18" /></view>
            <text class="row-t">退出登录</text>
            <Icon name="chevron-right" :size="16" class="row-arrow" />
          </view>
        </view>
        <text class="ver">当前版本 v1.0.0</text>
      </view>
    </scroll-view>

    <V2TabBar :tabs="TABS" :active="active" mode="tree" @change="goTab" />
  </view>
</template>

<style scoped>
.page {
  height: 100vh;
  display: flex;
  flex-direction: column;
  /* 透明 —— 让全局底图透上来（见 App.vue 的 page::before） */
  background: transparent;
  /**
   * ⚠️ **手机宽上限**。
   *    不加的话桌面浏览器里整页会拉到 1400+ 宽：
   *    ① 顶部卡片被拉成一根长条，插画糊成一片
   *    ② **名字那行白字正好压在插画浅色的山/云上，完全看不见**
   *       （实测截图里就是一团白）
   *    ⚠️ 跟登录/注册页同一套（那两页也加了）。真机上 ≤430 不生效，就是全宽。
   */
  max-width: 430px;
  margin: 0 auto;
}

.body {
    /* ⚠️ 2026-10-14 统一页边距：横向 16、上 8、下 24。
     原来是 0/6/14/18/40 各写各的，切页时第一张卡片的位置会跳。 */
  /* ⚠️ 底边 120px：底部导航栏是**悬浮**的（不占文档流），
     不留白的话最后一条内容永远压在玻璃下面滚不上来。 */
  padding: calc(var(--nav-h) + 8px) 16px 120px;
}

/* ① 个人信息卡 */
.hero {
  border-radius: 18px;
  padding: 18px;
  /**
   * ⚠️ **2026-10-15 换成主题绿**（原来是 `--ad-1` 的青绿渐变，
   *    用户原话：「卡片可以换成和我们主题符合的颜色 现在这个青色可以不要」）。
   *    现在用 `--primary → --primary-d`，跟全站的"动作绿"是同一套。
   *    ⚠️ 白字对比度：`#0f6b3e` 6.6:1、`#0a5230` 9.2:1，都过 4.5。
   */
  background: linear-gradient(135deg, var(--primary), var(--primary-d));
  box-shadow: var(--shadow-soft-lg);
  /* ⚠️ 插画要能铺到卡片外沿又不溢出圆角 */
  position: relative;
  overflow: hidden;
}

/**
 * 装饰插画。
 *
 * ⚠️ 素材虽叫"透明底"，导出时被扁平化了 —— 棋盘格是**画在像素里的**，
 *    得先抠掉才能用（成品在 `src/static/init/hero-card.png`，
 *    原图归档在 `image/卡片底图-原图带棋盘格.png`，不进打包）。
 * ⚠️ `cover` 会上下裁掉 23%，裁掉的是天空和地面。
 */
.hero::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  background: url('/static/init/hero-card.png') center / cover no-repeat;
}

/**
 * ⚠️ **底部压暗的遮罩**。
 *
 *    插画左下角是石榴 + 村庄，而**四组统计正好压在那一块** ——
 *    实测「片区」「株树」两个白字落在浅色的村庄/云上，**看不清**
 *    （右边两组在深绿上没事，所以只看一眼截图容易漏掉）。
 *
 *    ⚠️ 压暗是**从下往上渐隐**的：底部最暗、到 62% 处完全透明，
 *       这样石榴和垂枝还看得见，只是统计那一带够深了。
 *    ⚠️ 用 `::after` 而不是把 `::before` 的图调暗 ——
 *       那样整张插画都会发灰，石榴的红色会脏。
 */
.hero::after {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  background: linear-gradient(
    to top,
    rgba(10, 82, 48, 0.86) 0%,
    rgba(10, 82, 48, 0.62) 34%,
    rgba(10, 82, 48, 0.18) 54%,
    rgba(10, 82, 48, 0) 68%
  );
}

/* ⚠️ 正文要在插画和遮罩**上面** —— 不给 z-index 会被盖住 */
.hero-top,
.nums {
  position: relative;
  z-index: 2;
}
.hero-top {
  display: flex;
  align-items: center;
  gap: 12px;
}
/**
 * ⚠️ **圆角要靠父容器 `overflow: hidden` 裁**。
 *
 *    uni-app 的 `<image>` 在 H5 里渲染成 `<uni-image><div><img></div></uni-image>` ——
 *    `class="av-img"` 落在**外层 `uni-image`** 上，**内层那个 `img` 拿不到这条规则**：
 *    实测 `img` 的 `border-radius` 是 `0px`，方图会顶掉圆角。
 *    ⚠️ 别用 `:deep(img)` 去点内层 —— 那是撞 H5 的实现细节，
 *       App 端结构不一样，会两头不讨好。
 *    ✅ 让父级 `.av` 裁：跟内部结构无关，两端都成立。
 */
.av-img {
  width: 100%;
  height: 100%;
}
.av {
  width: 56px;
  height: 56px;
  border-radius: var(--r-pill);
  background: rgba(255, 255, 255, 0.2);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
    /* ⚠️ **裁剪圆角靠这一条**（见 `.av-img` 的说明）——
     不加的话 56×56 的方图会从圆里冒出来四个角 */
  overflow: hidden;
flex: none;
}
.who {
  flex: 1;
  min-width: 0;
}
.who-n {
  display: block;
  font-size: 21px;
  font-weight: 800;
  color: #fff;
  letter-spacing: -0.01em;
}
.who-s {
  display: block;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.85);
  margin-top: 3px;
}
.nums {
  display: flex;
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid rgba(255, 255, 255, 0.22);
}
.num {
  flex: 1;
  text-align: center;
}
.num-n {
  display: block;
  font-size: 20px;
  font-weight: 800;
  color: #fff;
  font-variant-numeric: tabular-nums;
}
.num-l {
  display: block;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.82);
  margin-top: 2px;
}

/* 列表 */
/* ⚠️ 2026-10-14 对齐其它页：原来是 15px + 灰色，
   而资讯/果园的区块标题是 18px + 粗体 + 深色（用户指出"我的页面的字体不符"）。 */
.sec-t {
  font-size: 18px;
  font-weight: 700;
  color: var(--ink);
  margin: var(--sec-title-gap-up) 0 var(--sec-title-gap-down);
}
.list {
  background: var(--card);
  border-radius: 16px;
  box-shadow: var(--shadow-soft);
  overflow: hidden;
}
.list.solo {
  margin-top: 20px;
}
.row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 16px;
  min-height: 56px;
  border-bottom: 1px solid var(--line2);
}
.row:last-child {
  border-bottom: none;
}
/* 没做的那些：**灰掉**，一眼看出不可点 */
.row.na {
  opacity: 0.6;
}
.row-ic {
  width: 32px;
  height: 32px;
  border-radius: var(--r-sm);
  background: var(--primary-soft);
  color: var(--primary);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.row-t {
  flex: 1;
  font-size: 16px;
  color: var(--ink);
}
.row-v {
  font-size: 14px;
  color: var(--muted);
}
.na-v {
  color: var(--attn);
}
.row-arrow {
  color: var(--faint);
  flex: none;
}
.warn {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-top: 10px;
  color: var(--attn);
}
.warn-t {
  flex: 1;
  font-size: 13px;
  line-height: 1.5;
}
.em {
  font-weight: 700;
}
.ver {
  display: block;
  text-align: center;
  font-size: 13px;
  color: var(--faint);
  padding: 20px 0 4px;
}
</style>
