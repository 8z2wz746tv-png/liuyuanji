/**
 * **本地（浏览器/WebView）推理** —— 后端连不上时的兜底。
 *
 * ⚠️ 用 WASM 不用 WebGL：现场机器五花八门，WebGL 有驱动兼容问题；WASM 慢些但
 *    一定能跑 —— 兜底要的是确定性。**单线程**：多线程要 COOP/COEP 头，静态服务没有。
 * ⚠️ 预处理与解码跟服务端共用 contracts 的那份：算错一处就是"同一模型两种答案"，
 *    而且不报错。
 */
import {
  VISION_MODELS,
  DISEASE_CLASSES,
  DISEASE_INPUT_SIZE,
  DISEASE_MIN_CONFIDENCE,
  PHENOLOGY_BOX_MIN_SCORE,
  PHENOLOGY_CLASSES,
  PHENOLOGY_INPUT_SIZE,
  PHENOLOGY_MIN_CONFIDENCE,
  PHENOLOGY_NMS_IOU,
  VISION_LETTERBOX_PAD,
  decodeYolo,
  topClass,
  unletterboxBox,
  type DiseaseClassKey,
  type LetterboxFit,
} from '@shiliu/contracts'

import { FAILURE_COPY, type IdentifyErrorCode } from '@/domain/errors'
import { isStageId } from '@/domain/stages'
import { assetUrl, imageSrcFor, readAssetBytes } from './model-assets'

import type { BoxHit, FruitDefect } from '@/domain/fruits'
import type { IdentifyOutcome, VisionPort } from './types'

/**
 * 静态资源目录。
 *
 * ⚠️ 走 `domain/asset.ts` 的 `staticUrl()` 而不是 `import.meta.env.BASE_URL`：
 *    App 里 `BASE_URL` 是 `/`，拼出来是 `/static/...` —— 在 `file://` 页面下会指到
 *    **文件系统根**，模型与 wasm 全部 404（且只在真机上暴露）。
 *    `staticUrl` 已经按端处理成"App 相对 / H5 根绝对"。
 */
const ORT_WASM_DIR = assetUrl('static/ort')

function fail(code: IdentifyErrorCode): IdentifyOutcome {
  const c = FAILURE_COPY[code]
  return { ok: false, code, message: c.message, hint: c.hint }
}

/** 拒答但模型跑过（没认出树 / 置信度低）。`INFERENCE_FAILED` 不走这里 */
function abstain(code: IdentifyErrorCode, mode: 'tree' | 'close'): IdentifyOutcome {
  const id = mode === 'tree' ? 'yolo11n-phenology' : 'yolo11n-cls-disease'
  return { ...fail(code), modelId: id, modelVersion: 'onnx-fp32-local' }
}

/**
 * onnxruntime 的 UMD 构建（`window.ort`）。
 *
 * ⚠️ **不用 `import('onnxruntime-web')`**：ESM 版内部用动态 import 找 wasm 胶水，
 *    Vite 会把那个 specifier 改坏，运行时抛
 *    `Failed to resolve module specifier '..-node_modules-...'`（实测踩过）。
 *    脚本方式完全不经过打包器，代价是少一点 tree-shaking —— 兜底方案要的是能跑。
 */
interface OrtTensor {
  data: Float32Array | Uint8Array | BigInt64Array
  dims: readonly number[]
}
interface OrtApi {
  env: { wasm: { wasmPaths: string; numThreads: number; wasmBinary?: ArrayBuffer | Uint8Array } }
  Tensor: new (type: 'float32', data: Float32Array, dims: readonly number[]) => unknown
  InferenceSession: {
    create: (buf: ArrayBuffer, opts?: { executionProviders?: string[] }) => Promise<{
      run: (feeds: Record<string, unknown>) => Promise<Record<string, OrtTensor | undefined>>
    }>
  }
}
type OrtSession = Awaited<ReturnType<OrtApi['InferenceSession']['create']>>

/** ort 的 UMD 构建挂在全局。**不读 `window`**：逻辑层没有 window，直接用 globalThis */
function globalOrt(): OrtApi | undefined {
  return (globalThis as unknown as { ort?: OrtApi }).ort
}

let ortLoading: Promise<OrtApi> | null = null
const sessions = new Map<string, Promise<OrtSession>>()

/** 加载 `ort.min.js`（只一次）。失败要能说清"是资源没打包" */
async function ort(): Promise<OrtApi> {
  ortLoading ??= (async () => {
    const ready = globalOrt()
    if (ready !== undefined) return await configure(ready)
    await new Promise<void>((resolve, reject) => {
      const el = document.createElement('script')
      el.src = `${ORT_WASM_DIR}/ort.wasm.min.js`
      el.async = true
      el.onload = () => resolve()
      el.onerror = () => reject(new Error(`本地推理运行时没打包（${el.src} 取不到）`))
      document.head.appendChild(el)
    })
    const loaded = globalOrt()
    if (loaded === undefined) throw new Error('ort.wasm.min.js 加载了但没挂到全局 ort')
    return await configure(loaded)
  })()
  // 失败就清缓存，不然一次失败会被永久记住
  ortLoading.catch(() => { ortLoading = null })
  return ortLoading
}

