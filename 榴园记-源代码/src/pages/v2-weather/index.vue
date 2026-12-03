<script setup lang="ts">
/**
 * 【演示功能② · 天气与裂果预警】 天气页。结构、区块、配色照原型转过来。
 * ⚠️ 上游缺哪个字段就写"没拿到"，不许编 0，也不拿别处的数据顶
 *    （那会让人分不清哪些是真的）。
 * 入口：首页天气卡 / 「今日提醒」点进来；底部菜单栏也能到。
 * 数据来源：今天的天气靠 `refreshWeather` 走后端，回看靠 `fetchWeatherHistory` 查气象档案。
 */
import { computed, ref } from 'vue'
import { onShow } from '@dcloudio/uni-app'

import { store, conditions, refreshWeather, weatherReason, weatherLoading, lastObservation, farmLastObservation } from '@/store'
import { weatherReasonText, fetchWeatherHistory } from '@/services/weather'
import { weatherRisks, adviceForRisks } from '@/domain/rules'
import { weatherKind, WEATHER_KIND_NAME, beaufortFromKmh, isNightAt, localIso, mm1 } from '@/domain/weather'
import { weatherArt } from '@/components/weatherArt'
import V2Nav from '@/components/V2Nav.vue'
import V2TabBar from '@/components/V2TabBar.vue'

// 取什么：今天的天气（`refreshWeather` → 后端 → 上游）。
// 失败：不抛错，把原因写进 store，界面那行「拿不到」+ 原因照实显示（5 分钟节流，失败只等 30 秒）
onShow(() => {
  void refreshWeather()
})

/** 当前生效的天气。演示覆盖档位下也走这里（见 store 的 `conditions`）；拿不到就是 null */
const w = computed(() => conditions.value.weather)
/** 天气种类（晴/多云/雨…），由上游 `weatherCode` 映射。null 表示没拿到，不可当晴 */
const kind = computed(() => weatherKind(w.value?.weatherCode ?? null))

/**
 * **现在是不是夜里**（决定主插画用白天版还是夜晚版）。
 *
 * ⚠️ 实测过不判日夜的后果：凌晨 2–6 点画大太阳（04:00 甚至全太阳），
 *    而本地 10 月日出在 6:30 前后 —— 农户会以为天亮了。
 * ⚠️ 判据是上游的日出日落（`daily[].sunrise/sunset`），**不是固定钟点**：
 *    这里的日出 6 月约 5:30、12 月约 7:40，写死必然换季出错。
 * ⚠️ 拿不到日出日落时 `isNightAt` 返回 false（按白天画）—— 宁可保守。
 */
const nowNight = computed(() => isNightAt(localIso(), w.value?.daily ?? []))

/**
 * 某一条逐小时预报是不是夜里。
 * @param t 上游原始 ISO 时刻（如 `2026-10-15T02:00`），来自 `HOURLY[i].iso`
 * @returns 夜里 true。拿不到日出日落时按白天算（宁可保守）
 */
function hourNight(t: string): boolean {
  return isNightAt(t, w.value?.daily ?? [])
}

/** 大卡上那个温度数字。拿不到就显示 `—`，不写 0 */
const tempText = computed(() => {
  const t = w.value?.tempNowC
  return t === null || t === undefined ? '—' : String(Math.round(t))
})

/**
 * 大卡下面的指标。**拿不到的显式写"没拿到"，不编 0**。
 *
 * ⚠️ 2026-10-15 去掉「能见度」：它原来写成 `{ l: '能见度', v: '上游没有' }` —— 值写死，
 *    因为 Open-Meteo 的响应里根本没有这个字段。那等于在指标行里放一个**永久空位**。
 *    改法：删掉这一格。**空位不是指标** —— 宁可三个都真有数，不要「三个真 + 一个假」。
 *    只在 `kindOf` 上面那段注释里留一句"这个字段仍然不存在"，防止将来有人又把它加回来。
 */
const METRICS = computed(() => {
  const x = w.value
  const bf = beaufortFromKmh(x?.windKmh)
  const uv = x?.daily?.[0]?.uvMax
  return [
    { l: '风速', v: bf === null ? '没拿到' : `${bf} 级` },
    { l: '降水', v: mm1(x?.rain24hMm) },
    { l: '紫外线', v: uv === null || uv === undefined ? '没拿到' : uv.toFixed(1) },
  ]
})

