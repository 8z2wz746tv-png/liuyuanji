<script setup lang="ts">
/**
 * 首页。
 *
 * ⚠️ 内容是原型里的静态示例数据（苹果/梨/橘的价格那些），跟本地石榴没关系；
 *    每块标了 `TODO 数据源`，接真数据时按标记找。
 *    ⚠️ 上面这句已经过时：示例数据早删了，现在的来源见下面两行。
 * ⚠️ 不用 emoji，图标走 `icons.ts`（AGENTS.md 的规矩）。
 * 数据来源：内容走 `store.kb`（后台签名包），观测/天气走 `store`，加载态走 `loadState`。
 * 往哪出：四个功能砖 navigateTo 出去；底部菜单栏 reLaunch 到另三个主页面。
 */
import {computed, onMounted, onUnmounted, ref} from 'vue'

import { APP_NAME } from '@/domain/brand'
import Icon from '@/components/Icon.vue'
import V2LoadState from '@/components/V2LoadState.vue'
import V2TabBar from '@/components/V2TabBar.vue'
import TodayAlert, { type AlertItem, type AlertLevel } from '@/components/TodayAlert.vue'
import { weatherRisks } from '@/domain/rules'
import { coverOf } from '@/domain/covers'
import ZonePicker from '@/components/ZonePicker.vue'
import { store, setCurrentBlock, conditions, refreshWeather, refreshKb, weatherReason, weatherLoading, lastObservation, farmLastObservation } from '@/store'
import type { StageId } from '@/domain/stages'
import { weatherKind, WEATHER_KIND_NAME, round1 } from '@/domain/weather'
import { weatherReasonText } from '@/services/weather'
import { loadState } from '@/store/backend'
import { refreshAndReload } from '@/store/session'

/** 顶部：主要功能四砖（TODO 数据源：接我们自己的路由） */
/**
 * 四个功能砖的渐变色。
 *
 * ⚠️ 果园绿是唯一主操作色，石榴红只作品牌识别，丰收金只作提醒 ——
 *    不让红绿黄同时大面积出现，所以四个里三个是绿系。
 * ⚠️ 亮端按"白图标对比度 ≥3:1"选过：丰收金原值 #F3B75D 只有 1.79，
 *    压到 #A67C1A（3.80）才用。
 */
/**
 * 四个功能砖。
 *
 * ⚠️ 必须"浅色底 + 彩色图标"：`bug` 和 `w-partly` 是**两色**图标，
 *    当 CSS mask 用只认 alpha，两色会糊成一块；用 `<image>` 放彩色版才保住层次。
 */
/* ── 天气卡（读 store 里那一份，不自己拉） ── */
const wxKind = computed(() => weatherKind(conditions.value.weather?.weatherCode ?? null))

/**
 * 图标名。
 * ⚠️ `unknown` **没有对应图标**，给 `cloud-off`（名单里有）——
 *    别拿 `w-clear` 顶上，那是"替上游编结论"。
 */
const wxIcon = computed(() => (wxKind.value === 'unknown' ? 'cloud-off' : `w-${wxKind.value}`))

const wxTitle = computed(() => {
  // ⚠️ 正在拿的时候**不要显示"天气未知"** —— 那是在说"拿不到"，
  //    而实际情况是"还没拿到"。两件事，下一步动作也不一样（等 / 查网络）。
  if (weatherLoading.value && conditions.value.weather === null) return '正在获取天气…'
  /**
   * ⚠️ 拿不到时标题直接说"点一下重试"：卡片现在可以点，
   *    但用户不会去点一个看起来只是"显示状态"的卡片。
   */
  if (conditions.value.weather === null) return '天气没拿到，点一下重试'
  return wxKind.value === 'unknown' ? '天气未知' : `今日天气 · ${WEATHER_KIND_NAME[wxKind.value]}`
})

/**
 * 副标题。
 * ⚠️ 原来写的是「适宜农事活动 · 湿度 65%」—— **湿度上游根本没有**，那句话是编的。
 *    现在只说**拿得到的东西**；拿不到就说原因。
 */
const wxSub = computed(() => {
  const w = conditions.value.weather
  if (w === null) return weatherReasonText(weatherReason.value)
  if (w.rain24hMm === null) return '未来 24 小时降水没拿到'
  // ⚠️ 走 `round1`（domain 里的唯一出处）—— 上面那行已经挡掉了 null。
  //    屏幕上是「4.399999999999995 毫米」这种，看着就像程序坏了，农户会不信这个数。
  return `未来 24 小时降水 ${round1(w.rain24hMm)} 毫米`
})

/** 大卡上现在多少度。拿不到是 null（模板按 null 走另一条分支），不写 0 */
const wxNow = computed(() => {
  const t = conditions.value.weather?.tempNowC
  return t === null || t === undefined ? null : Math.round(t)
})

/** 今日最高 / 最低。⚠️ 缺任一项就给"没拿到"，**不拿一个数凑一对** */
const wxRange = computed(() => {
  const d = conditions.value.weather?.daily?.[0]
  if (!d || d.maxC === null || d.minC === null) return '没拿到'
  return `${Math.round(d.maxC)}° / ${Math.round(d.minC)}°`
})

/**
 * 四个功能砖。
 * @field t 砖上的字；`svg` 是 `static/` 下的图标文件名；`bg` 是浅色底；`to` 点进去的页面
 * ⚠️ `to` 里的 `?mode=` 决定浏览页看生长期还是病虫害，浏览页靠它定标题和统计口径。
 */
const FUNCS: { t: string; svg: string; bg: string; to: string }[] = [
  // ⚠️ 不是"新建果园"：一个账号只有一个园子（注册时自动建的）。
  //    点进去做的是"改园子信息 + 加片区"，叫「新建果园」会让人以为能再建一个。
  { t: '果园与片区', svg: 'tree', bg: 'var(--primary-soft)', to: '/pages/v2-garden/index' },
  { t: '生长期', svg: 'leaf', bg: 'var(--sage-soft)', to: '/pages/v2-browse/index?mode=tree' },
  { t: '病虫害', svg: 'bug', bg: 'var(--garnet-s)', to: '/pages/v2-browse/index?mode=close' },
  { t: '天气', svg: 'w-partly', bg: 'var(--accent-soft)', to: '/pages/v2-weather/index' },
]

