<script setup lang="ts">
/**
 * 果园选址。**搜地址 / 点地图 / 用当前位置**三条路都通到同一个坐标。
 *
 * ⚠️ **自己建高德地图，不用 uni 的 `<map>`** —— 原因见 `services/amap.ts` 开头：
 *    uni 的点击回调不传坐标，还会把 `lat` 写成 `undefined`。
 *
 * ⚠️ **为什么保留"没配 key"的分支**：没 key 时地图画不出来，
 *    这时**如实说**，并把"用当前位置"留着（那是系统能力，不要 key）。
 *    不许静默降级成一张白图。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import Icon from '@/components/Icon.vue'
import { CAN_MAP, loadAmap, reverseGeocode, searchPlaces } from '@/services/amap'
import type { PlaceHit } from '@/services/amap'
import type { AmapMap, AmapMarker, AmapNs } from '@/services/amap'

// props（调用方：`pages/init/create` 新建果园引导、`pages/v2-garden` 果园设置）
const props = defineProps<{
  /** 纬度；`null` = 还没选过位置，地图落在试点园区而不是 0,0 */
  lat: number | null
  /** 经度；同上 */
  lon: number | null
  /** 地图高度。**由调用方给** —— 引导页和设置页的留白不一样 */
  height?: string
}>()

/** `pick` = 用户点了地图或选了搜索结果；`address` 是地名，反查不到就是 null（不编） */
const emit = defineEmits<{
  pick: [p: { lat: number; lon: number; address: string | null }]
}>()

/** 地图高度：调用方给多少用多少，不给就 200px */
const height = computed(() => props.height ?? '200px')

/* ── 地址搜索 ── */
const kw = ref('')
const searching = ref(false)
const hits = ref<PlaceHit[]>([])
/** 搜过了但一条没有 —— 跟"还没搜"要分开，不然界面会先闪一下"没搜到" */
const searched = ref(false)

/**
 * 按关键词搜地址，结果塞进 `hits` 让用户挑。
 * @sideEffect 调 `searchPlaces(kw, 'xx')`（高德输入提示）；失败时它返回空数组，界面就显示"没搜到"
 */
async function doSearch(): Promise<void> {
  const q = kw.value.trim()
  if (!q) return
  searching.value = true
  hits.value = await searchPlaces(q, 'xx')
  searched.value = true
  searching.value = false
}

/**
 * 选中一条搜索结果：关列表、把地图挪过去、把坐标交给页面。
 * @param h 一条搜索命中，来自 `searchPlaces` 的返回（带 name/address/lat/lon）
 * @sideEffect 发 `pick` 事件；父级收到后会把 lat/lon 回传，由下面的 `watch` 接手
 */
function choosePlace(h: PlaceHit): void {
  hits.value = []
  searched.value = false
  kw.value = h.name
  moveTo(h.lat, h.lon)
  // ⚠️ 搜出来的地名**本身就是地名**，不用再反查一次（省一次请求）
  emit('pick', { lat: h.lat, lon: h.lon, address: h.address ? `${h.name}·${h.address}` : h.name })
}

/* ── 地图 ── */
const boxEl = ref<HTMLElement | null>(null)
const mapErr = ref<string | null>(null)
/** 选中的地名。null = 还没反查到（**不是"没有地名"**） */
const addr = ref<string | null>(null)
const addrLoading = ref(false)

let ns: AmapNs | null = null
let map: AmapMap | null = null
let marker: AmapMarker | null = null

/** uni 的 `<view>` 在 H5 是自定义元素，拿它本身当容器 */
/**
 * 从 uni 的模板 ref 里取出真 DOM 元素。
 * @param r 模板 ref 的值
 * @returns `.$el` 或它本身；拿不到就 null（调用方据此报"地图容器没准备好"）
 */
function domOf(r: unknown): HTMLElement | null {
  const v = r as { $el?: HTMLElement } | HTMLElement | null
  if (!v) return null
  return (v as { $el?: HTMLElement }).$el ?? (v as HTMLElement)
}

/** 保证地图上只有一个标记：有就挪，没有就建。⚠️ 坐标顺序是 `[经度, 纬度]` */
function ensureMarker(lat: number, lon: number): void {
  if (!ns || !map) return
  if (marker) {
    marker.setPosition([lon, lat])
    return
  }
  marker = new ns.Marker({ position: [lon, lat], anchor: 'bottom-center' })
  map.add(marker)
}

/** 地图挪到某点并放大到 17 级，顺带把标记放上去 */
function moveTo(lat: number, lon: number): void {
  map?.setCenter([lon, lat])
  map?.setZoom(17)
  ensureMarker(lat, lon)
}