/**
 * 逐小时预报。**每条带时间、温度、天气图标**。
 * ⚠️ 不再截断成 12 条：下面改成横向滚动，一屏显示 6 个，其余拖出来。
 *    24 条全给，用户想看多久看多久。
 */
const HOURLY = computed(() =>
  (w.value?.hourly ?? []).map((h, i) => {
    const hh = h.time.includes('T') ? h.time.split('T')[1].slice(0, 2) : ''
    return {
      t: i === 0 ? '现在' : hh ? `${hh}:00` : '—',
      d: h.tempC === null ? '—' : String(Math.round(h.tempC)),
      code: h.code,
      // ⚠️ **原始 ISO 时刻要留着**（`2026-10-15T02:00`）——
      //    上面那个 `t` 只是显示用的"02:00"，**没有日期**，
      //    判日夜要拿它跟同一天的日出日落比，光有钟点不够。
      iso: h.time,
    }
  })
)

const WEEK = ['日', '一', '二', '三', '四', '五', '六']
const DAILY = computed(() =>
  (w.value?.daily ?? []).map((d, i) => {
    let label = d.date
    if (i === 0) label = '今天'
    else if (i === 1) label = '明天'
    else {
      const dt = new Date(`${d.date}T00:00:00`)
      if (!Number.isNaN(dt.getTime())) label = `周${WEEK[dt.getDay()]}`
    }
    return {
      d: label,
      code: d.code,
      hi: d.maxC === null ? '—' : String(Math.round(d.maxC)),
      lo: d.minC === null ? '—' : String(Math.round(d.minC)),
    }
  })
)

/**
 * 今天该注意什么：**八条天气风险一次算完**（裂果/日灼/霜冻/连阴雨/花期雨/大风/干旱/冰雹）。
 *
 * ⚠️ 期别取"当前片区 → 本园最近一次"（跟首页同一口径），否则切个片区这页就空。
 * ⚠️ 期别未知时返回 null（不是空数组）—— 界面要能区分"算不了"和"算了没风险"。
 */
const liveRisks = computed(() => {
  const st = lastObservation.value?.stage ?? farmLastObservation.value?.stage
  if (!st) return null
  return weatherRisks(st, conditions.value, Date.now())
})
/** 今天要露出来的风险：只留 high / medium，low 不打扰农户 */
const liveRisksShown = computed(() =>
  (liveRisks.value ?? []).filter((r) => r.level === 'high' || r.level === 'medium')
)
/** 今天这几条风险的对策 */
const liveAdvice = computed(() =>
  adviceForRisks(liveRisksShown.value.map((r) => r.id), store.region, store.kb.entries)
)
/** 回看那天判出的风险，也要给对策 */
const histAdvice = computed(() =>
  adviceForRisks((histRisks.value ?? []).map((r) => r.id), store.region, store.kb.entries)
)

/**
 * 最近 14 天（不含今天），供「天气回看」。
 *
 * ⚠️ 回看是**真功能**，不是演示模式：农户会问"上周下没下雨"，
 *    复盘时也会想知道"那天系统判了什么"。
 */
const RECENT = (() => {
  const out: { date: string; label: string }[] = []
  for (let i = 1; i <= 14; i += 1) {
    const d = new Date()
    d.setDate(d.getDate() - i)
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    out.push({ date: iso, label: `${d.getMonth() + 1}/${d.getDate()}` })
  }
  return out
})()

// 回看选中的那天（YYYY-MM-DD）。null = 还没选
const histPick = ref<string | null>(null)
// 那天的天气正在取
const histLoading = ref(false)
// 那天的天气。null 表示没取到，原因在 histReason
const histWeather = ref<import('@/domain/rules').Weather | null>(null)
// 没取到的原因文案。null = 没失败
const histReason = ref<string | null>(null)

/**
 * 历史回看里**不参与**的风险：裂果与干旱都依赖"当时的灌水记录"，
 * 那份记录无法从今天还原 —— 与其瞎算，不如明说没参与。
 */
const HIST_SKIP = new Set(['crack', 'drought'])

/**
 * 那天系统会判的风险。
 * 输入：`histWeather`（那天实况）+ 当前期别（`lastObservation`，退到 `farmLastObservation`）+ `histPick` 的日期。
 * 输出：只留 high / medium，且剔掉 `HIST_SKIP` 里那两条依赖灌水记录的规则。
 * ⚠️ 三者缺一就返回空数组 —— 界面显示「没有触发预警」，不是「算不了」。
 */
