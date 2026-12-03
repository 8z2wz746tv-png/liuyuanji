<script setup lang="ts">
/**
 * 本机自检 —— 真机上"到底哪一环不通"的现场判据。
 *
 * ⚠️ 为什么需要这一页：纯演示版不连服务器，出问题时界面只会说"识别失败"，
 *    而真实原因可能是 ① 模型没打进包 ② fetch 读不了 file:// ③ wasm 没加载
 *    ④ 相机给的临时路径读不出来。这四种在电脑上完全复现不了，
 *    只能靠真机把每一步摊开看。
 */
import { onMounted, ref } from 'vue'
import { VISION_MODELS } from '@shiliu/contracts'

import V2Nav from '@/components/V2Nav.vue'
import { DEMO_SEED, DEMO_SEED_IMAGES } from '@/fixtures/demoSeed'
import { HAS_BACKEND } from '@/services/backend/config'
import { apiBase } from '@/services/backend/endpoint'
import { localVision } from '@/vision/local'
import { capabilities, probeAsset } from '@/vision/model-assets'

interface Row {
  k: string
  v: string
  /** 这条是不是失败 —— 只影响配色，不改变文案 */
  bad?: boolean
}

const env = ref<Row[]>([])
const caps = ref<Row[]>([])
const assets = ref<Row[]>([])
const infer = ref<Row[]>([])
const busy = ref(false)

/** @returns 当前平台标识（h5 / app / 其它），取不到给"未知" */
function platform(): string {
  try {
    const i = uni.getSystemInfoSync() as { uniPlatform?: string }
    return i.uniPlatform ?? '未知'
  } catch {
    return '未知'
  }
}

/** @returns 当前页面地址。App 下是 file://，H5 下是 http:// —— 判断资源能不能读的关键线索 */
function href(): string {
  try {
    return typeof location === 'undefined' ? '—' : location.href
  } catch {
    return '—'
  }
}

function fillEnv(): void {
  env.value = [
    { k: '运行平台', v: platform() },
    { k: '页面地址', v: href() },
    { k: '连后端', v: HAS_BACKEND ? `是 · ${apiBase()}` : '否 · 纯本地演示' },
    // ⚠️ 演示版的资讯/政策/行情是内置示例，不是后台发布的 —— 只在这一页说明，不上首页
    { k: '资讯与行情', v: HAS_BACKEND ? '来自后台签名包' : '内置示例内容', bad: !HAS_BACKEND },
  ]
}

/**
 * 逐个读包内资源。
 *
 * @sideEffect 结果写进 `assets`（含实际生效的读取通道与耗时）
 */
async function probeAssets(): Promise<void> {
  assets.value = []
  const files: { name: string; path: string }[] = [
    { name: '整树模型', path: `static/models/${VISION_MODELS.tree.assetFile}` },
    { name: '近景模型', path: `static/models/${VISION_MODELS.close.assetFile}` },
    { name: 'ort 运行时', path: 'static/ort/ort.wasm.min.js' },
  ]
  for (const f of files) {
    const { attempts, ok } = await probeAsset(f.path)
    const hit = attempts.find((a) => a.ok)
    if (ok && hit !== undefined) {
      assets.value.push({ k: f.name, v: `通 · ${hit.channel} · ${hit.detail}` })
    } else {
      // ⚠️ 失败必须把**每条通道的原因**都摊开：只说"读不出来"等于没说
      const why = attempts.map((a) => `${a.channel.split(' ')[0]}→${a.detail}`).join('；')
      assets.value.push({ k: f.name, v: `失败 · ${why}`, bad: true })
    }
  }
}

/**
 * 拿一张包内示例照片真跑一次本地推理。
 *
 * @sideEffect 结果写进 `infer`（结论 / 耗时 / 模型标识）
 */
