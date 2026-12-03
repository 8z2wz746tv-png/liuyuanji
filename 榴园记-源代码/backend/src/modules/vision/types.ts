/**
 * 识别的结果类型。**失败也是正常返回**（`ok:false` + 错误码），不抛异常。
 *
 * ⚠️ 单独放在这里，是为了让 `modes/*` 能引用它而不反过来依赖 `service`——
 *    否则会形成 service → modes → service 的环。
 */
import type { VisionBoxHit, VisionModelInfo } from '@shiliu/contracts'

export type VisionResult =
  | {
      ok: true
      /** 整树模式判出的期别；近景（病害）模式是 `null` —— 分类器根本不知道期别 */
      stage: string | null
      /** 0~1。近景模式是病害 top1 的概率 */
      confidence: number
      /** 检测框数（NMS 之后）。近景模式恒为 0 —— 它整图一个标签，没有框 */
      boxes: number
      /**
       * 逐框位置（原图归一化 0~1）。**只用来在照片上画框，不是果子明细**。
       *
       * ⚠️ 跟 `boxes` 的分工：`boxes` 是数量（老字段，保留给统计/兼容），
       *    这里是每个框在哪、多可信、判成什么期别。两者长度在 NMS 之后应当相等。
       * ⚠️ 近景模式恒为 `[]`：分类器整图一个标签，本来就出不了框。
       */
      detections: VisionBoxHit[]
      /** 近景模式的病害结论：`[]` = 判过没病；非空 = 具体病害。整树模式恒为 `[]` */
      defects: string[]
      /**
       * 出这条结论的模型。
       * ⚠️ 由**跑推理的这一方**报出来 —— 前端不许按文件名猜（会写成跑的是 tflite）。
       */
      model: VisionModelInfo
    }
  | {
      ok: false
      /** 与前端 `IdentifyErrorCode` 同一套词表（**前端拿它查文案，这里不写中文**） */
      code: 'NOT_A_TREE' | 'NO_FRUIT_FOUND' | 'LOW_CONFIDENCE' | 'INFERENCE_FAILED'
    }