/**
 * ⚠️ 标一下"这个坐标是**我们自己选的**"。
 *    因为我们 emit 之后父组件会把 lat/lon 传回来，`watch` 会再触发一次；
 *    不标的话就会**刚查完地名又查一遍**（白花一次请求）。
 */
let selfPick = false

/**
 * 坐标反查地名，写进 `addr`。
 * @sideEffect 调 `reverseGeocode(lat, lon)`（高德逆地理）；返回 null 表示没查到，模板显示"没查到地名"
 */
async function geocode(lat: number, lon: number): Promise<void> {
  addr.value = null
  addrLoading.value = true
  addr.value = await reverseGeocode(lat, lon)
  addrLoading.value = false
}

/** 点地图 → 记坐标 + 反查地名 */
async function onPick(lat: number, lon: number): Promise<void> {
  ensureMarker(lat, lon)
  selfPick = true
  await geocode(lat, lon)
  emit('pick', { lat, lon, address: addr.value })
}

/* 挂载时：加载高德 SDK → 塞真 div 当容器 → 建地图 → 绑点击。没配 key 直接跳过（模板会显示提示） */
onMounted(async () => {
  if (!CAN_MAP) return
  try {
    ns = await loadAmap()
    const host = domOf(boxEl.value)
    if (!host || !ns) {
      mapErr.value = '地图容器没准备好'
      return
    }
    /**
     * ⚠️ **必须自己塞一个真 `<div>` 进去**。
     *
     *    uni 的 `<view>` 在 H5 渲染成自定义元素 `<uni-view>`，
     *    直接把**它**当容器传给高德，会报
     *    `Map container div not exist`（实测），地图出不来。
     *    高德要的是**真 div**（它内部会 `getElementsByTagName` / 查 `tagName`）。
     *    所以这里建一个占满父级的 div 挂进去，跟 uni 的渲染方式解耦。
     */
    const holder = document.createElement('div')
    holder.style.cssText = 'width:100%;height:100%'
    host.appendChild(holder)
    // 没定过位就落在**试点园区**（本地），不是 0,0（0,0 在海上）
    const c: [number, number] = [props.lon ?? 109.2134, props.lat ?? 34.3721]
    map = new ns.Map(holder, { zoom: props.lat === null ? 13 : 16, center: c })
    if (props.lat !== null && props.lon !== null) {
      ensureMarker(props.lat, props.lon)
      // ⚠️ 进来就带着坐标（编辑已有果园）→ 地名也要查出来，
      //    不然回显只有一串数字，用户不知道这是哪儿
      void geocode(props.lat, props.lon)
    }
    // ⚠️ 这里拿到的 `e.lnglat` 就是 uni 没往外传的那个东西
    map.on('click', (e) => {
      void onPick(e.lnglat.getLat(), e.lnglat.getLng())
    })
  } catch (e) {
    /**
     * ⚠️ **不要把底层异常原文抛给农户**。
     *    App 端没有高德 JS SDK（那是浏览器的），一进来必然 `AMap is undefined` ——
     *    界面上原来显示的是英文 `Cannot read property 'AMap' of undefined`，
     *    农户看不懂，也不知道下一步该干什么。英文原文只留 console。
     */
    const raw = e instanceof Error ? e.message : ''
    console.warn('[AmapPick] 地图初始化失败：', raw)
    mapErr.value = /AMap|document|window/i.test(raw) ? '这个版本不能在地图上点选位置' : '地图没加载出来'
  }
})

// 外部改了坐标（比如"用当前位置"）→ 地图跟着走 + 补查地名
// 自己 pick 回来的坐标不再补查（`selfPick` 挡住这一次回环请求）
watch(
  () => [props.lat, props.lon] as const,
  ([la, lo]) => {
    if (la === null || lo === null) return
    moveTo(la, lo)
    if (selfPick) {
      selfPick = false
      return
    }
    void geocode(la, lo)
  }
)

/** 卸载时销毁地图实例并清掉自己塞进去的 div，否则切页面会漏内存 */
onBeforeUnmount(() => {
  // ⚠️ 不销毁会漏内存 —— 切几次页面就能看出来
  map?.destroy()
  // 连带把塞进去的那个 div 也清掉，不留孤儿节点
  const h = domOf(boxEl.value)
  if (h) h.innerHTML = ''
  map = null
  marker = null
  ns = null
})

/** 右下角那串坐标文本；`null` = 还没选位置，模板显示"还没选位置（可以跳过）" */
const coordText = computed(() =>
  props.lat !== null && props.lon !== null
    ? `${props.lat.toFixed(5)}, ${props.lon.toFixed(5)}`
    : null
)
</script>