const histRisks = computed(() => {
  const w0 = histWeather.value
  // ⚠️ 跟首页提醒同一口径：当前片区没拍过照就用整园最近一次，否则回看会**静默变空**
  const st = lastObservation.value?.stage ?? farmLastObservation.value?.stage
  const date = histPick.value
  if (w0 === null || !st || date === null) return []
  const at = new Date(`${date}T12:00:00`).getTime()
  return weatherRisks(st, { weather: w0, lastIrrigationAt: null }, at)
    .filter((r) => !HIST_SKIP.has(r.id))
    .filter((r) => r.level === 'high' || r.level === 'medium')
})

/**
 * 极端天气预设：**从气象档案里挑的真实日子**，方便演示时一键翻到。
 *
 * ⚠️ 日期和数值都来自 Open-Meteo 历史档案（实测值，不是估的）：
 *   · 2026-07-08 最高 39.9℃（全年最高）→ 日灼
 *   · 2026-08-12 降水 50.5mm（全年最大）→ 连阴雨病害
 *   · 2026-07-11 最高 35℃ + 22.5mm → 日灼 + 连阴雨
 *   · 2026-03-15 最低 −0.7℃ → 春季霜冻（⚠️ 当前期别在膨大期时不会出霜冻结论，
 *     因为霜冻规则只覆盖萌芽/现蕾/开花/坐果——这是规则本身的口径，不是没取到数）
 * ⚠️ 别把这里改成"假天气"：这功能的名字是"回看"，展示的必须是真发生过的。
 */
const EXTREMES: { date: string; label: string }[] = [
  { date: '2026-07-08', label: '高温 39.9℃' },
  { date: '2026-08-12', label: '暴雨 50.5mm' },
  { date: '2026-07-11', label: '高温+雨 35℃' },
  { date: '2026-03-15', label: '春季低温 −0.7℃' },
]

/** 今天（`picker` 的上限）。历史不能选未来 */
const today = (() => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
})()

/**
 * 日期选择器回调：`picker` 给的是 `{detail:{value}}`。
 * @param e 就是那个事件对象，value 是 YYYY-MM-DD
 * @sideEffect 有值就去取那天的天气（`pickHistory`）
 */
function onPickDate(e: { detail?: { value?: string } }): void {
  const v = e.detail?.value
  if (typeof v === 'string' && v !== '') void pickHistory(v)
}

/**
 * 取某一天的天气实况，供「天气回看」。
 * @param date YYYY-MM-DD。来自极端天气按钮、最近两周按钮或日期选择器
 * @returns 无
 * @sideEffect 先清空上一次的结果，再 `fetchWeatherHistory`；失败把原因存进 `histReason` 给界面显示
 */
async function pickHistory(date: string): Promise<void> {
  histPick.value = date
  histLoading.value = true
  histWeather.value = null
  histReason.value = null
  const r = await fetchWeatherHistory(date)
  histLoading.value = false
  histWeather.value = r.weather
  histReason.value = r.reason
}

/** 历史卡片上的温度格式：拿不到就 `—`，不写 0 */
function deg(v: number | null | undefined): string {
  return v === null || v === undefined ? '—' : String(Math.round(v))
}

/** WMO 代码 → 天气种类。**插画和文字都从它来，只此一份** */
function kindOf(code: number | null) {
  return weatherKind(code)
}

/**
 * ⚠️ 删掉了「还没做的」区块（能见度和影响评分）—— 这两个数据源不存在，
 *    删掉是"不说"，不是"假装有"。
 * ⚠️ 将来要往这页加这两项之前先看这里：**它们仍然不存在，加出来就是假的**。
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
function goTab(i: number) {
  const t = TABS[i]
  if (!t) return
  const pages = getCurrentPages()
  const cur = pages[pages.length - 1]
  if (cur && `/${cur.route ?? ''}` === t.to) return
  uni.reLaunch({ url: t.to })
}

/** 底部菜单栏高亮格。天气页不在四格里，固定 0 */
const active = ref(0)

/**
 * 一句轻提示。
 * @param t 要说的话，目前只有「详情」两个入口用（那两处确实还没做）
 * @sideEffect `uni.showToast`（图标 none）
 */