async function runInfer(): Promise<void> {
  if (busy.value) return
  busy.value = true
  infer.value = []
  const sample = DEMO_SEED.find((x) => x.mode === 'tree')
  const t0 = Date.now()
  const r = await localVision.identify({
    mode: 'tree',
    imagePath: `${DEMO_SEED_IMAGES}${sample?.id ?? ''}.jpg`,
  })
  const seeded = r.ok && r.modelId === 'seed-replay'
  infer.value = [
    { k: '结论', v: r.ok ? `${r.stage ?? '—'} · 置信度 ${r.confidence ?? '—'}` : `失败 · ${r.code ?? '未知'}`, bad: !r.ok },
    { k: '耗时', v: `${Date.now() - t0}ms` },
    { k: '模型', v: `${r.modelId ?? '—'} / ${r.modelVersion ?? '—'}`, bad: seeded },
    { k: '提示', v: r.ok ? (seeded ? '端内没跑，回放的是预录真结果（拍照识别仍可用）' : '本地推理正常，拍照识别可用') : (r.hint ?? '看上面这条失败信息') },
  ]
  busy.value = false
}

/** 重新跑一遍全部检测 */
async function rerun(): Promise<void> {
  fillEnv()
  caps.value = capabilities()
  await probeAssets()
  await runInfer()
}

onMounted(() => {
  void rerun()
})
</script>

<template>
  <view class="page">
    <V2Nav title="本机自检" />

    <scroll-view class="scroll" scroll-y>
      <view class="body">
        <text class="lead">这一页用来确认这台手机上「模型能不能读、推理能不能跑」。连不上服务器时，先看这里。</text>

        <view class="card">
          <text class="card-t">运行环境</text>
          <view v-for="r in env" :key="r.k" class="row">
            <text class="row-k">{{ r.k }}</text>
            <text class="row-v">{{ r.v }}</text>
          </view>
        </view>

        <view class="card">
          <text class="card-t">逻辑层能力（跑 vue 的这一侧）</text>
          <view v-for="r in caps" :key="r.k" class="row">
            <text class="row-k">{{ r.k }}</text>
            <text class="row-v" :class="{ bad: r.v === '无' }">{{ r.v }}</text>
          </view>
          <text class="card-h">没有 document 就没有 canvas，端内 WASM 推理必然跑不起来 —— 这一栏是判据。</text>
        </view>

        <view class="card">
          <text class="card-t">包内资源</text>
          <view v-for="r in assets" :key="r.k" class="row">
            <text class="row-k">{{ r.k }}</text>
            <text class="row-v" :class="{ bad: r.bad }">{{ r.v }}</text>
          </view>
          <text v-if="assets.length === 0" class="row-v">正在读取…</text>
        </view>

        <view class="card">
          <text class="card-t">本地推理（示例照片）</text>
          <view v-for="r in infer" :key="r.k" class="row">
            <text class="row-k">{{ r.k }}</text>
            <text class="row-v" :class="{ bad: r.bad }">{{ r.v }}</text>
          </view>
          <text v-if="infer.length === 0" class="row-v">{{ busy ? '正在推理（首次要加载模型，可能几秒）…' : '未运行' }}</text>
        </view>

        <view class="go" :class="{ dim: busy }" hover-class="pressed-shrink" @click="busy ? null : rerun()">
          <text>{{ busy ? '检测中…' : '重新检测' }}</text>
        </view>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
.page {
  height: 100vh;
  display: flex;
  flex-direction: column;
  background: transparent;
}
.scroll {
  flex: 1;
  overflow: hidden;
}
.body {
  padding: calc(var(--nav-h) + 8px) 16px 120px;
}
.lead {
  display: block;
  font-size: 15px;
  line-height: 1.5;
  color: var(--muted);
  margin-bottom: 12px;
}
.card {
  background: var(--card);
  border-radius: var(--r-btn);
  padding: 14px;
  margin-bottom: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: var(--shadow-card);
}
.card-t {
  font-size: 18px;
  font-weight: 700;
  color: var(--ink);
}
.row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.row-k {
  flex: none;
  width: 76px;
  font-size: 15px;
  color: var(--faint);
}
.row-v {
  flex: 1;
  min-width: 0;
  font-size: 15px;
  line-height: 1.45;
  color: var(--ink);
  word-break: break-all;
}
.row-v.bad {
  color: var(--garnet);
  font-weight: 600;
}
.go {
  height: 60px;
  border-radius: var(--r-btn);
  background: var(--primary);
  color: #ffffff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
  font-weight: 600;
  transition: transform var(--dur-tap) var(--ease);
}
.go.dim {
  opacity: 0.6;
}
.card-h {
  display: block;
  margin-top: 8px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--faint);
}
</style>