/**
 * 下面的政策、资讯、行情**都来自后台签名的包**（`store.kb.*`），
 * 不再是写死在页面里的示例数据。
 *
 * ⚠️ 以前这里有 `POLICIES`（3 条编的政策）和 `PRICES`（5 条编的价格，
 *    品种还是红富士/皇冠梨 —— 跟石榴无关），页面上只能标「示例」。
 *    那种数据比没有更糟：农户会照着假政策去办事。
 * ⚠️ **没发过就是空**，界面如实说"暂时没有"，不拿示例顶上。
 */

/**
 * 底部菜单栏。图标用**本地 SVG 文件**（`src/static/tab/`，Phosphor MIT），
 * 不走 `Icon` 组件 —— 见 `V2TabBar` 里那段注释。
 */
const TABS: { t: string; key: string; to: string }[] = [
  { t: '首页', key: 'home', to: '/pages/v2-home/index' },
  { t: '果园', key: 'orchard', to: '/pages/v2-orchard/index' },
  { t: '资讯', key: 'market', to: '/pages/v2-news/index' },
  { t: '我的', key: 'mine', to: '/pages/v2-mine/index' },
]

/**
 * 切页签。
 * ⚠️ 之前 `@change` 只改了本地 `active`，**点了根本不跳** —— 用户反馈"跳不到果园"。
 * ⚠️ 用 `reLaunch` 不用 `navigateTo`：这四个是平级主页面，
 *    navigateTo 会把它们堆成栈，点几次就得按几次返回。
 */
/**
 * 数据是不是"能显示"的状态。
 *
 * ⚠️ 只有 `ready` 才显示下面的内容 ——
 *    加载中 / 出错 / 空 三种情况都**不能**显示那些区块。
 *    （原因见模板里那段注释：出错时显示一份有数据的界面是最坏的误导）
 */
const isReady = computed(() => loadState.value.kind === 'ready')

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

/** 底部菜单栏高亮格。首页固定 0 */
const active = ref(0)

/**
 * 资讯轮播。
 * ⚠️ 文章数据来自 `@/domain/news`，**跟下面「农事资讯」列表同一份** ——
 *    两处各写一份的话，改了标题只有一边变。
 */
/** 右上角片区切换。
 *  `curBlock` 已删：显示哪个片区的名字现在由 `ZonePicker` 自己从 `blocks` 里找。
 *  关菜单也归组件管 —— 这里只负责改数据（原来那句 `pickOn.value = false` 搬到组件里了，
 *  因为调用方可能"选中的就是当前片区"，那是空操作，不会去关菜单）。 */
const pickOn = ref(false)
/**
 * 换当前片区（`ZonePicker` 的 `change` 事件）。
 * @param id 目标片区 id，来自 `store.blocks`
 * @sideEffect 调 `setCurrentBlock`：换片区会顺带清掉不属于新片区的当前树
 */
function pickBlock(id: string) {
  setCurrentBlock(id)
}

/**
 * 后台发过来的内容。
 *
 * ⚠️ **四段都来自签名包**（`store.kb`）：资讯、政策、行情、区域预警。
 *    包是签名过的，手机验签通过才收（见 domain/kbVerify.ts）——
 *    这也是"农户看到的到底是官方发的还是谁改的"唯一的凭据。
 */
/** 签名包里的全部通知（文章 + 政策），下面三个 computed 都从它切 */
const notices = computed(() => store.kb.notices)
const articles = computed(() => notices.value.filter((n) => n.kind === 'article'))
const policies = computed(() => notices.value.filter((n) => n.kind === 'policy'))
const market = computed(() => store.kb.market)

/**
 * 区域预警：站里录的、跟当前期别相关的那些。
 *
 * ⚠️ **期别对不上就不显示**：这条是"膨大期注意裂果"，而在休眠期推给农户
 *    只会让人以为系统坏了。`stages` 为空表示不限期别（站里特意写的那种）。
 * ⚠️ 现在的作用域是片区，期别取最近一次观测 —— 跟建议那套口径一致。
 */
/**
 * 首页提醒用的期别：**当前片区没拍过照时回退到整园最近一次**。
 *
 * ⚠️ 观测是按片区/单株存的，而预警说的是"这片园子现在什么期"。
 *    农户切到一棵没拍过照的树时，原来会变成"期别未知"→ 预警全部消失
 *    （演示时正好踩到：切到「试验田 1」，首页提醒整个不见）。
 * ⚠️ 果园页仍用严格按作用域的 `lastObservation`，那里不能跨片区。
 */
const stageNow = computed<StageId | null>(() => {
  const own = lastObservation.value
  if (own !== null) return own.stage
  return farmLastObservation.value?.stage ?? null
})
const alerts = computed(() =>
  store.kb.observations.filter(
    (o) => o.stages.length === 0 || (stageNow.value !== null && o.stages.includes(stageNow.value))
  )
)
/** 预警等级的中文说法。后端/包里给的是 low/medium/high 英文词 */
const LEVEL_TXT: Record<string, string> = { low: '偏轻', medium: '中等', high: '偏重' }

/**
 * 今日提醒：把**产区预警**和**裂果风险**合成一条（用户要求"合并成一条今日提醒"）。
 *
 * ⚠️ `unknown`（缺数据判断不了）**不进这条** —— 用户明确说不谈 unknown。
 *    它仍然显示在果园页/结果页的原地，那里能说清"缺什么"，首页不打扰。
 * ⚠️ 等级取最高的那条：有一条 high 就是 high。
 * ⚠️ `detail` 直接用规则引擎的原话，这里不改写 —— 改写就是在替规则下结论。
 * @returns `{ items, level, autoKey }`：`items` 最多 5 条（高的在前），
 *   `level` 取其中最高的一条，`autoKey` 是「日期 + 内容指纹」，内容变了当天可再弹一次
 */
