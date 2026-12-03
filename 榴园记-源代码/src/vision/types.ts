import type { ShotMode, StageId } from '@/domain/stages'
// 错误码的唯一起源在 domain，这里只引用，不重定义
import type { IdentifyErrorCode } from '@/domain/errors'
import type { BoxHit, DetectedFruit } from '@/domain/fruits'

/**
 * 识别端口的形状。**这是页面唯一允许依赖的识别接口**——
 * 页面不许直接碰原生插件，换实现只改 src/vision/index.ts。
 */

export type { IdentifyErrorCode }

// 消费方：pages/capture（拍照后调 vision.identify）、store/index.ts（只引错误码类型）、
// vision/index.ts（两套引擎的出口）
export interface IdentifyInput {
  mode: ShotMode
  /** 本地图片路径。端侧实现用；**服务端推理不看它**（字节已经传上去了） */
  imagePath: string
  /**
   * 照片在后端的 media id。
   *
   * ⚠️ 服务端推理**必须给**：识别要按 id 从存储读那份图，
   *    而不是再传一遍（传两遍会出现"识别的图和存的图不是一张"）。
   * ⚠️ 端侧实现不需要它 —— 但页面统一都传，省得两套调用方式。
   */
  mediaId?: string
}

export interface IdentifySuccessBody {
  ok: true
  /**
   * 判出的期别。
   *
   * ⚠️ **可以是 `null`**：近景（病虫害）走的是**病害分类器**，
   *    它整图给一个病害标签，**根本不知道期别**。
   *    填一个期别出来就是编（缺值给 null，不编）。
   */
  stage: StageId | null
  /** 0~1。低于阈值不许出结论，见 docs/前端设计.md §3.2 */
  confidence: number
  /** 检测框数。整树模式 = NMS 后的框数；近景模式恒为 0（分类器不出框） */
  boxes: number
  /**
   * 逐框位置（原图归一化 0~1），**只用来在照片上画框**。
   *
   * ⚠️ 跟 `boxes` 是同一批框的两种表达（数量 / 位置），不是两批数据。
   * ⚠️ 跟 `fruits` 不是一回事：框只说明"这里有目标"，不说明那颗果多大、有没有病。
   *    所以服务端推理**不会**用它造逐果清单（`fruits` 在整树模式恒为空）。
   */
  detections?: BoxHit[]
  /**
   * 出这条结论的模型标识。**由跑推理的那一方给**（服务端），前端不许按文件名猜。
   *
   * ⚠️ 要写进识别记录：事后必须能回答"这条结论是哪个模型给的"。
   *    原来按 `domain/models.ts` 的文件名填，服务端实际跑 ONNX 时就成了假记录。
   */
  modelId?: string
  modelVersion?: string
  /**
   * 近景模式检出的**果子清单**。整树模式恒为空数组。
   * 一株树上有很多果，每个果的状态不一样，不能只给一个"这棵树是膨大期"。
   */
  fruits: DetectedFruit[]
}

export interface IdentifyFailureBody {
  ok: false
  code: IdentifyErrorCode
  /**
   * 拒答时**跑了哪个模型**。
   *
   * ⚠️ 只有"模型确实跑过、只是不敢下结论"（没认出树 / 置信度低）才填；
   *    `INFERENCE_FAILED`（压根没跑起来）**不填** —— 填了就等于说"这个模型给过结论"。
   */
  modelId?: string
  modelVersion?: string
  /** 中文说明：缺什么。**不许裸抛异常**（docs/AGENTS.md 第六节） */
  message: string
  /** 下一步干什么。拒答必须给下一步，否则等于把农户扔在原地 */
  hint: string
}

/**
 * 这次是**哪套引擎**给的结论。
 *
 * ⚠️ 必须能区分：服务端推理与本地兜底是两件事，演示现场要能如实报
 *    （"后端连不上、用了本地"不能装成一样）。
 */
export type IdentifyRuntime = 'server' | 'local'

export type IdentifySuccess = IdentifySuccessBody & { runtime?: IdentifyRuntime }
export type IdentifyFailure = IdentifyFailureBody & { runtime?: IdentifyRuntime }

export type IdentifyOutcome = IdentifySuccess | IdentifyFailure

export interface VisionPort {
  identify(input: IdentifyInput): Promise<IdentifyOutcome>
  /**
   * 这个实现是不是假的。
   * **UI 必须据此挂"演示数据"横幅**——假的不许装成真的。
   */
  readonly isMock: boolean
}