function toast(t: string) {
  uni.showToast({ title: t, icon: 'none' })
}
</script>

<template>
  <view class="page">
    <!-- ⚠️ 原来这页**没有导航栏** —— 用户点名的：没返回键、没拍照键 -->
    <V2Nav overlay title="天气" />

    <scroll-view class="scroll" scroll-y>
      <view class="body">
        <!-- ⚠️ 2026-10-14 **整块删掉**（用户要求）："下午好，果农朋友" +
             "果园天气站" + 右边那个白圆（通知铃）。
             标题在页眉上已经有了，这里再写一遍是重复。 -->
        <!-- 大天气卡 -->
        <view class="hero">
          <view class="hero-h">
            <text class="hero-p">{{ store.plot.name }}</text>
            <text class="hero-badge">{{ WEATHER_KIND_NAME[kind] }}</text>
          </view>

          <!-- ⚠️ 2026-10-15 改版：
               · 删掉「来自天气接口」那一行（用户要求）。但**"拿不到就说明原因"这条职责没丢** ——
                 它挪到下面指标行之后（`weatherReason` 那一段），失败原因仍然会出现。
               · 图标从 76px 放到 170px 并与温度竖向居中（原来绝对定位于右上角，太小、重心发飘）。
               · 指标行去掉小卡片底，回到"一条细线 + 裸排"。
                 实测：170px 图标底边距指标行顶边还剩 20px，不重叠。 -->
          <view class="hero-mid">
            <view class="hero-temp">
              <text class="hero-n">{{ tempText }}</text>
              <text class="hero-deg">°C</text>
            </view>
            <image
              v-if="weatherArt(kind)"
              class="hero-art"
              :src="weatherArt(kind, nowNight)"
              mode="aspectFit"
            />
          </view>

          <!--
            ⚠️ **「正在获取」和「不知道」是两件事**。
               `realWeather.loading` 一直有状态但全项目 0 处消费 ——
               冷启动那几秒界面停在"不知道"，用户分不清是**还在拿**还是**拿不到**，
               而这两件事下一步该干什么完全不同（等一会儿 / 去检查网络）。
               出处：docs/视觉规范草案.md §8 把它登记为唯一缺口。
          -->
          <text class="hero-txt">{{ weatherLoading && !w ? '正在获取…' : WEATHER_KIND_NAME[kind] }}</text>
          <text class="hero-feel">{{ w?.tempMaxC != null ? `今日最高 ${Math.round(w.tempMaxC)}℃` : '没有今日最高' }}</text>

          <view class="metrics">
            <view v-for="m in METRICS" :key="m.l" class="metric">
              <text class="metric-l">{{ m.l }}</text>
              <text class="metric-v">{{ m.v }}</text>
            </view>
          </view>
          <!-- 拿不到天气时说清原因（原来挂在被删的那一行上，不能跟着一起丢） -->
          <text v-if="!w && weatherReason" class="hero-u">{{ weatherReasonText(weatherReason) }}</text>
        </view>

        <!-- 今天要注意：八条天气风险 -->
        <view class="head"><text class="h2"><text class="h2-f">今</text>天要注意</text></view>
        <view class="live-card">
          <text v-if="liveRisks === null" class="hist-risk-none">期别还没判出来，天气风险算不了</text>
          <text v-else-if="liveRisksShown.length === 0" class="hist-risk-none">八项天气风险都没到该提醒的程度</text>
          <view v-for="r in liveRisksShown" :key="r.id" class="hist-risk-row">
            <text class="hist-risk-lv" :class="'lv-' + r.level">{{ r.level === 'high' ? '高' : '中' }}</text>
            <text class="hist-risk-name">{{ r.name }}</text>
            <text class="hist-risk-why">{{ r.reasons[0] }}</text>
          </view>
          <view v-if="liveAdvice.length > 0" class="live-advice">
            <text v-for="a in liveAdvice" :key="a.id" class="live-advice-i">· {{ a.text }}</text>
          </view>
        </view>

        <!-- 24 小时 -->
        <view class="head"><text class="h2"><text class="h2-f">2</text>4小时预报</text><text class="more" @click="toast('详情')">详情</text></view>
        <!-- ⚠️ 2026-10-13 改：一屏 6 个、可以左右拖。
             原来 12 个全塞一屏，时间挤成一坨（用户截图指出）。
             每条现在是「时间 / 图标 / 温度」三行。 -->
        <!-- ⚠️ scroll-view 横滑**必须再包一层**：直接往里塞子元素，
             在 H5 里那个 .uni-scroll-view 不会被撑开（实测 scrollWidth 只有容器宽，
             等于滑不动）。内层给 inline-flex，宽度才会随内容长出去。 -->
        <scroll-view class="hourly" scroll-x :show-scrollbar="false">
          <view class="hourly-in">
            <view v-for="(h, i) in HOURLY" :key="i" class="hour">
              <text class="hour-t">{{ h.t }}</text>
              <!-- ⚠️ 逐小时也要分日夜 —— 凌晨那几条本来就是太阳图标（实测过） -->
              <image
                v-if="weatherArt(kindOf(h.code), hourNight(h.iso))"
                class="hour-ic"
                :src="weatherArt(kindOf(h.code), hourNight(h.iso))"
                mode="aspectFit"
              />
              <view v-else class="hour-ic" />
              <text class="hour-d">{{ h.d }}°</text>
            </view>
          </view>
        </scroll-view>

        <!-- 7 天 -->
        <view class="head"><text class="h2"><text class="h2-f">未</text>来7天预报</text><text class="more" @click="toast('详情')">详情</text></view>
        <view class="daily">
          <view v-for="d in DAILY" :key="d.d" class="day">
            <text class="day-d">{{ d.d }}</text>
            <image v-if="weatherArt(kindOf(d.code))" class="day-ic" :src="weatherArt(kindOf(d.code))" mode="aspectFit" />
            <view v-else class="day-ic" />
            <text class="day-t">{{ d.hi }}° / {{ d.lo }}°</text>
          </view>
        </view>

        <!-- 天气回看。⚠️ 它是**产品功能**（复盘上周天气），不是演示开关；
             历史数据一律标日期，且说明哪两条风险不参与（依赖当时的灌水记录） -->
        <view class="head"><text class="h2"><text class="h2-f">天</text>气回看</text></view>
        <text class="hist-hint">选一天看当时的实况，以及系统那天会判的风险</text>

        <!-- 极端天气预设：演示时不用翻日期，一键到那天 -->
        <text class="hist-sub">极端天气（气象档案里真实出现过的）</text>
        <scroll-view class="hist-days" scroll-x>
          <view
            v-for="x in EXTREMES"
            :key="'x-' + x.date"
            class="hist-day extreme"
            :class="{ on: histPick === x.date }"
            @click="pickHistory(x.date)"
          >
            <text class="hist-day-t">{{ x.label }}</text>
            <text class="hist-day-d">{{ x.date.slice(5) }}</text>
          </view>
        </scroll-view>

        <text class="hist-sub">最近两周</text>
        <scroll-view class="hist-days" scroll-x>
          <view
            v-for="d in RECENT"
            :key="d.date"
            class="hist-day"
            :class="{ on: histPick === d.date }"
            @click="pickHistory(d.date)"
          >
            <text class="hist-day-t">{{ d.label }}</text>
          </view>
        </scroll-view>

        <!-- 任意过去日期：档案里 6 月的高温日、8 月的大雨日都能翻出来 -->
        <picker mode="date" :value="histPick ?? today" :end="today" @change="onPickDate">
          <view class="hist-pick" hover-class="pressed-shrink">
            <text>选其它日期</text>
            <text class="hist-pick-v">{{ histPick ?? '未选' }}</text>
          </view>
        </picker>

        <view v-if="histLoading" class="empty">正在取那天的天气</view>
        <view v-else-if="histPick !== null && histWeather === null" class="empty">
          那天的天气没取到（{{ histReason ?? '未知原因' }}）
        </view>
        <view v-else-if="histWeather !== null" class="hist-card">
          <view class="hist-row"><text class="hist-k">日期</text><text class="hist-v">{{ histPick }}</text></view>
          <view class="hist-row">
            <text class="hist-k">气温</text>
            <text class="hist-v">{{ deg(histWeather.tempMaxC) }}° / {{ deg(histWeather.daily[0]?.minC) }}°</text>
          </view>
          <view class="hist-row">
            <text class="hist-k">当天降水</text>
            <text class="hist-v">{{ histWeather.rain24hMm ?? '—' }} mm</text>
          </view>
          <view class="hist-row">
            <text class="hist-k">风力</text>
            <text class="hist-v">{{ histWeather.windKmh ?? '—' }} km/h</text>
          </view>

          <view class="hist-risk">
            <text class="hist-risk-t">那天会判的风险</text>
            <text v-if="histRisks.length === 0" class="hist-risk-none">没有触发预警</text>
            <view v-for="r in histRisks" :key="r.id" class="hist-risk-row">
              <text class="hist-risk-lv" :class="'lv-' + r.level">{{ r.level === 'high' ? '高' : '中' }}</text>
              <text class="hist-risk-name">{{ r.name }}</text>
              <text class="hist-risk-why">{{ r.reasons[0] }}</text>
            </view>
            <!-- 对策：风险不是只报警，要给动作 -->
            <view v-if="histAdvice.length > 0" class="live-advice">
              <text v-for="a in histAdvice" :key="a.id" class="live-advice-i">· {{ a.text }}</text>
            </view>
          </view>

          <text class="hist-note">历史 · 气象档案实况。当时的灌水记录无法还原，裂果与干旱不参与回看</text>
        </view>
      </view>
    </scroll-view>

    <V2TabBar :tabs="TABS" :active="active" mode="tree" @change="goTab" />
  </view>