const todayAlert = computed<{ items: AlertItem[]; level: AlertLevel; autoKey: string | null }>(() => {
  const items: AlertItem[] = []
  let level: AlertLevel | null = null

  for (const o of alerts.value) {
    if (o.level !== 'high' && o.level !== 'medium') continue
    items.push({
      title: `${o.subject} ${LEVEL_TXT[o.level] ?? o.level}`,
      detail: o.detail ?? '',
      level: o.level,
      source: 'station',
    })
    if (o.level === 'high') level = 'high'
    else if (level === null) level = 'medium'
  }

  const st = stageNow.value
  if (st !== null) {
    for (const r of weatherRisks(st, conditions.value, Date.now())) {
      if (r.level !== 'high' && r.level !== 'medium') continue
      items.push({
        title: `${r.name} ${r.level === 'high' ? '高' : '中'}`,
        detail: r.reasons.join('；'),
        level: r.level,
        source: 'rule',
      })
      if (r.level === 'high') level = 'high'
      else if (level === null) level = 'medium'
    }
  }

  if (items.length === 0 || level === null) return { items: [], level: 'medium', autoKey: null }

  /**
   * 最多列 5 条（高的在前）。八条风险同屏会把按钮顶出去，
   * 而农户真正要的是"最要紧的那几件"，不是全量清单。
   */
  const shown = items
    .slice()
    .sort((a, b) => Number(b.level === 'high') - Number(a.level === 'high'))
    .slice(0, 5)

  // 去重键：日期 + 内容指纹。内容变了（比如中升高）允许当天再弹一次
  const d = new Date()
  const day = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  const fp = shown.map((i) => i.title + i.detail).join('|')
  return { items: shown, level, autoKey: `${day}.${fp}` }
})

/** 资讯轮播的当前下标 */
const newsIdx = ref(0)
let newsTimer: ReturnType<typeof setInterval> | null = null
// 取什么：天气（`refreshWeather`，5 分钟节流）+ 知识库签名包（`refreshKb`，60 秒节流）。
// 失败：两个都不抛也不阻塞渲染，原因各自写进 store，界面按三态/showdown 显示。
onMounted(() => {
  newsTimer = setInterval(() => {
    // ⚠️ 一条资讯都没有时不能取模：`x % 0` 是 NaN，轮播会卡在空白上
    if (articles.value.length === 0) return
    newsIdx.value = (newsIdx.value + 1) % articles.value.length
  }, 4200)
  /**
   * ⚠️ 必须走 `refreshWeather()`（store 层）：它 5 分钟内不重复请求，
   *    而且跟天气页**共用同一份** `store.realWeather` —— 两页各拉一次
   *    可能同时显示两个不同的天气。
   * ⚠️ 不 await：拿不到天气不该拖住首页渲染。
   */
  void refreshWeather()
  /**
   * ⚠️ 后台发布了新版，农户**不重启 App 也要能看到**。
   *    原来只在 `onLaunch` 查一次包：发了新版，正在用的手机一直停在旧包上
   *    （用户反馈"后台更新了，App 里没有"）。这里进首页补查一次；
   *    60 秒节流在 store 里，不会把接口打爆。
   */
  void refreshKb()
})

/** 跳资讯页 / 我的页（底部 tab 那两个） */
/**
 * 去资讯页（底部 tab 那格）。
 * @sideEffect reLaunch，跟菜单栏同一条路
 */
function goNews() {
  uni.reLaunch({ url: '/pages/v2-news/index' })
}
onUnmounted(() => {
  if (newsTimer) clearInterval(newsTimer)
})

/** 进文章页。轮播和下面列表都走这里 */
/**
 * 进文章页。**轮播和下面「农事资讯」列表都走这里**，所以点哪张进的都是同一篇。
 * @param id 文章 id，来自签名包 `store.kb.notices` 的 `id`
 * @sideEffect navigateTo `/pages/v2-article/index?id=...`
 */
function openArticle(id: string) {
  uni.navigateTo({ url: `/pages/v2-article/index?id=${id}` })
}

/**
 * 打开功能砖指向的页面。
 * @param url 页面路径，来自 `FUNCS[].to`（可带 `?mode=`）
 */
function go(url: string) {
  uni.navigateTo({ url })
}

/**
 * 重试。
 *
 * ⚠️ **这是"连不上后端"时唯一的出路** —— 没有它用户只能杀掉 App 重开。
 *    ⚠️ 它**不是"重新登录"**：登录态还在，只是刚才那次请求失败了。
 */
/**
 * 重试加载（`V2LoadState` 的 `retry` 事件）。
 * @returns 无
 * @sideEffect 调 `refreshAndReload` 重拉整份后端数据；失败 toast 出原因，不静默
 */
async function retryLoad(): Promise<void> {
  const r = await refreshAndReload()
  if (!r.ok) uni.showToast({ title: r.message, icon: 'none' })
}
</script>

