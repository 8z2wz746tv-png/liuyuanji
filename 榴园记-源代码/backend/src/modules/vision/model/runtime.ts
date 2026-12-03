/**
 * 【模型 API】运行时：会话懒加载/缓存、模型是否在、跑一次推理。
 *
 * ⚠️ 这一层**不认识业务词**（"期别""病害"），只认 `VISION_MODELS` 里的规格。
 *    ⚠️ 失败时清会话缓存：一次失败不能被永久记住（否则之后每张图都报"模型没加载"）。
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import * as ort from 'onnxruntime-node'

import type { VisionModelSpec } from '@shiliu/contracts'

import { centerCropResize, letterbox } from './preprocess.ts'

/** 模型目录。默认 `backend/models/`（不进 git）；部署时复制或用 `VISION_MODEL_DIR` 指过去 */
export const MODEL_DIR =
  process.env.VISION_MODEL_DIR ?? resolve(import.meta.dirname, '../../../../models')

export class ModelRuntime {
  private readonly sessions = new Map<string, Promise<ort.InferenceSession>>()

  present(specs: VisionModelSpec[]): { ok: boolean; missing: string[] } {
    const missing = specs.map((s) => this.fileOf(s)).filter((f) => !existsSync(f))
    return { ok: missing.length === 0, missing }
  }

  fileOf(spec: VisionModelSpec): string {
    return resolve(MODEL_DIR, spec.serverFile)
  }

  /** 读图 → 预处理 → 跑一次 → 返回第一个输出张量。异常向上抛（由门面翻译） */
  async run(spec: VisionModelSpec, raw: Buffer): Promise<ort.Tensor> {
    const session = await this.sessionOf(spec)
    const input =
      spec.preprocess === 'letterbox'
        ? await letterbox(raw, spec.inputSize)
        : await centerCropResize(raw, spec.inputSize)
    const out = await session.run({ images: input })
    const t = out.output0
    if (t === undefined) throw new Error(`模型没有返回 output0：${spec.serverFile}`)
    return t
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