</template>

<style scoped>
/* 天气回看 */
.hist-hint {
  display: block;
  margin: 2px 2px 8px;
  font-size: 15px;
  color: var(--faint);
}
.hist-sub {
  display: block;
  margin: 10px 2px 6px;
  font-size: 13px;
  color: var(--faint);
}
.hist-days {
  white-space: nowrap;
  margin-bottom: 10px;
}
/* 极端天气那几颗：用石榴红系底色，跟"最近两周"区分开 */
.hist-day.extreme {
  flex-direction: column;
  gap: 2px;
  height: 52px;
  min-width: 96px;
  background: var(--garnet-s);
  color: var(--garnet);
}
.hist-day.extreme.on {
  background: var(--garnet);
  color: #ffffff;
}
.hist-day-d {
  font-size: 12px;
  opacity: 0.85;
}
.hist-day {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 58px;
  height: 40px;
  margin-right: 8px;
  border-radius: var(--r-btn);
  background: var(--card);
  color: var(--ink2);
  font-size: 15px;
  transition: transform var(--dur-tap) var(--ease);
}
.hist-day.on {
  background: var(--primary-s);
  color: var(--primary-d);
  font-weight: 600;
}
.hist-pick {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  margin-bottom: 10px;
  border-radius: var(--r-btn);
  background: var(--card);
  color: var(--ink2);
  font-size: 16px;
  transition: transform var(--dur-tap) var(--ease);
}
.hist-pick-v {
  color: var(--primary-d);
  font-weight: 600;
}
.live-advice {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.live-advice-i {
  font-size: 14px;
  line-height: 1.55;
  color: var(--muted);
}
.live-card {
  background: var(--card);
  border-radius: var(--r-btn);
  padding: 14px;
  margin-bottom: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.hist-card {
  background: var(--card);
  border-radius: var(--r-btn);
  padding: 14px 14px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.hist-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}
.hist-k {
  font-size: 15px;
  color: var(--faint);
}
.hist-v {
  font-size: 17px;
  color: var(--ink);
  font-weight: 600;
}
.hist-risk {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}
.hist-risk-t {
  font-size: 15px;
  color: var(--faint);
}
.hist-risk-none {
  font-size: 17px;
  color: var(--ink2);
}
.hist-risk-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.hist-risk-lv {
  flex: none;
  font-size: 15px;
  font-weight: 700;
  padding: 2px 8px;
  border-radius: 8px;
}
.hist-risk-lv.lv-high {
  background: var(--garnet-s);
  color: var(--garnet);
}
.hist-risk-lv.lv-medium {
  background: var(--warn-bg);
  color: var(--warn);
}
.hist-risk-name {
  flex: none;
  font-size: 17px;
  color: var(--ink);
  font-weight: 600;
}
.hist-risk-why {
  font-size: 15px;
  color: var(--ink2);
  line-height: 1.45;
}
.hist-note {
  font-size: 13px;
  color: var(--faint);
  line-height: 1.5;
  margin-top: 2px;
}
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
  /* ⚠️ **底部 120 不是随手写的**：
       悬浮菜单栏是 `position: absolute; bottom: 5px`、约 53px 高，
       它在**视口底部**占了约 58px。这里原来只留 24px ——
       滚到底时**最后一块内容有 34px 压在菜单栏底下**（算术可推，v2-weather 的
       「未来7天预报」就是被压住的那个）。
       ⚠️ 出处：`docs/需求说明书.md` §3.3「内容 `padding: 8px 16px 120px`
          （底部留位给悬浮栏）」—— 这一页当时漏改了。
       ⚠️ 跟四个 tab 页（首页/果园/资讯/我的）现在是同一个值。 */
    padding: calc(var(--nav-h) + 8px) 16px 120px;
}

.top {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
}
.top-l {
  flex: 1;
  min-width: 0;
}
.top-s {
  display: block;
  font-size: 14px;
  color: var(--primary-hi);
}
.top-t {
  display: block;
  font-size: 22px;
  font-weight: 800;
  color: var(--ink);
  letter-spacing: -0.01em;
}
.bell {
  width: 44px;
  height: 44px;
  border-radius: var(--r-pill);
  background: var(--card);
  color: var(--ink2);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
  box-shadow: var(--shadow-soft);
}

/* 大天气卡。换成"浅绿云气 + 金边"，跟 page::before 那张手绘底图同源 ——
   原来不透明的深绿块压在底图上像"贴上去的"，且深色大块很重。
   ⚠️ 背景**全部用令牌拼，不许写死色值**：写死的背景不在对比度配对表里，
      压在上面的字色等于免检。 */
.hero {
  position: relative;
  border-radius: var(--r-card);
  padding: 18px;
  background:
    linear-gradient(160deg, rgba(90, 130, 87, 0.16) 0%, rgba(90, 130, 87, 0) 46%),
    linear-gradient(344deg, var(--surface) 0%, rgba(250, 245, 233, 0) 52%),
    var(--map-bg);
  border: 1px solid rgba(201, 169, 97, 0.42);
  color: var(--ink);
  box-shadow: var(--shadow-soft-lg);
  /* 出场：内容区已有 .body 的进气，这里再给大卡一次，让它比下面的预报先到 */
  animation: heroRise var(--dur-enter) var(--ease) backwards;
}
@keyframes heroRise {
  from {
    opacity: 0;
    transform: translateY(var(--move-enter)) scale(0.98);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.hero-h {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.hero-p {
  font-size: 17px;
  font-weight: 700;
}
/* 徽标：薄荷底 + 深绿字。**实测 7.07:1**（--primary-d #0a5230 on --mint #a7f0cd）
   原来是 `rgba(255,255,255,.24)` + 继承的白字，压在浅底上根本看不见 */
.hero-badge {
  font-size: 13px;
  font-weight: 800;
  background: var(--mint);
  color: var(--primary-d);
  padding: 3px 10px;
  border-radius: var(--r-pill);
}
/* 只在"没拿到天气"时出现，说明原因。原来挂在「来自天气接口」那一行上，
   那行 2026-10-15 被删了，这条职责挪到这里，没丢 */
.hero-u {
  display: block;
  font-size: 13px;
  color: var(--muted);
  margin-top: 8px;
}
/* 温度 + 天气图标：**横向居中对齐**。
   图标原来绝对定位在右上角（top:56px），76px 时视觉重心发飘；
   放到 170px 后必须改为参与布局，否则会压住下面的指标行
   （实测 170px 底边到指标行顶边只剩 20px）。 */
.hero-mid {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-top: 12px;
}
/* 温度格：独立薄荷块。**温度是一页的结论，它的底必须不透明** ——
   不能跟着卡片背景一起变淡，否则刷新时对比度会跟着底图漂。 */
.hero-temp {
  display: flex;
  align-items: flex-start;
  background: var(--mint);
  border-radius: 16px;
  padding: 8px 14px 10px;
  width: fit-content;
}
.hero-n {
  font-size: 68px;
  font-weight: 800;
  line-height: 1;
  letter-spacing: -0.04em;
  color: var(--primary-d);
  /* 等宽数字：22 → 9 刷新时不会左右跳 */
  font-variant-numeric: tabular-nums;
}
.hero-deg {
  font-size: 26px;
  font-weight: 600;
  margin-top: 6px;
  color: var(--primary-d);
}
.hero-txt {
  display: block;
  font-size: 19px;
  font-weight: 700;
  margin-top: 6px;
  color: var(--ink);
}
/* 天气图标 76px → 170px（用户要求"大三倍"）。
   实测 228px 会从 top:121 伸到 349，压住 top:314 的指标行 —— 所以取 170。
   170 时：图标底边 258 / 指标行顶边 278，留 20px。
   两个约束都要守住：① 不许绝对定位（会盖住下面的内容）② 必须参与 .hero-mid 的居中对齐。 */
.hero-art {
  width: 170px;
  height: 170px;
  flex: none;
  /* 图标晚一步弹出，让"温度"先到、"天气图标"后到 */
  /* ⚠️ 延迟也用令牌（原来写死 90ms，不在白名单里 —— 守门指出后改成 40ms 档） */
  animation: artPop var(--dur-enter) var(--ease) var(--dur-tap) backwards;
}
@keyframes artPop {
  from {
    opacity: 0;
    transform: scale(0.84);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.hero-feel {
  display: block;
  font-size: 14px;
  color: var(--muted);
  margin-top: 4px;
  padding-bottom: 14px;
  /* 分隔线原来用 rgba(255,255,255,.22) 压在深绿上；浅底改用底图同源的金线 */
  border-bottom: 1px solid rgba(201, 169, 97, 0.35);
}
/* 指标行：**一条细线 + 裸排**，不给小卡片底（用户要求回到老样式）。
   细线的职责原来由 .hero-feel 的 border-bottom 承担（金线），这里保持不变，
   所以 .metrics 只要给上边距，不再自己画线、不再做块面。 */
.metrics {
  display: flex;
  margin-top: 14px;
}
.metric {
  flex: 1;
  text-align: center;
  padding: 0;
}
.metric-l {
  display: block;
  font-size: 13px;
  color: var(--muted);
}
.metric-v {
  display: block;
  font-size: 16px;
  font-weight: 700;
  margin-top: 3px;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}
/* 减小动效：卡片与图标的出场降级为瞬时（press 反馈不降级，那是功能性） */
@media (prefers-reduced-motion: reduce) {
  .hero,
  .hero-art {
    animation: none !important;
  }
}

/* 区块头 */
.head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  /* ⚠️ 2026-10-14 用户要求：区块之间的间距**缩小 50%** */
  margin: 11px 0 5px;
}
.h2 {
  font-size: 19px;
  font-weight: 700;
  color: var(--ink);
}
.more {
  font-size: 15px;
  color: var(--primary-hi);
}

/* 24 小时 */
.hourly {
  background: var(--card);
  border-radius: 16px;
  box-shadow: var(--shadow-soft);
  /* 横滑容器：white-space nowrap 让内层不换行 */
  white-space: nowrap;
}
/* 内层：inline-flex —— 宽度随内容长出去，横滑才有东西可滑 */
.hourly-in {
  display: inline-flex;
  padding: 14px 6px;
}
/* ⚠️ 宽度 = 容器的 1/6 减去两侧留白 —— 一屏正好 6 个（用户要求）。
   用 calc 而不是 flex:1：scroll-view 横滑时 flex 会把它压扁。 */
.hour {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  width: 76px;
  min-width: 56px;
  box-sizing: border-box;
  vertical-align: top;
}
.hour-t {
  font-size: 13px;
  color: var(--muted);
}
.hour-ic {
  color: var(--primary);
  /* ⚠️ 显式给尺寸。Icon 组件本身用内联 style 给 width/height，
     但在 scroll-view 的 inline-flex 里实测拿到 0×0（图标不显示）。 */
  width: 26px;
  height: 26px;
}
.hour-d {
  font-size: 17px;
  font-weight: 700;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}

/* 7 天 */
.daily {
  background: var(--card);
  border-radius: 16px;
  padding: 4px 14px;
  box-shadow: var(--shadow-soft);
}
.day {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 0;
  border-bottom: 1px solid var(--line2);
}
.day:last-child {
  border-bottom: none;
}
.day-d {
  flex: 1;
  font-size: 16px;
  color: var(--ink2);
}
.day-ic {
  color: var(--primary);
  width: 26px;
  height: 26px;
}
.day-t {
  width: 96px;
  text-align: right;
  font-size: 16px;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}

/* 评分 */

/* 底部导航 */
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