<template>
  <view class="page">
    <!-- ⚠️ 2026-10-14 页眉**搬到 scroll-view 外面**：
         原来它在滚动区里，整页往下滑时页眉跟着跑（用户指出"没有遮挡"）。 -->
    <view class="top">
          <!-- ⚠️ 2026-10-14 换成 App 正式 logo（image/logo_alpha.PNG）。
           原来是 icons.ts 里的 `leaf` 单色图标（绿底白叶子）。
           现在这张是**彩色**的（石榴 + 叶子 + 日出 + 田垄），
           所以底色从 --primary 改成白，不然彩色压绿底会脏。 -->
          <image class="avatar" src="/static/logo.png" mode="aspectFit" />
          <view class="greet">
            <text class="greet-s">欢迎回来</text>
            <text class="greet-t">{{ APP_NAME }}</text>
          </view>
          <!-- ⚠️ 2026-10-14 用户要求：右上角铃铛**换成片区切换**。
               ⚠️ 2026-10-15 抽成共用件 `ZonePicker`（原来首页和果园各写一份，
                  浏览器实测出 4 处差异：背景 0.38/0.62、字色、字号 18/15、gap 3/4）。
               组件把「触发器 + 下拉」渲染在一起，放在 `.top` 里 ——
               `.top` 是本页唯一的定位祖先，所以下拉的 `top` 就是真的 6px。
               原来下拉挂在 `.body` 下（基准比页眉低 56px），硬写成 6 来凑出 62 的观感；
               现在基准对了，那个补偿值不再需要。 -->
          <ZonePicker
            v-model:open="pickOn"
            :blocks="store.blocks"
            :current-id="store.currentBlockId"
            @change="pickBlock"
          />
        </view>

    <scroll-view class="scroll" scroll-y>
      <view class="body">
        <!-- ⚠️ **三态优先**：加载中 / 出错 / 空 的时候**不显示下面那些区块**。
             原来是无条件显示 —— 接了后端之后，
             "没连上"却显示一份有数据的界面，是**最坏的一种误导**：
             农户会以为账本还在，开始在里面记东西，而那些记录根本没进后端。 -->
        <V2LoadState
          v-if="loadState.value.kind === 'loading'"
          kind="empty"
          empty-title="正在读取…"
          empty-hint=""
        />
        <V2LoadState
          v-else-if="loadState.value.kind === 'error'"
          kind="error"
          :message="loadState.value.message"
          :hint="loadState.value.hint"
          @retry="retryLoad"
        />
        <V2LoadState
          v-else-if="loadState.value.kind === 'empty'"
          kind="empty"
          empty-title="还没记过东西"
          empty-hint="去「果园」页记第一笔农事，这里就会有内容了"
        />
        <!-- ⚠️ **这里用 `v-if="isReady"` 而不是 `<template v-else>`**。
             原因是实测踩到的：`v-else` 要求**紧跟**前一个兄弟节点，
             我原来在它和前面那个组件之间放了空行 + 注释，
             结果 Vue 的模板解析**提前结束**了 ——
             后面所有东西（包括底部的 V2TabBar）都不被解析，
             vue-tsc 于是报 `V2TabBar`/`goTab`/`active` 未使用。
             症状很误导：报的是"变量没用"，真因是"模板断了"。 -->
        <!--
          ⚠️ `enter-list` 让**直接子块依次出现**（40ms 一条，见 App.vue）。
             首页的目标是"3 秒内知道今天该干嘛"，靠的是**信息出现的节奏**：
             轮播和主要功能先到，政策文件和收购价格晚到 —— 而不是一屏东西同时砸出来。
          ⚠️ 只挂在这一层。再往里的列表（政策条目、价格行）**不再套一层错峰** ——
             两层叠加会变成"一屏都在动"，反而看不清哪个先哪个后。
        -->
        <view v-if="isReady" class="ready-wrap enter-list">

        <!-- ①-0 今日提醒。⚠️ 放在最前面、**占位不悬浮**（用户要求"弹窗不盖住"）：
             它出现时整页往下推，不会盖住下面的资讯轮播。
             ⚠️ 只有加载完（`isReady`）才挂 —— 否则会在空页上弹窗（用户要求"等加载完"） -->
        <TodayAlert
          :items="todayAlert.items"
          :level="todayAlert.level"
          :auto-key="todayAlert.autoKey"
          @action="goTab(1)"
        />

        <!-- ① 顶部导航栏 -->

        <!-- ② 资讯轮播
             用户要的：**文章配图从右往左过渡，到卡片四分之三处基本消失**。
             ⚠️ 渐隐**不用 CSS mask** —— 之前 `.card-art` 用 `mask-composite`
                在浏览器里不生效，插画渲染成硬边矩形。这里改成**渐变覆盖层**。
             轮播和下面「农事资讯」列表读的是**同一份数据**（`articles`），
             所以轮播就是列表的另一个入口（用户要的），点哪张都进同一篇。
             ⚠️ **一条都没发过就整块不显示**：空卡片比没有这一块更像坏了。 -->
        <view v-if="articles.length > 0" hover-class="pressed" class="news" @click="openArticle(articles[newsIdx].id)">
          <view
            v-for="(a, i) in articles"
            :key="a.id"
            class="news-slide"
            :class="{ on: i === newsIdx }"
          >
            <!-- 封面是**打包在 App 里的真照片**（static/covers），不是外链。
                 ⚠️ 标题关键词优先（裂果就配裂果实拍），见 domain/covers.ts -->
            <image class="news-art" :src="coverOf(a.tag, a.title).file" mode="aspectFill" />
            <view class="news-veil" />
            <view class="news-body">
              <view class="news-badge"><Icon name="leaf" :size="13" /><text>{{ a.tag ?? '农事资讯' }}</text></view>
              <text class="news-t">{{ a.title }}</text>
              <text class="news-s">{{ a.summary }}</text>
              <view class="news-more">
                <text>查看详情</text><Icon name="arrow-right" :size="14" />
              </view>
            </view>
          </view>
          <view class="news-dots">
            <view v-for="(a, i) in articles" :key="a.id" class="dot" :class="{ on: i === newsIdx }" />
          </view>
        </view>

        <!-- ③ 主要功能。⚠️ 2026-10-15：包进 `.head`（用户指出首页标题和模块的间距
             跟别的节不一样、太紧凑）—— 原来它是**裸的 `.h2`**，而 `.h2` 自己
             **没有 margin**，于是这个标题上边紧贴轮播卡（间距 0）。
             其他三节（农事资讯/地方政策/收购价格）都包在 `.head` 里
             （`margin: 11px 0 5px`）—— 同一页里两种口径。
             包进去之后四节的间距就是**同一个来源**了。 -->
        <view class="head">
          <text class="h2"><text class="h2-f">主</text>要功能</text>
        </view>
        <view class="funcs">
          <view v-for="f in FUNCS" :key="f.t" class="func" hover-class="pressed" :hover-start-time="0" :hover-stay-time="120" @click="go(f.to)">
            <!-- ⚠️ 用 <image> 放**彩色** SVG，不用 mask（bug / w-partly 是两色，mask 会糊） -->
            <view class="func-ic" :style="{ background: f.bg }">
              <image class="func-img" :src="`/static/icons/${f.svg}.svg`" mode="aspectFit" />
            </view>
            <text class="func-t">{{ f.t }}</text>
          </view>
        </view>

        <!--
          ④ 天气卡片

          ⚠️ 不许写死：曾经这里的文案是模板字面量，跟天气页显示的**互相打架**
             （一个"晴转多云 22°"、一个"阴 18℃"），而首页那个是编的 ——
             农户会照着它决定打不打药。
          ⚠️ 走 store 里同一份天气；拿不到时如实显示原因，温度位给 `—`，不填 0。
          ⚠️ 「湿度」上游根本没有，所以没有这一项。
        -->
        <!-- ⚠️ 点天气卡 = 强制刷新：拿不到时（后端刚恢复/上游超时）得给人一条路，
             否则只能干等 30 秒的重试窗口，或者进天气页 -->
        <view class="wx" hover-class="pressed" @click="refreshWeather(true)">
          <view class="wx-l">
            <view class="wx-row">
              <Icon :name="wxIcon" :size="22" />
              <text class="wx-t">{{ wxTitle }}</text>
            </view>
            <text class="wx-s">{{ wxSub }}</text>
          </view>
          <view class="wx-r">
            <view class="wx-temp">
              <text class="wx-n">{{ wxNow === null ? '—' : wxNow }}</text>
              <text class="wx-u">°</text>
            </view>
            <text class="wx-rng">{{ wxRange }}</text>
          </view>
        </view>

        <!-- ⑤ 农事资讯 -->
        <view class="head">
          <text class="h2"><text class="h2-f">农</text>事资讯</text>
          <text class="more" @click="goNews">更多</text>
        </view>
        <!-- ⚠️ 跟轮播读**同一份**（`articles`，来自后台签名的包），不是各写一份 -->
        <view v-if="articles.length === 0" class="empty">
          <text>后台还没有发过资讯</text>
        </view>
        <view
          v-for="a in articles.slice(0, 3)"
          :key="a.id"
          class="art"
          hover-class="pressed"
          :hover-start-time="0"
          :hover-stay-time="120"
          @click="openArticle(a.id)"
        >
          <!-- 缩略图 = 跟轮播同一张真照片（static/covers，见 domain/covers.ts） -->
          <image class="art-img" :src="coverOf(a.tag, a.title).file" mode="aspectFill" />
          <view class="art-main">
            <text class="art-t">{{ a.title }}</text>
            <text class="art-s">{{ a.summary }}</text>
            <view class="art-meta">
              <text class="art-tag">{{ a.tag ?? '农事资讯' }}</text>
              <text class="art-time">{{ a.publishedOn }} · {{ a.minutes }} 分钟</text>
            </view>
          </view>
        </view>

        <!-- ⑥ 地方政策文件 -->
        <view class="head">
          <text class="h2"><text class="h2-f">地</text>方政策文件</text>
          <!-- ⚠️ 没有独立的"政策页"：政策本来就发布在签名包的 notices 里，
               资讯页会全部列出来。所以「更多」直接去资讯页，不做假跳转 -->
          <text class="more" @click="goNews">全部</text>
        </view>
        <!-- ⚠️ 以前这里有「这三条是示例」的警告条 —— 那三条是编的。
             现在读后台审过才发的政策，没发过就如实说没有。 -->
        <view v-if="policies.length === 0" class="empty">
          <text>站里还没有发过政策文件</text>
        </view>
        <view v-for="p in policies.slice(0, 3)" :key="p.id" class="pol">
          <view class="pol-main">
            <text class="pol-t">{{ p.title }}</text>
            <text class="pol-s">
              {{ p.source.type === 'institute' ? '主管部门发布' : '来源：' + p.source.ref }} · {{ p.publishedOn }}
            </text>
          </view>
          <Icon name="chevron-right" :size="16" class="pol-arrow" />
        </view>

        <!-- ⑦ 石榴收购行情
             ⚠️ 以前这一块是**编的数字**，品种还是红富士/皇冠梨/砂糖橘，
                跟石榴一点关系都没有（原型留下的）。现在读站里录的行情。
             ⚠️ "没有可比"（只录过一次）显示 `—`，不是 `0%`。 -->
        <view class="head">
          <text class="h2"><text class="h2-f">石</text>榴收购行情</text>
          <!-- ⚠️ 同理：行情表在资讯页，没有单独的"行情详情页" -->
          <text class="more" @click="goNews">全部</text>
        </view>
        <view v-if="market === null" class="empty">
          <text>站里还没有录过行情</text>
        </view>
        <template v-else>
          <view class="tbl">
            <view class="tr th">
              <text class="td n">品种</text>
              <text class="td p">价格</text>
              <text class="td d">相比上次</text>
            </view>
            <view v-for="x in market.items.slice(0, 6)" :key="x.variety + (x.grade ?? '') + x.unit" class="tr">
              <text class="td n">{{ x.variety }}{{ x.grade ? '（' + x.grade + '）' : '' }}</text>
              <text class="td p">{{ x.price }} {{ x.unit }}</text>
              <text
                class="td d"
                :class="x.change === null ? '' : x.change > 0 ? 'up' : 'down'"
              >{{ x.change === null ? '—' : (x.change > 0 ? '+' : '') + x.change }}</text>
            </view>
          </view>
          <text class="src-note">站里 {{ market.asOf }} 录的，来源：{{ market.items[0]?.sourceRef ?? '—' }}</text>
        </template>

      </view>
        </view>
    </scroll-view>

    <!-- ⑧ 底部菜单栏（拍照键在正中） -->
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
}