/**
 * 配好 ort 的 wasm 来源。
 *
 * ⚠️ **优先把 wasm 字节直接塞进去**（`wasmBinary`）：App 的页面在 `file://` 下，
 *    ort 自己那次 `fetch('...wasm')` 会被 WebView 拦，表现是"运行时加载失败"。
 * ⚠️ 塞不进去才退回 URL（H5 走这条，静态目录同源可取）。
 */
async function configure(m: OrtApi): Promise<OrtApi> {
  // ⚠️ 单线程（原因见文件头：多线程要 COOP/COEP 头）
  m.env.wasm.numThreads = 1
  try {
    const { bytes } = await readAssetBytes('static/ort/ort-wasm-simd-threaded.wasm')
    m.env.wasm.wasmBinary = bytes
  } catch (e) {
    console.warn('[ort] wasm 字节读不到，改走 URL：', e instanceof Error ? e.message : e)
    // ⚠️ 结尾必须有 `/`：ort 会自己拼 `ort-wasm-simd-threaded.wasm`
    m.env.wasm.wasmPaths = `${ORT_WASM_DIR}/`
  }
  return m
}

async function sessionOf(kind: 'tree' | 'close') {
  const key = kind
  const cached = sessions.get(key)
  if (cached !== undefined) return cached
  const p = (async () => {
    const m = await ort()
    /**
     * ⚠️ 用 `readAssetBytes` 而不是裸 `fetch`：App 的页面在 `file://` 下，
     *    fetch 读包内文件可能被 WebView 拦（图标能显示不代表 fetch 能读）。
     *    这个函数内部会先 fetch、失败再走 plus.io，并把生效通道报回来。
     */
    const { bytes } = await readAssetBytes(`static/models/${VISION_MODELS[kind].assetFile}`)
    return await m.InferenceSession.create(bytes, { executionProviders: ['wasm'] })
  })()
  sessions.set(key, p)
  // ⚠️ 失败了要把缓存清掉，否则一次失败会被永久记住、之后不再重试
  p.catch(() => sessions.delete(key))
  return p
}

/**
 * 把图片地址画成 canvas 的可读位图。H5 是 blob:/静态路径，App 是临时文件。
 *
 * ⚠️ App 的 `_doc/...` 直接给 `src` 读不出来，必须经 `imageSrcFor` 转成 `file://`。
 */
async function loadImage(path: string): Promise<HTMLImageElement> {
  return await new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`图片读不出来：${path}`))
    img.src = imageSrcFor(path)
  })
}

function makeCanvas(w: number, h: number): { ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (ctx === null) throw new Error('拿不到 canvas 2d 上下文')
  return { ctx }
}

/** HWC(RGBA) → NCHW(float32, /255)。**不加 ImageNet 均值方差**（训练时没加） */
function toNchw(rgba: Uint8ClampedArray, w: number, h: number): Float32Array {
  const px = w * h
  const f = new Float32Array(3 * px)
  for (let i = 0; i < px; i++) {
    f[i] = rgba[i * 4]! / 255
    f[px + i] = rgba[i * 4 + 1]! / 255
    f[2 * px + i] = rgba[i * 4 + 2]! / 255
  }
  return f
}

/** letterbox：等比缩放到长边 size，空边填灰 114，居中（与服务端逐像素同构） */
function letterbox(img: HTMLImageElement, size: number): { data: Float32Array; fit: LetterboxFit } {
  const { ctx } = makeCanvas(size, size)
  ctx.fillStyle = `rgb(${VISION_LETTERBOX_PAD},${VISION_LETTERBOX_PAD},${VISION_LETTERBOX_PAD})`
  ctx.fillRect(0, 0, size, size)
  const scale = Math.min(size / img.width, size / img.height)
  const w = Math.round(img.width * scale)
  const h = Math.round(img.height * scale)
  const padX = Math.round((size - w) / 2)
  const padY = Math.round((size - h) / 2)
  ctx.drawImage(img, padX, padY, w, h)
  return {
    data: toNchw(ctx.getImageData(0, 0, size, size).data, size, size),
    // 框要画回原图就得有这三个数：原图多大、缩了多少、灰边多宽
    fit: { origW: img.width, origH: img.height, scale, drawW: w, drawH: h, padX, padY },
  }
}

/** 短边缩到 size 再中心裁（等价 ultralytics 的 Resize + CenterCrop） */
function centerCropCover(img: HTMLImageElement, size: number): Float32Array {
  const { ctx } = makeCanvas(size, size)
  const scale = Math.max(size / img.width, size / img.height)
  const w = img.width * scale
  const h = img.height * scale
  ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h)
  return toNchw(ctx.getImageData(0, 0, size, size).data, size, size)
}

