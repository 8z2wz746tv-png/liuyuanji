/**
 * **服务端推理**的识别实现。
 *
 * ⚠️ 为什么不是端侧：端侧要写 uni-app 原生插件（TFLite + Android 代码 + 自定义基座），
 *    还要保证预处理跟训练逐像素一致 —— 那是独立工程。
 *    比赛演示选"模型在跑后端的那台机器上"，App 只传图和显示。
 *    **代价要写清楚**：没网就不能识别（文档里"离线可跑"因此是演示口径）。
 *
 * ⚠️ 这个文件**只管调接口 + 翻译成 `IdentifyOutcome`**：
 *    · 中文文案不在这里 —— 从 `FAILURE_COPY` 取（唯一出处）
 *    · 类别映射不在这里 —— 后端按 contracts 的 `PHENOLOGY_CLASSES` 解好了
 */
import { identifyImage } from '@/services/backend/entities'
import { FAILURE_COPY, type IdentifyErrorCode } from '@/domain/errors'
import { isStageId } from '@/domain/stages'
import type { FruitDefect } from '@/domain/fruits'

import { DISEASE_MODEL_INFO, PHENOLOGY_MODEL_INFO } from '@shiliu/contracts'

import type { IdentifyOutcome, VisionPort } from './types'

/** 后端给的错误码认不认。**认不出就是推理故障**，不许当成"没认出树"糊过去 */
const KNOWN: readonly IdentifyErrorCode[] = [
  'NOT_A_TREE',
  'NO_FRUIT_FOUND',
  'LOW_CONFIDENCE',
  'INFERENCE_FAILED',
  'NOT_IMPLEMENTED',
]

/** 后端的病害类别 → 缺陷词表。`healthy` 不在里面（健康 = `defects: []`） */
const DEFECT_KEYS: readonly FruitDefect[] = ['alternaria', 'anthracnose', 'bacterial_blight', 'cercospora']

function fail(code: IdentifyErrorCode): IdentifyOutcome {
  const c = FAILURE_COPY[code]
  return { ok: false, code, message: c.message, hint: c.hint }
}

/**
 * 拒答但**模型确实跑过**（没认出树 / 置信度低）——要记清是哪个模型拒的。
 * ⚠️ `INFERENCE_FAILED` 不走这里：那时模型没跑，不该挂模型名。
 */
function abstain(code: IdentifyErrorCode, mode: 'tree' | 'close'): IdentifyOutcome {
  const info = mode === 'tree' ? PHENOLOGY_MODEL_INFO : DISEASE_MODEL_INFO
  return { ...fail(code), modelId: info.id, modelVersion: info.version }
}

export const serverVision: VisionPort = {
  isMock: false,

  /**
   * 调后端跑识别，把后端 DTO 翻成 IdentifyOutcome（中文话术从 FAILURE_COPY 取）。
   *
   * @param input 必须带 mediaId（照片已上传），来自 vision/index.ts 的优先路径
   * @returns 成功带 stage/confidence/boxes/fruits 与模型标识；失败带错误码 + 中文说明
   */
  async identify(input) {
    if (input.mediaId === undefined) {
      // ⚠️ 没传 mediaId 说明调用方没先上传照片 —— 那是 bug，不是"识别失败"。
      //    但也不能裸抛（页面要能显示一句人话），归类到推理故障。
      console.warn('[vision] 服务端推理需要 mediaId，调用方没给')
      return fail('INFERENCE_FAILED')
    }

    const r = await identifyImage({ mediaId: input.mediaId, mode: input.mode })
    if (!r.ok) {
      // 接口层失败（断网 / 401 / 500）：**不是"没认出树"**，不许那么报
      console.warn('[vision] 识别接口调用失败：', r.message)
      return fail('INFERENCE_FAILED')
    }

    const d = r.data
    if (!d.ok) {
      const code = KNOWN.includes(d.code as IdentifyErrorCode) ? (d.code as IdentifyErrorCode) : 'INFERENCE_FAILED'
      // 没认出树 / 置信度低 → 模型跑过了，记下是哪个模型拒的
      return code === 'NOT_A_TREE' || code === 'NO_FRUIT_FOUND' || code === 'LOW_CONFIDENCE'
        ? abstain(code, input.mode)
        : fail(code)
    }

    /**
     * 整树模式：后端给期别 + 框数，**没有逐果清单**（YOLO 只出框和类别，
     * 我们没做"哪个框对应哪颗果"的跟踪，硬编一个清单就是编）。
     * 近景模式：`stage` 是 null，病害结论在 `defects`。
     */
    if (input.mode === 'tree') {
      // ⚠️ 期别必须过词表：后端返回一个词表外的 id 时**不许硬塞**，
      //    那样它会在任何页面上都不显示期别名，还不报错
      if (d.stage === null || !isStageId(d.stage)) {
        console.warn('[vision] 后端返回的期别不在词表里：', d.stage)
        return fail('INFERENCE_FAILED')
      }
      return {
        ok: true,
        stage: d.stage,
        confidence: d.confidence,
        boxes: d.boxes,
        fruits: [],
        modelId: d.model.id,
        modelVersion: d.model.version,
      }
    }

    // 近景：整图一颗果。box 是整幅（服务端的分类器不给框）
    const defects = d.defects.filter((x): x is FruitDefect => DEFECT_KEYS.includes(x as FruitDefect))
    return {
      ok: true,
      stage: null,
      confidence: d.confidence,
      boxes: 0,
      modelId: d.model.id,
      modelVersion: d.model.version,
      fruits: [
        {
          stage: null,
          sizeGrade: null,
          diameterMm: null,
          // ⚠️ `defects` 一定是数组（分类器**判过了**）：空数组 = 没看出问题。
          //    跟 `null`（这个识别器不判缺陷）是两件事，别混。
          defects,
          box: { x: 0, y: 0, w: 1, h: 1 },
          confidence: d.confidence,
        },
      ],
    }
  },
}