.scroll {
  flex: 1;
  overflow: hidden;
}

/* ⚠️ 页眉高度用**全局** `--nav-h`（App.vue）——
   原来这里有个私有的 `--home-header-h`，跟 V2Nav 各写一份 56，
   现在 8 个页面也要用同一个值，**一个事实只留一处**。 */
.body {
    /* ⚠️ 2026-10-14 统一页边距：横向 16、上 8、下 24。
     原来是 0/6/14/18/40 各写各的，切页时第一张卡片的位置会跳。 */
  /* ⚠️ 底边 120px：底部导航栏是**悬浮**的（不占文档流），
     不留白的话最后一条内容永远压在玻璃下面滚不上来。 */
  /**
   * ⚠️ **顶边让开页眉**（`--nav-h`）。
   *
   *    这一层的 padding 是**可滚的** —— 往上滚时内容会进入这 56px，
   *    也就是"穿过页眉"。这是毛玻璃有东西可模糊的**前提**。
   *    （`.scroll` 自己的 padding 不可滚，所以那个位置不能放。）
   */
  padding: calc(var(--nav-h) + 8px) 16px 120px;
}

/**
 * ⚠️ 文字/图标要压在玻璃层之上（`::before` 是 `z-index: 0`），
 *    不给会被半透明底盖住、看着发灰。
 * ⚠️ 这个块**不能留空声明体**：选择器后面直接接下一个规则的话，
 *    CSS 会把下一个块当成它的声明体，把 `.top::before` 的规则头吞掉。
 */