export const localVision: VisionPort = {
  isMock: false,

  /**
   * 用 WASM 版 onnxruntime 在本地跑一次推理（兜底路径）。
   *
   * @param input 只用 imagePath；来自 vision/index.ts 在服务端接口层挂掉时的切换
   * @returns 成功带 stage/confidence 与模型标识（version 固定 onnx-fp32-local）；
   *   失败返回 INFERENCE_FAILED 或拒答码，**不裸抛**
   */
  async identify(input) {
    // ⚠️ 没有 canvas 就没有本地推理。App 原生端（非 H5）走的是 uni 的 canvas API，
    //    这里如实说"这条兜底路走不了"，不假装成"没认出树"
    if (typeof document === 'undefined') {
      console.warn('[vision] 本地兜底需要 canvas，当前环境没有')
      return fail('INFERENCE_FAILED')
    }

    try {
      const img = await loadImage(input.imagePath)
      return input.mode === 'tree' ? await runTree(img) : await runClose(img)
    } catch (e) {
      // ⚠️ 不裸抛：这个端口的契约是"失败也给中文下一步"
      console.warn('[vision] 本地推理失败：', e instanceof Error ? e.message : e)
      return fail('INFERENCE_FAILED')
    }
  },
}

async function runTree(img: HTMLImageElement): Promise<IdentifyOutcome> {
  const m = await ort()
  const s = await sessionOf('tree')
  const lb = letterbox(img, PHENOLOGY_INPUT_SIZE)
  const out = await s.run({
    images: new m.Tensor('float32', lb.data, [1, 3, PHENOLOGY_INPUT_SIZE, PHENOLOGY_INPUT_SIZE]),
  })
  const o = out.output0
  if (o === undefined) return fail('INFERENCE_FAILED')

  // ⚠️ 传输入边长：这个 onnx 的框坐标是 0~1 归一化，解码层按量级判断后乘回 640
  const dets = decodeYolo(
    o.data as Float32Array,
    o.dims,
    PHENOLOGY_BOX_MIN_SCORE,
    PHENOLOGY_NMS_IOU,
    PHENOLOGY_INPUT_SIZE
  )
  if (dets.length === 0) return abstain('NOT_A_TREE', 'tree')
  let best = dets[0]!
  for (const d of dets) if (d.score > best.score) best = d
  if (best.score < PHENOLOGY_MIN_CONFIDENCE) return abstain('LOW_CONFIDENCE', 'tree')

  const stage = PHENOLOGY_CLASSES[best.cls]
  if (stage === undefined || !isStageId(stage)) return fail('INFERENCE_FAILED')
  // ⚠️ 框是 640 画布下的像素，先换回原图坐标再交给页面 —— 直接画会整体缩小并偏移
  const detections: BoxHit[] = dets.map((d) => ({
    box: unletterboxBox(d.box, lb.fit),
    score: Math.round(d.score * 1000) / 1000,
    stage: PHENOLOGY_CLASSES[d.cls] ?? null,
  }))
  return {
    ok: true,
    stage,
    confidence: Math.round(best.score * 1000) / 1000,
    boxes: dets.length,
    detections,
    fruits: [],
    modelId: 'yolo11n-phenology',
    modelVersion: 'onnx-fp32-local',
  }
}

async function runClose(img: HTMLImageElement): Promise<IdentifyOutcome> {
  const m = await ort()
  const s = await sessionOf('close')
  const data = centerCropCover(img, DISEASE_INPUT_SIZE)
  const out = await s.run({
    images: new m.Tensor('float32', data, [1, 3, DISEASE_INPUT_SIZE, DISEASE_INPUT_SIZE]),
  })
  const o = out.output0
  if (o === undefined) return fail('INFERENCE_FAILED')

  const top = topClass(o.data as Float32Array)
  if (top === null || o.data.length !== DISEASE_CLASSES.length) return fail('INFERENCE_FAILED')
  if (top.confidence < DISEASE_MIN_CONFIDENCE) return abstain('LOW_CONFIDENCE', 'close')

  const cls = DISEASE_CLASSES[top.index]!
  // ⚠️ 类型收窄：`healthy` 不在缺陷词表里，健康 = 空数组（判过了没病）
  const defects: FruitDefect[] = isHealthy(cls) ? [] : [cls as FruitDefect]
  return {
    ok: true,
    stage: null,
    confidence: Math.round(top.confidence * 1000) / 1000,
    boxes: 0,
    // 分类器整图一个标签，没有框
    detections: [],
    fruits: [
      {
        stage: null,
        // ⚠️ 本地分类器同样不判大小/直径，**给 null**（不编 0）
        sizeGrade: null,
        diameterMm: null,
        defects,
        box: { x: 0, y: 0, w: 1, h: 1 },
        confidence: Math.round(top.confidence * 1000) / 1000,
      },
    ],
    modelId: 'yolo11n-cls-disease',
    modelVersion: 'onnx-fp32-local',
  }
}

function isHealthy(c: DiseaseClassKey): boolean {
  return c === 'healthy'
}
