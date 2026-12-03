/**
 * 【模型 API】训练师交付给后端的**唯一入口**：后端只 import 这个文件，不碰 onnxruntime、sharp、张量。
 *
 * 文件内四块，面对外、底在内：
 *   ① `MODEL_DIR`    权重放哪（`VISION_MODEL_DIR` 可覆盖）
 *   ② 对外三个函数   health / warmup / infer
 *   ③ 会话运行时     `ModelRuntime`，懒加载 + 缓存
 *   ④ 输出解码       `decodeTree` / `decodeClose`
 *
 * 预处理留在 `./preprocess.ts`：那是能独立单测的纯函数，跟有状态的运行时不是一回事。
 *
 * 契约：`infer()` 不读库、不认识"期别/病害"、**不抛异常**；失败返回 `ok:false` + reason。
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import * as ort from 'onnxruntime-node'

import {
  DISEASE_CLASSES,
  PHENOLOGY_BOX_MIN_SCORE,
  PHENOLOGY_NMS_IOU,
  VISION_MODELS,
  decodeYolo,
  type LetterboxFit,
  type VisionDetection,
  type VisionMode,
  type VisionModelSpec,
} from '@shiliu/contracts'

import { centerCropResize, letterbox } from './preprocess.ts'

/* ────────────────────── ① 模型目录 ────────────────────── */

/**
 * 模型目录。默认 `backend/models/`（权重不进 git）；部署时复制或用 `VISION_MODEL_DIR` 指过去。
 *
 * ⚠️ `import.meta.dirname` 是**本文件所在目录**（`.../vision/model/`），向上四层才到 `backend/`。
 *    改文件位置必须同步改层数 —— 改错的表现是「模型明明在、却报找不到」，不报语法错。
 * ⚠️ 它是 `const`，模块首次加载时求值一次：运行中改环境变量不生效，要重启进程。
 */
export const MODEL_DIR =
  process.env.VISION_MODEL_DIR ?? resolve(import.meta.dirname, '../../../../models')

/* ────────────────────── ② 对外类型与函数 ────────────────────── */

export interface ModelDetection {
  cls: number
  score: number
  box: VisionDetection['box']
}

export type ModelOutput =
  /**
   * 检测结果。`fit` 是这次 letterbox 的缩放比/灰边 —— 框坐标是模型输入边长下的像素，
   * **离开 fit 就没法换算回原图**，所以一起交出去。
   */
  | { ok: true; mode: 'tree'; detections: ModelDetection[]; fit: LetterboxFit }
  | { ok: true; mode: 'close'; probs: number[] }
  | { ok: false; reason: 'model_missing' | 'runtime_error' | 'bad_output'; detail?: string }

/** 模型在不在（健康检查/启动时用） */
export function health(): { ready: boolean; missing: string[] } {
  const r = runtime.present([VISION_MODELS.tree, VISION_MODELS.close])
  return { ready: r.ok, missing: r.missing }
}

/**
 * 预热：加载两个会话，避免现场第一张图等 1 秒。
 *
 * ⚠️ 预热失败**吞掉是对的**：它是性能优化，不是正确性依赖。真原因会在 `infer` 里如实返回。
 */
export async function warmup(): Promise<void> {
  for (const spec of [VISION_MODELS.tree, VISION_MODELS.close]) {
    try {
      await runtime.run(spec, await placeholderImage(spec.inputSize))
    } catch {
      // 预热失败不影响正式调用（真正的原因会在 infer 里如实返回）
    }
  }
}

/** 一张图的字节 → 模型原始结果 */
export async function infer(raw: Buffer, mode: VisionMode): Promise<ModelOutput> {
  const spec = VISION_MODELS[mode]
  try {
    const t = await runtime.run(spec, raw)
    if (mode === 'tree') {
      // 整树模式一定走 letterbox；没有 fit 说明规格配错了，别硬编一个框出来
      if (t.fit === null) return { ok: false, reason: 'bad_output', detail: '整树模式缺少 letterbox 参数' }
      return { ok: true, mode, detections: decodeTree(t.tensor), fit: t.fit }
    }
    const probs = decodeClose(t.tensor)
    if (probs.length !== DISEASE_CLASSES.length) {
      return { ok: false, reason: 'bad_output', detail: `分类输出 ${probs.length} 类，词表 ${DISEASE_CLASSES.length} 类` }
    }
    if (mode === 'close') return { ok: true, mode, probs }
    return { ok: false, reason: 'bad_output' }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return msg.includes('找不到模型')
      ? { ok: false, reason: 'model_missing', detail: msg }
      : { ok: false, reason: 'runtime_error', detail: msg }
  }
}

/* ══════════════════ 以下内部实现，不导出 ══════════════════ */