.top {
  /**
   * ⚠️ **必须 absolute，不能 relative**。
   *    relative 的话页眉占 56px 的文档流位置，滚动区从它**下面**开始 ——
   *    内容是"滚到页眉下沿就被裁掉"，根本到不了页眉底下，
   *    毛玻璃也就**没有东西可模糊**（这正是当前的效果）。
   */
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: var(--nav-h);
  /* ⚠️ 状态栏那一段用 padding 让开，不是 margin —— 玻璃底要能盖住它 */
  padding: var(--safe-top) 16px 0;
  box-sizing: border-box;
  /**
   * ⚠️ 羽化的 mask **不能加在 `.top` 上**：`mask-image` 会连子元素一起羽化，
   *    标题和 logo 都跟着发虚。只加在 `::before`（那层玻璃）上，文字层永远清晰。
   */
}

.top > image,
.top > .greet {
  position: relative;
  z-index: 1;
}

/**
 * 页眉的玻璃底（铺满整条 56px）。
 *
 * ⚠️ 用 `::before` 而不是直接给 `.top` 设 background：独立一层才能
 *    "背景羽化、文字保持清晰"（直接设在 `.top` 上会把文字一起渐隐）。
 * ⚠️ 模糊 20px 跟底部菜单栏保持一致，不然上下质感会劈叉。
 */
.top::before {
  content: '';
  position: absolute;
  inset: 0;
  /**
   * ⚠️ 不能是 -1：那会让这层跑到父元素背景之后，被后面的滚动区整个盖住，
   *    表现是"没有毛玻璃"。用 0，靠 `.top { z-index: 30 }` 保证页眉压在滚动区上。
   */
  z-index: 0;
  background: rgba(255, 252, 244, 0.38);
  /**
   * ⚠️ **模糊加强到 32px**。
   *
   *    20px 在纯色背景上看不出来 —— 只有内容有**明显边缘**时
   *    （文字、图片）才看得出糊，而实际滚动的是卡片和图标，
   *    20px 糊不掉它们的轮廓。
   *    ⚠️ 32 是折中：再大（40+）会糊成一团色块，
   *       页眉看起来像"一块脏东西"而不是"玻璃"。
   */
  -webkit-backdrop-filter: blur(32px) saturate(1.9);
  backdrop-filter: blur(32px) saturate(1.9);
  /**
   * ⚠️ 羽化只加在这一层：mask 作用在 `::before` 上 = 只让玻璃本身渐隐，
   *    文字/logo 在 `z-index: 1` 的另一层，不受影响。
   * ⚠️ 0%→45% 保持全实，否则整条页眉都在渐变、看着像没擦干净的玻璃；
   *    45%→100% 渐隐，这段落差就是羽化。
   */
  -webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 45%, transparent 100%);
  mask-image: linear-gradient(to bottom, #000 0%, #000 45%, transparent 100%);
}
.avatar {
  width: 40px;
  height: 40px;
  /* ⚠️ border-box：这个 logo 有 1px 边框，不写的话实际渲染成 42×42，
     跟其它页 40×40 的房子差 2px（用户要"统一"）。 */
  box-sizing: border-box;
  border-radius: var(--r-pill);
  /* 彩色 logo 配白底 —— 原来 --primary 是给单色白图标用的 */
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
  /* ⚠️ **液态玻璃**。
     半透明奶油底 + 背景模糊 —— 底图会透过来（虚化），跟菜单栏一个质感。
     阴影比菜单栏轻一档：这几个是 40px 的小件，用菜单栏那套会显得发飘。 */
  background: rgba(255, 252, 244, 0.38);
  -webkit-backdrop-filter: blur(16px) saturate(1.7);
  backdrop-filter: blur(16px) saturate(1.7);
  border: 1px solid rgba(255, 255, 255, 0.5);
  box-shadow:
    0 6px 14px rgba(72, 66, 48, 0.08),
    0 1px 3px rgba(72, 66, 48, 0.05),
    inset 0 1px 2px rgba(255, 255, 255, 0.85);
}
.greet {
  flex: 1;
  min-width: 0;
}
.greet-s {
  display: block;
  font-size: 14px;
  color: var(--primary-hi);
}
.greet-t {
  display: block;
  font-size: 22px;
  font-weight: 800;
  color: var(--ink);
  letter-spacing: -0.01em;
  /* App 名（榴园记）是品牌标识，**任何时候都不该折行**。
     它是块级元素会被拉满宽度，容器窄到一定程度就会断成两行。
     实测当前 3 个字只用 65px、容器 326px，不会折；这条是防未来改名字或窄屏。 */
  white-space: nowrap;
}
/* 右上角片区切换（替掉铃铛） */
/* 下拉：贴在页眉下方。z-index 要高过卡片，否则被轮播盖住 */