<template>
  <view class="ap">
    <!-- ① 搜地址。⚠️ 这是**农户唯一自己就能完成**的输入方式 —— 他们说的是地名不是坐标 -->
    <view v-if="CAN_MAP" class="ap-s">
      <input
        v-model="kw"
        class="input ap-in"
        placeholder="搜地址，如：某某街道"
        placeholder-class="ph"
        confirm-type="search"
        @confirm="doSearch"
      />
      <view hover-class="pressed-shrink" class="ap-go" :class="{ dim: searching || !kw.trim() }" @click="searching ? null : doSearch()">
        <text>{{ searching ? '搜索中…' : '搜索' }}</text>
      </view>
    </view>
    <view v-if="hits.length" class="ap-hits">
      <view hover-class="pressed" v-for="(h, i) in hits" :key="i" class="ap-hit" @click="choosePlace(h)">
        <text class="ap-hit-n">{{ h.name }}</text>
        <text v-if="h.address" class="ap-hit-a">{{ h.address }}</text>
      </view>
    </view>
    <view v-else-if="searched && !searching" class="ap-none">
      <text>没搜到这个地名。换个说法试试，或者直接在地图上点</text>
    </view>

    <!-- ② 地图。⚠️ 没 key 就如实说，不摆灰框 -->
    <view v-if="!CAN_MAP" class="ap-na">
      <Icon name="info" :size="16" />
      <text class="ap-na-t">还没配地图 key，先用「使用当前位置」</text>
    </view>
    <view v-else-if="mapErr" class="ap-na">
      <Icon name="info" :size="16" />
      <text class="ap-na-t">{{ mapErr }}。可以先用「使用当前位置」</text>
    </view>
    <view v-show="CAN_MAP && !mapErr" ref="boxEl" class="ap-map" :style="{ height }" />

    <!-- ③ 选中结果回显。⚠️ 没选之前**说什么都没有**，不编地名 -->
    <view class="ap-r">
      <view v-if="coordText" class="ap-r-row">
        <Icon name="source" :size="15" />
        <text class="ap-r-t">{{ addrLoading ? '正在查地名…' : (addr ?? '没查到地名') }}</text>
      </view>
      <text class="ap-coord">{{ coordText ?? '还没选位置（可以跳过）' }}</text>
      <text v-if="coordText" class="ap-hint">不对的话直接在地图上点一下改</text>
    </view>
  </view>
</template>

<style scoped>
  .ap-s {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .ap-in {
    flex: 1;
  }
  .ap-go {
    flex: none;
    padding: 10px 16px;
    border-radius: 12px;
    background: var(--primary);
    color: #fff;
    font-size: 15px;
    font-weight: 600;
    transition: opacity var(--dur-tap) ease;
  }
  .ap-go:active {
    opacity: 0.72;
  }
  .ap-go.dim {
    opacity: 0.45;
  }
  .ap-hits {
    margin-top: 8px;
    border-radius: 12px;
    overflow: hidden;
    background: var(--card);
    border: 1px solid var(--line);
  }
  .ap-hit {
    padding: 11px 13px;
    border-bottom: 1px solid var(--line);
    transition: background var(--dur-tap) ease;
  }
  .ap-hit:last-child {
    border-bottom: none;
  }
  .ap-hit:active {
    background: var(--soft);
  }
  .ap-hit-n {
    display: block;
    font-size: 15px;
    font-weight: 600;
    color: var(--ink);
  }
  .ap-hit-a {
    display: block;
    font-size: 13px;
    color: var(--faint);
    margin-top: 2px;
  }
  .ap-none {
    margin-top: 8px;
    font-size: 13px;
    color: var(--faint);
  }
  .ap-na {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-top: 10px;
    padding: 14px 13px;
    border-radius: 12px;
    background: var(--soft);
    color: var(--faint);
  }
  .ap-na-t {
    font-size: 14px;
    line-height: 1.5;
  }
  .ap-map {
    width: 100%;
    margin-top: 10px;
    border-radius: var(--r-btn);
    overflow: hidden;
  }
  .ap-r {
    margin-top: 10px;
    padding: 12px 13px;
    border-radius: 12px;
    background: var(--soft);
  }
  .ap-r-row {
    display: flex;
    align-items: flex-start;
    gap: 6px;
  }
  .ap-r-t {
    flex: 1;
    font-size: 15px;
    font-weight: 600;
    color: var(--ink);
    line-height: 1.45;
  }
  .ap-coord {
    display: block;
    font-size: 13px;
    color: var(--faint);
    margin-top: 4px;
  }
  .ap-hint {
    display: block;
    font-size: 12px;
    color: var(--faint);
    margin-top: 3px;
  }
</style>