/**
 * 跑一次的输出。
 *
 * ⚠️ `fit` 只有检测（letterbox）才有：框是在缩放+灰边之后的画布上算的，
 *    要换算回原图必须带上它。分类走中心裁，整图一个标签、没有框，所以是 `null`。
 */
interface RunOutput {
  tensor: ort.Tensor
  fit: LetterboxFit | null
}

/**
 * 运行时：会话懒加载/缓存、模型是否在、跑一次推理。
 *
 * ⚠️ 这一层**不认识业务词**（"期别""病害"），只认 `VISION_MODELS` 里的规格。
 * ⚠️ 失败时清会话缓存：一次失败不能被永久记住（否则之后每张图都报"模型没加载"）。
 * ⚠️ **不导出** —— 导出就等于允许再 `new` 一套，两个 16MB 的模型被加载两次。
 */
class ModelRuntime {
  private readonly sessions = new Map<string, Promise<ort.InferenceSession>>()

  present(specs: VisionModelSpec[]): { ok: boolean; missing: string[] } {
    const missing = specs.map((s) => this.fileOf(s)).filter((f) => !existsSync(f))
    return { ok: missing.length === 0, missing }
  }

  fileOf(spec: VisionModelSpec): string {
    return resolve(MODEL_DIR, spec.serverFile)
  }

  /**
   * 读图 → 预处理 → 跑一次 → 返回第一个输出张量（+ 检测模式的拟合参数）。
   * @param spec 模型规格（决定预处理方式与输入边长）
   * @param raw 图片字节
   * @returns 张量与 letterbox 参数（分类模式 `fit` 为 null）
   * @throws 模型没加载/没有 output0 —— 由上层门面翻译成 `INFERENCE_FAILED`
   */
  async run(spec: VisionModelSpec, raw: Buffer): Promise<RunOutput> {
    const session = await this.sessionOf(spec)
    let input: ort.Tensor
    let fit: LetterboxFit | null = null
    if (spec.preprocess === 'letterbox') {
      const lb = await letterbox(raw, spec.inputSize)
      input = lb.tensor
      fit = lb.fit
    } else {
      input = await centerCropResize(raw, spec.inputSize)
    }
    const out = await session.run({ images: input })
    const t = out.output0
    if (t === undefined) throw new Error(`模型没有返回 output0：${spec.serverFile}`)
    return { tensor: t, fit }
  }

  private sessionOf(spec: VisionModelSpec): Promise<ort.InferenceSession> {
    const key = spec.serverFile
    const hit = this.sessions.get(key)
    if (hit !== undefined) return hit

    const p = (async () => {
      const file = this.fileOf(spec)
      if (!existsSync(file)) {
        throw new Error(`找不到模型：${file}（先跑 npm run vision:models 或设 VISION_MODEL_DIR）`)
      }
      return await ort.InferenceSession.create(file, { executionProviders: ['cpu'] })
    })()
    p.catch(() => this.sessions.delete(key))
    this.sessions.set(key, p)
    return p
  }
}

/**
 * 整进程唯一一份运行时。`health()` / `infer()` 都从它拿会话。
 *
 * ⚠️ 定义在文件末尾、但被上面的函数引用：模块加载完才会有人调 `health()`/`infer()`，
 *    那时这个 `const` 已经赋值，不存在 TDZ 问题。
 */
const runtime = new ModelRuntime()

/**
 * 把检测张量解成框列表（已按分数排序、已做 NMS）。格式整理，不做业务判断。
 *
 * ⚠️ 要传输入边长：这个 onnx 的框坐标是 **0~1 归一化**（实测最大 0.993），
 *    解码层按量级判断后乘回 640。不传的话框会被当成"0.4 像素宽"，全挤在左上角。
 */
function decodeTree(t: ort.Tensor): VisionDetection[] {
  return decodeYolo(
    t.data as Float32Array,
    t.dims,
    PHENOLOGY_BOX_MIN_SCORE,
    PHENOLOGY_NMS_IOU,
    VISION_MODELS.tree.inputSize
  )
}

/** 把分类张量解成概率数组，顺序同 `DISEASE_CLASSES`。不判"够不够确定"，那是业务 */
function decodeClose(t: ort.Tensor): number[] {
  return Array.from(t.data as Float32Array)
}

/** 预热用的灰图（不读磁盘，避免因为示例图丢了而预热失败）。填充色与 letterbox 灰边同值 */
async function placeholderImage(size: number): Promise<Buffer> {
  const sharp = (await import('sharp')).default
  return await sharp({
    create: { width: size, height: size, channels: 3, background: { r: 114, g: 114, b: 114 } },
  })
    .jpeg()
    .toBuffer()
}