/* ② 资讯 */
/* ══ 资讯轮播 ══
   ⚠️ 渐隐**不用 CSS mask**：`.card-art` 那次 `mask-composite` 在浏览器里不生效，
      渲染成硬边矩形。这里用**渐变覆盖层** —— 左端卡片底色实心、62% 处透明。
   ⚠️ 轮播用 **opacity 交叉淡入**（不动 layout），600ms 是"出场"那一档，
      看得见过渡；4.2s 切一张。 */
.news {
  position: relative;
  /* ⚠️ 高度写死，配合下面"文字限行 + 按钮绝对定位" —— 三样一起才能保证
     **每张幻灯片布局完全一致**。原来只有高度写死，标题两行的那张
     会把「查看详情」挤出卡片，位置每张都不一样（用户截图指出来的）。 */
  /* ⚠️ 高度要容得下：上下 padding 70 + 徽标 24 + 标题（两行 54+10）+ 摘要（两行 40+6）
     = 204。原来写 176 的时候「约 N 分钟」那颗按钮被卡片底边裁掉一半（实测截图）。 */
  height: 212px;
  border-radius: var(--card-radius);
  overflow: hidden;
  background: var(--card);
  box-shadow: var(--shadow-soft);
}
.news-slide {
  position: absolute;
  inset: 0;
  opacity: 0;
  transition: opacity 600ms ease-out;
  pointer-events: none;
}
.news-slide.on {
  opacity: 1;
  pointer-events: auto;
}
/* 真实照片：占右边约四分之三（原型就是这个比例） */
.news-art {
  position: absolute;
  right: 0;
  top: 0;
  width: 76%;
  height: 100%;
}
/* 渐变覆盖层：左端实心 → 70% 透明，照片就从左边"淡没"，
   ⚠️ 用覆盖层而不是 CSS mask：`mask-composite` 在浏览器里不生效（踩过） */
.news-veil {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    to right,
    var(--card) 0%,
    var(--card) 30%,
    rgba(255, 253, 247, 0.72) 46%,
    rgba(255, 253, 247, 0) 70%
  );
}
/* ⚠️ 文字要盖在照片和覆盖层之上（绝对定位元素会压普通流内容，踩过两次） */
.news-body {
  position: relative;
  z-index: 1;
  /* ⚠️ **底边留 58px** 给绝对定位的「查看详情」按钮占位。
     不留的话文字会跑到按钮底下被压住（实测摘要那行被盖了一半）。 */
  padding: 16px 16px 54px;
  /* ⚠️ **只给 68%**：右边 76% 是真照片，文字压到照片上就糊成一团
     （这就是上一版"纹样字压标题"的同一个病）。 */
  width: 68%;
  box-sizing: border-box;
}
.news-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: var(--primary);
  color: #fff;
  font-size: 12px;
  padding: 4px 10px;
  border-radius: var(--r-pill);
}
.news-t {
  display: -webkit-box;
  /* 最多两行，超了省略 —— 不然长标题会把按钮挤下去 */
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 21px;
  font-weight: 800;
  color: var(--ink);
  line-height: 1.28;
  margin-top: 10px;
  letter-spacing: -0.01em;
  /* 两行固定高度：一行和两行的标题占位一样，按钮才不会上下跑 */
  min-height: 54px;
}
.news-s {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 14px;
  color: var(--muted);
  margin-top: 6px;
  min-height: 40px;
}
.news-more {
  /* ⚠️ **绝对定位钉在左下角** —— 不靠 margin 跟在文字后面。
     跟在后面的话，标题一行/两行会让它上下跑（用户要"统一"）。 */
  position: absolute;
  left: 16px;
  bottom: 16px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 7px 14px;
  border-radius: var(--r-pill);
  background: var(--primary);
  color: #fff;
  font-size: 14px;
}
.news-dots {
  position: absolute;
  right: 14px;
  bottom: 12px;
  display: flex;
  gap: 5px;
  z-index: 2;
}
/* ⚠️ 指示点选中的那个会变长 —— **不能用 width 做过渡**：
   动 width 会重排，动效守门判红（`V2-home:453 动 layout 属性「width」`）。
   改成：外层固定 16px 占位（布局不动），内层小圆点用 **scaleX** 拉长。 */
.dot {
  width: 16px;
  height: 6px;
  display: flex;
  align-items: center;
}
.dot::before {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: var(--r-pill);
  /* 白色圆点（叠在右下那张真照片上）+ 一点投影：照片浅的时候也看得见 */
  background: rgba(255, 255, 255, 0.86);
  box-shadow: 0 1px 3px rgb(0 0 0 / 28%);
  transform-origin: left center;
  transition: transform 280ms ease-out, background 280ms ease-out;
}
.dot.on::before {
  transform: scaleX(2.67);
  background: #fff;
}

/* ③ 主要功能 */
.h2 {
  font-size: 19px;
  font-weight: 700;
  color: var(--ink);
}
/**
 * ⚠️ 间距对齐果园页的基准（上 25 / 下 19，那边是"标题 margin + 卡片 padding"叠出来的）。
 *    `.funcs` 是裸块没有 padding 可叠，所以用 margin 达到同样的视觉距离 ——
 *    给它加 padding 会把四个格子撑变形。
 */
.funcs {
  display: flex;
  /* 标题 margin-bottom 5 + 这里的 14 = 19，跟果园页一致 */
  margin-top: 14px;
  margin-bottom: 19px;
}
.func {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
/* 图标本体：彩色 SVG，用 <image> 直接放 */
.func-img {
  width: 30px;
  height: 30px;
  display: block;
}
.func-ic {
  width: 62px;
  height: 62px;
  border-radius: 18px;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: var(--shadow-soft);
}
.func-t {
  font-size: 15px;
  color: var(--ink2);
}

/* ④ 天气 */
.wx {
  display: flex;
  align-items: center;
  margin-top: 8px;
  background: var(--card);
  border-radius: 18px;
  padding: 16px;
  box-shadow: var(--shadow-soft);
}
.wx-l {
  flex: 1;
  min-width: 0;
}
.wx-row {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--primary);
}
.wx-t {
  font-size: 17px;
  font-weight: 700;
  color: var(--ink);
}
.wx-s {
  display: block;
  font-size: 14px;
  color: var(--muted);
  margin-top: 4px;
}
.wx-r {
  flex: none;
  text-align: right;
}
.wx-temp {
  display: flex;
  align-items: flex-start;
  justify-content: flex-end;
}
.wx-n {
  font-size: 40px;
  font-weight: 800;
  color: var(--primary);
  line-height: 1;
}
.wx-u {
  font-size: 18px;
  font-weight: 700;
  color: var(--primary);
  margin-top: 3px;
}
.wx-rng {
  font-size: 14px;
  color: var(--muted);
}

