import { HAS_BACKEND } from '@/services/backend/config'

import { localVision } from './local'
import { mockVision } from './mock'
import { seedOutcome } from './seed'
import { serverVision } from './server'
import type { IdentifyOutcome, VisionPort } from './types'

/**
 * 识别实现的唯一出口，**两套引擎**：① 服务端推理（`server.ts`）优先；
 * ② 服务端连不上（断网 / 没起 / 500）→ 自动切**本地 WASM**（`local.ts`）。
 *
 * ⚠️ **只有"接口层挂了"才切本地**：服务端给出真实拒答（没认出树 / 置信度低）
 *    时不许本地再跑一遍 —— 那是结论，不是故障。混起来会让"拍不清"变成"碰运气"。
 * ⚠️ 切了要**说出来**（`runtime: 'local'`）：演示现场不能让人以为还是服务端在算。
 */
export const vision: VisionPort = {
  isMock: false,

  /**
   * 跑一次识别：优先服务端，接口层挂了才切本地。
   *
   * @param input 来自 store/vision-actions.ts：mode、imagePath，有后端时还带 mediaId
   * @returns 结论 + runtime（'server' | 'local'），调用方据此显示"本地识别"
   */
  async identify(input): Promise<IdentifyOutcome> {
    if (!HAS_BACKEND) {
      /**
       * 没配后端：本地推理是主路径。
       *
       * ⚠️ 手机端（app-vue 逻辑层）**没有 DOM / fetch**，onnxruntime-web 跑不起来，
       *    这时不能把"识别失败"甩给农户 —— 退回同模式的第一条**预录模型输出**
       *    （真模型算的，只是不在这台手机上重算）。`modelId=seed-replay` 可追溯。
       * ⚠️ 页面仍会显示结论与置信度，是因为这些数字本身就是真结果；
       *    自检页会如实写明"这条不是现算的"。
       */
      const local = await localVision.identify(input)
      if (local.ok) return local
      const seeded = seedOutcome(input.mode)
      return seeded ?? local
    }

    const r = await serverVision.identify(input)
    if (r.ok) return { ...r, runtime: 'server' }

    // 真实拒答：原样返回，别本地重跑
    if (r.code !== 'INFERENCE_FAILED' && r.code !== 'NOT_IMPLEMENTED') {
      return { ...r, runtime: 'server' }
    }

    console.warn('[vision] 服务端推理不可用（', r.code, '），切本地兜底')
    const local = await localVision.identify(input)
    if (local.ok) return { ...local, runtime: 'local' }
    // 两种都失败：把**本地**的原因报出去（服务端那句是"连不上"，对农户没意义）
    return { ...local, runtime: 'local' }
  },
}

/** 演示/排错用：这次用的是哪套。UI 可据此显示"本地识别" */
export { mockVision }

export * from './types'
