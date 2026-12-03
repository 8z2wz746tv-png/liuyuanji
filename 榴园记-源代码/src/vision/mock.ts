import type { IdentifyErrorCode, IdentifyInput, IdentifyOutcome, VisionPort } from './types'
import { FAILURE_COPY } from '@/domain/errors'

/**
 * 识别端口的**桩**：端侧推理一行都没有，成功路径一律返回 `NOT_IMPLEMENTED`。
 *
 * ⚠️ 不许让它编结论。改之前它会给编造的果子和写死的期别/置信度，
 *    而界面横幅写着"识别是模型在公开数据集上的真实输出" —— 说的和做的对不上。
 * 唯一用途是「演示各种失败」（设置页强制错误码，好把拒答分支点一遍）。
 * 想看真实识别效果走拍照页的「示例照片」。
 */

/** 设置页的"演示开关"改这个值 */
export let forcedFailure: IdentifyErrorCode | null = null

/**
 * 设置页的"演示开关"：强制下一次识别返回某个错误码。
 *
 * @param code 目标错误码；null = 关掉开关。pages/capture 拿 store.demo.forceFailure 传进来
 * @sideEffect 改写模块内的 forcedFailure
 */
export function setForcedFailure(code: IdentifyErrorCode | null): void {
  forcedFailure = code
}

// 当前仓库内除 index.ts 的 re-export 外无调用点：真正跑的是 server/local 两套引擎
export const mockVision: VisionPort = {
  isMock: true,

  async identify(_input: IdentifyInput): Promise<IdentifyOutcome> {
    // 故意留一点延迟，好让"识别中"这个状态真的能被看到
    await new Promise((r) => setTimeout(r, 350))

    // 演示开关：强制某一种失败，用来把每条拒答分支点一遍
    if (forcedFailure) {
      const c = FAILURE_COPY[forcedFailure]
      return { ok: false, code: forcedFailure, message: c.message, hint: c.hint }
    }

    // ⚠️ **成功路径没有**。这里不许造一个像模像样的结果出来。
    const c = FAILURE_COPY.NOT_IMPLEMENTED
    return { ok: false, code: 'NOT_IMPLEMENTED', message: c.message, hint: c.hint }
  },
}
