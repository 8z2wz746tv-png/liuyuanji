/**
 * 【演示功能① · 拍照识别】 后端视觉识别的**门面**：读图 → 调模型 API → 业务判定 → 错误码。
 *
 * 结构（依赖只能向下）：
 * ```
 * service  ← 你在这里
 *   ├─ modes/tree.ts   物候：取最可信那颗 → 期别（业务判断）
 *   ├─ modes/close.ts  病害：取最高分 → 病害键（业务判断）
 *   ├─ model/index.ts  **训练师交付的模型 API**（预处理/推理/解码，不认识业务词）
 *   └─ types.ts        结果类型
 * ```
 *
 * ⚠️ 模型跑在**服务端**（App 只传图和显示），代价是没网不能识别 —— 这是
 *    演示期的有意取舍，不是遗漏。
 */
import { infer, health } from './model/index.ts'
import { classifyClose } from './modes/close.ts'
import { detectTree } from './modes/tree.ts'
import type { VisionResult } from './types.ts'

// ⚠️ 路由从 `service` 引这个类型（历史路径），这里再导出，别改成让路由引 types
export type { VisionResult } from './types.ts'

export interface VisionServiceDeps {
  /** 读出照片原始字节。由调用方注入（本地 fs / S3 两种存储） */
  readImage: (farmId: string, mediaId: string) => Promise<Buffer>
}

export class VisionService {
  private readonly deps: VisionServiceDeps

  constructor(deps: VisionServiceDeps) {
    this.deps = deps
  }

  /** 模型在不在。健康检查/启动时用 —— 缺模型要**明确说**，不能等第一次识别才炸 */
  modelsPresent(): { ok: boolean; missing: string[] } {
    const h = health()
    return { ok: h.ready, missing: h.missing }
  }

  /**
   * 识别一张已经上传的照片。
   *
   * ⚠️ 用 **mediaId 而不是重新传一次图**：拍照页本来就会把照片传到 `media` 表，
   *    这里直接按 id 读字节即可 —— 少一次传输，也不会出现"识别的图和存的图不是一张"。
   */
  async identify(
    ctx: { farmId: string },
    input: { mediaId: string; mode: 'tree' | 'close' }
  ): Promise<VisionResult> {
    let raw: Buffer
    try {
      raw = await this.deps.readImage(ctx.farmId, input.mediaId)
    } catch {
      // 照片读不出来算**推理失败**，不是"没认出树" —— 两者话术完全不同
      return { ok: false, code: 'INFERENCE_FAILED' }
    }

    const out = await infer(raw, input.mode)
    if (!out.ok) {
      console.warn('[vision] 模型层失败：', out.reason, out.detail ?? '')
      return { ok: false, code: 'INFERENCE_FAILED' }
    }
    return out.mode === 'tree' ? detectTree(out.detections) : classifyClose(out.probs)
  }
}