/* 区块头 */
.head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  /* ⚠️ 2026-10-14 用户要求：区块之间的间距**缩小 50%**（22/10 → 11/5） */
  margin: var(--sec-title-gap-up) 0 var(--sec-title-gap-down);
}
.more {
  font-size: 15px;
  color: var(--primary-hi);
  /* ⚠️ F12：实测点击区只有 30×22.5px，远低于 44×44 的易用目标（农户手指点不中）。
     用**负外边距 + 内边距**把热区撑到 44 高，而文字位置保持不动 ——
     直接加 padding 会把标题行撑高、整行错位。 */
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  padding: 0 4px;
  margin: -11px -4px;
  box-sizing: border-box;
}

/* ⑤ 农事资讯 */
.art {
  display: flex;
  gap: 12px;
  background: var(--card);
  border-radius: 16px;
  /* ⚠️ 12 → 18：跟果园页卡片统一（标题下 17 → 23，对齐基准的 19） */
  padding: var(--card-pad-y);
  margin-bottom: 5px;
  box-shadow: var(--shadow-soft);
}

.art-img {
  width: 76px;
  height: 76px;
  border-radius: 12px;
  background: var(--primary-soft);
  flex: none;
}
.art-main {
  flex: 1;
  min-width: 0;
}
.art-t {
  display: block;
  font-size: 17px;
  font-weight: 700;
  color: var(--ink);
  line-height: 1.35;
}
.art-s {
  display: block;
  font-size: 14px;
  color: var(--muted);
  margin-top: 3px;
}
.art-meta {
  /* ⚠️ 不加 center 的话 chip 会被 stretch 拉高（用户截图里那个大框） */
  align-items: center;
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
/* ⚠️ **不能叫 .chip** —— App.vue 里有个全局 `.chip`（建档页的"选择片"，
   带 `min-height: 48px`）。同名的话 min-height 会把这里顶到 48px 高，
   看起来像个大鸡蛋（实测 66×48）。**min-height 永远压过 height**，
   所以在页面里写死高度也救不回来。改名叫 .art-tag，两边互不干扰。 */
.art-tag {
  display: inline-flex;
  align-items: center;
  height: 22px;
  line-height: 1;
  font-size: 12px;
  color: var(--primary-dark);
  background: var(--primary-soft);
  padding: 0 8px;
  border-radius: var(--r-pill);
}

.art-time {
  font-size: 13px;
  color: var(--faint);
}

/* 空态：**如实说没有**，不拿示例顶上。
   ⚠️ 字号走 15px（辅助文字），正文基准是 18px —— 这是提示不是正文 */
.empty {
  /* ⚠️ 之前写成 var(--card-pad-x)——那个变量全项目没定义，整条 padding 失效、文字贴边 */
  padding: var(--card-pad-y) 16px;
  background: var(--card);
  border-radius: var(--r-btn);
  color: var(--ink2);
  font-size: 15px;
}

/* 行情来源那一行：比表格小一号，说明"哪天录的、谁录的" */
.src-note {
  display: block;
  margin: 6px 2px 0;
  color: var(--faint);
  font-size: 13px;
  line-height: 1.5;
}

/* ⑥ 政策 */
.pol {
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--card);
  border-radius: var(--r-btn);
  /* ⚠️ 14 → 18：跟果园页卡片统一（这是首页最后一处不达基准的） */
  padding: var(--card-pad-y);
  margin-bottom: 8px;
  box-shadow: var(--shadow-soft);
}
.pol-main {
  flex: 1;
  min-width: 0;
}
.pol-t {
  display: block;
  font-size: 16px;
  font-weight: 600;
  color: var(--ink2);
}
.pol-s {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-top: 3px;
}
.pol-arrow {
  color: var(--faint);
  flex: none;
}

/* ⑦ 价格表 */
.tbl {
  background: var(--card);
  border-radius: 16px;
  /**
   * ⚠️ 上下从 6 改成 18 —— 跟果园页卡片同一个内边距。
   *    6px 的时候标题下只有 11px（果园页 19px），是首页看着"挤"的原因之一。
   *    ⚠️ 左右保持 14：表头/单元格自己还有内边距，改成 18 会让表格缩进过多。
   */
  padding: 18px 14px;
  box-shadow: var(--shadow-soft);
}
.tr {
  display: flex;
  align-items: center;
  padding: 11px 0;
  border-bottom: 1px solid var(--line2);
}
.tr:last-child {
  border-bottom: none;
}
.th .td {
  color: var(--muted);
  font-weight: 400;
  font-size: 14px;
}
.td {
  font-size: 16px;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}
.td.n {
  flex: 1;
  font-weight: 600;
}
.td.p,
.td.d {
  /* ⚠️ 92px 放不下「10.00 元/公斤」，会被折成「元/公」+「斤」两行（实测截图）。
     加宽到 124 并禁止换行；品种那列是 flex:1，会自动让位。 */
  width: 124px;
  text-align: right;
  white-space: nowrap;
}
.up {
  color: var(--danger);
}
.down {
  color: var(--primary);
}

/* ⑧ 底部导航 */
.tab.on {
  color: var(--primary);
  font-weight: 600;
}

/* ⚠️ `<text>` **不支持 `hover-class`**（uni-h5 里只有 View/Button/Navigator 有 useHover），
   所以按压反馈写在它自己的类上 —— CSS 的 `:active` 在 H5 和 App 的 webview 里都触发。 */
.more:active {
  opacity: 0.6;
  transition: opacity var(--dur-tap) var(--ease-tap);
}
</style>
