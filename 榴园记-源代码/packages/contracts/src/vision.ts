/**
 * 两个模型的**规格**：输入尺寸、类别顺序、输出形状、阈值。
 *
 * ⚠️ 为什么放在 contracts（而不是前端 `src/domain/models.ts` 或后端里）：
 *    这几个值是**前端和后端都要用的同一个事实** —— 前端要显示「模型版本/类别名」，
 *    后端要按类别顺序解码输出。两边各写一份的后果在本项目**已经发生过**：
 *    `admin/` 自己抄了一份期别词表，把 `bud_burst` 写成 `bud_break`，
 *    存进去的建议挂在词表里没有的 id 上 —— **任何期别都不显示，而且不报错**。
 *
 *    类别顺序尤其不能抄：抄错一位，黑斑病会被说成炭疽病。**顺序即模型输出顺序**。
 */

import type { StageId } from './stages.ts'

/**
 * ① 生长期（物候）检测器的类别 → 我们的期别词表。
 *
 * ⚠️ **顺序即模型输出顺序**，来自训练时 `names:` 的顺序（不是字母序）：
 *    0 bud → 现蕾 / 1 flower → 开花 / 2 early-fruit → 坐果 /
 *    3 mid-growth → 膨大 / 4 ripe → 成熟。
 *
 * ⚠️ 模型叫 `bud`（花芽）而词表叫 `squaring`（现蕾）：**这是有意的**，
 *    芽分化到现蕾是同一段，词表里没有单独的"花芽期"。不要为对齐英文名去改词表。
 */
export const PHENOLOGY_CLASSES: readonly StageId[] = [
  'squaring',
  'flowering',
  'fruit_set',
  'fruit_growth',
  'ripe',
] as const

/** 跟 `PHENOLOGY_CLASSES` 一一对应的模型原始类别名。日志与排错用 */
export const PHENOLOGY_CLASS_EN: readonly string[] = [
  'bud',
  'flower',
  'early-fruit',
  'mid-growth',
  'ripe',
] as const

/** 生长期模型的输入边长。**不是 320** —— 两个模型分辨率不一样，别串 */
export const PHENOLOGY_INPUT_SIZE = 640

/** 生长期模型的输出形状：`[1, 4 + 类别数, 候选框数]`。8400 = 80²+40²+20² */
export const PHENOLOGY_OUT_SHAPE: readonly [number, number, number] = [1, 9, 8400] as const

/**
 * 检测候选框的**进入门槛**。低于它的框直接丢，不参与 NMS。
 * ⚠️ 0.25 是 ultralytics 的默认 predict 阈值，**没有针对本数据集调过**。
 */
export const PHENOLOGY_BOX_MIN_SCORE = 0.25

/** NMS 的 IoU 上限（同一颗果被检两次时去掉一个） */
export const PHENOLOGY_NMS_IOU = 0.45

/**
 * 出结论的**置信度下限**（整树模式）。
 *
 * ⚠️ 这个值我们**没有实测依据**定它 —— 训练报告只给 mAP50，没给阈值建议。
 *    0.5 的理由与病害那个一致：高于瞎猜，且比"全盘接受"保守。
 *    等真机跑一批带人工复核的照片再回填这个数。
 */
export const PHENOLOGY_MIN_CONFIDENCE = 0.5

/**
 * ② 病害分类器的类别。**索引是数据集文件夹名的排序**，不是中文名顺序。
 *
 * ⚠️ `healthy` 是一个**正常类别**，不是"没判"。混淆这两个会让健康果被报成"未判缺陷"。
 */
/** 病害分类器的原始类别名。⚠️ `healthy` 是一个**正常类别**，不是"没判" */
export type DiseaseClassKey =
  | 'alternaria'
  | 'anthracnose'
  | 'bacterial_blight'
  | 'cercospora'
  | 'healthy'

export const DISEASE_CLASSES: readonly DiseaseClassKey[] = [
  'alternaria', // 0 黑斑病
  'anthracnose', // 1 炭疽病
  'bacterial_blight', // 2 细菌性枯萎病
  'cercospora', // 3 褐斑病
  'healthy', // 4 健康果
] as const

/** 病害分类器的输入边长。⚠️ **320，不是 640** */
export const DISEASE_INPUT_SIZE = 320

/** 病害分类器的输出形状：`[1, 类别数]`，**已经是 softmax 后的概率** */
export const DISEASE_OUT_SHAPE: readonly [number, number] = [1, 5] as const

/**
 * 病害出结论的置信度下限。
 *
 * ⚠️ 这个值是**我们定的**，不是训练方给的（他们的报告只有 top1/F1，没有阈值建议）。
 *    5 类均匀时随机是 0.2，0.5 已明显高于瞎猜；但**没有实测说它最优**。
 */
export const DISEASE_MIN_CONFIDENCE = 0.5

/**
 * 预处理约定（**前后端必须一致，否则同一个模型出两种结果**）：
 *
 * · 输入是 **RGB**、浮点 `[0,1]`（`/255`），**不要 ImageNet 均值方差**
 *   —— 很多教程会顺手加，加了之后置信度全错但**不报错**。
 * · 检测（整树）：**letterbox** —— 等比缩放到长边 640，空出的边填灰 114，居中。
 *   直接拉伸会把 16:9 的照片压扁，框位置和分类都会偏。
 * · 分类（近景）：**等比把短边缩到 320 再中心裁 320×320**（ultralytics
 *   `classify_transforms` = Resize + CenterCrop + /255）。
 */
export const VISION_LETTERBOX_PAD = 114

/* ────────────────────── 模型身份 ────────────────────── */

/**
 * 出结论的模型标识。**写进识别记录**，事后要能回答"这条结论是哪个模型给的"。
 *
 * ⚠️ 必须由**真正跑推理的那一方**报出来（现在是服务端），不能让前端按文件名猜：
 *    前端原来写的是 `phenology_int8.tflite`，而服务端实际跑的是 ONNX ——
 *    记录里写了一件事、实际做的另一件事，这比没有记录更坏。
 *
 * ⚠️ `version` 编码「运行时 + 精度 + 导出日期」三个真实事实，
 *    不含训练轮次（那个在训练报告里）。后端 `modelVersion` 上限 60 字，这里够短。
 */
export interface VisionModelInfo {
  id: string
  version: string
}

/** 物候检测模型（整树模式）。权重：`训练产物目录/phenology/models/yolo11n` */
export const PHENOLOGY_MODEL_INFO: VisionModelInfo = {
  id: 'yolo11n-phenology',
  // onnx-fp32 = 服务端跑的是 FP32 ONNX 导出，2026-10-11 导出的那个
  version: 'onnx-fp32-2026.10.11',
}

/** 病害分类模型（近景模式）。权重：`训练产物目录/disease/models/classifier_yolo11n-cls` */
export const DISEASE_MODEL_INFO: VisionModelInfo = {
  id: 'yolo11n-cls-disease',
  version: 'onnx-fp32-2026.10.12',
}

/* ────────────────── 模型清单（唯一出处） ────────────────── */

/** 两种识别模式。`tree` = 整树判期别，`close` = 近景判病害 */
export type VisionMode = 'tree' | 'close'

/**
 * 一个模型在**磁盘上的身份**与预处理方式。
 *
 * ⚠️ 这张表是**唯一出处**：后端推理、两个导出脚本、端上兜底都从这里取。
 *    原来文件名与训练产物路径散在四处（后端常量、`scripts/vision-assets.mjs`、
 *    `backend/scripts/vision-models.ts`、端上 `src/domain/models.ts`）——
 *    改一处漏一处不会报错，只会静默用错文件或找不到模型。
 */
export interface VisionModelSpec {
  mode: VisionMode
  /** 服务端模型文件名（放在模型目录下，默认 `backend/models/`） */
  serverFile: string
  /** 端上兜底产物文件名（`src/static/models/`） */
  assetFile: string
  /** 训练产物相对 `训练产物目录/` 的路径。**导出脚本**用它找源文件 */
  trainPath: string
  /** 输入边长。⚠️ 两个模型不一样（640 / 320），别串 */
  inputSize: number
  /** 预处理：检测走 letterbox，分类走中心裁。见下方「预处理约定」 */
  preprocess: 'letterbox' | 'center-crop'
  /** 写进识别记录的模型身份 */
  info: VisionModelInfo
}

export const VISION_MODELS: Record<VisionMode, VisionModelSpec> = {
  tree: {
    mode: 'tree',
    serverFile: 'phenology_yolo11n.onnx',
    assetFile: 'phenology_yolo11n.onnx',
    trainPath: 'phenology/models/yolo11n/weights/best.onnx',
    inputSize: PHENOLOGY_INPUT_SIZE,
    preprocess: 'letterbox',
    info: PHENOLOGY_MODEL_INFO,
  },
  close: {
    mode: 'close',
    serverFile: 'disease_cls_yolo11n.onnx',
    assetFile: 'disease_cls_yolo11n.onnx',
    trainPath: 'disease/models/classifier_yolo11n-cls/weights/best.onnx',
    inputSize: DISEASE_INPUT_SIZE,
    preprocess: 'center-crop',
    info: DISEASE_MODEL_INFO,
  },
}

/* ────────────────── 解码（前后端共用一份） ────────────────── */

/**
 * 一个检测框。坐标是**模型输入边长**（如 640）下的像素，不是原图。
 * 前端本地推理与后端服务端推理都用这份结构 —— 两套实现算错一处，
 * 结果就会"同一个模型两种答案"。
 */
export interface VisionDetection {
  /** 类别下标（对应 `PHENOLOGY_CLASSES`） */
  cls: number
  score: number
  box: { x: number; y: number; w: number; h: number }
}

/** 交并比。NMS 用 */
/**
 * 两个框的交并比（NMS 用）。
 * @param a 框（x/y 是左上角，w/h 是宽高，单位是模型输入边长下的像素）
 * @param b 另一个框
 * @returns 0~1；`decodeYolo` 拿它跟 `PHENOLOGY_NMS_IOU` 比，超过就丢掉低分那个
 */
export function visionIou(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number }
): number {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.w, b.x + b.w)
  const y2 = Math.min(a.y + a.h, b.y + b.h)
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  const union = a.w * a.h + b.w * b.h - inter
  return union <= 0 ? 0 : inter / union
}

/**
 * 解 ultralytics 导出的检测头：`[1, 4+C, A]`（C=类别数，A=候选框数）。
 *
 * ⚠️ 导出时**已经做过 sigmoid**，输出就是 0~1 概率 —— 再 sigmoid 一次会把 0.9
 *    压成 0.71，看着像"模型不太确定"，其实是重复处理。
 * ⚠️ NMS **不看类别**：同一颗果被检成两个类别时也要合并
 *    （多标签场景下同位置两类都高分是常见现象，留着会虚报果数）。
 */
/**
 * 解 ultralytics 检测头输出，得到去重后的框。
 * @param data 模型输出张量（行主序，`[1, 4+C, A]` 展平）
 * @param dims 张量形状，取 `dims[1]`=4+类别数、`dims[2]`=候选框数
 * @param minScore 低于它的候选直接丢（`PHENOLOGY_BOX_MIN_SCORE`）
 * @param nmsIou 同一颗果被检两次的 IoU 上限（`PHENOLOGY_NMS_IOU`）
 * @returns 已排序、已 NMS 的检测框；服务端写 `observations` / `observation_fruits` 的输入
 */
export function decodeYolo(
  data: Float32Array,
  dims: readonly number[],
  minScore: number,
  nmsIou: number
): VisionDetection[] {
  const channels = dims[1] ?? 0
  const anchors = dims[2] ?? 0
  const classCount = channels - 4
  if (classCount <= 0 || anchors <= 0) return []

  const cands: VisionDetection[] = []
  for (let a = 0; a < anchors; a++) {
    let bestScore = 0
    let bestCls = -1
    for (let c = 0; c < classCount; c++) {
      const v = data[(4 + c) * anchors + a] ?? 0
      if (v > bestScore) {
        bestScore = v
        bestCls = c
      }
    }
    if (bestScore < minScore) continue
    const cx = data[0 * anchors + a] ?? 0
    const cy = data[1 * anchors + a] ?? 0
    const w = data[2 * anchors + a] ?? 0
    const h = data[3 * anchors + a] ?? 0
    cands.push({ cls: bestCls, score: bestScore, box: { x: cx - w / 2, y: cy - h / 2, w, h } })
  }

  cands.sort((p, q) => q.score - p.score)
  const kept: VisionDetection[] = []
  for (const c of cands) {
    if (kept.some((k) => visionIou(k.box, c.box) > nmsIou)) continue
    kept.push(c)
  }
  return kept
}

/** 分类头取 top1。返回下标与概率；**空数组返回 null**，不编一个下标 */
/**
 * 分类头取 top1。
 * @param probs softmax 后的概率数组（`[1,5]` 展平），顺序同 `DISEASE_CLASSES`
 * @returns 下标 + 概率；调用方拿 `DISEASE_CLASSES[index]` 出病名，并跟 `DISEASE_MIN_CONFIDENCE` 比
 */
export function topClass(probs: Float32Array): { index: number; confidence: number } | null {
  if (probs.length === 0) return null
  let best = 0
  for (let i = 1; i < probs.length; i++) if ((probs[i] ?? 0) > (probs[best] ?? 0)) best = i
  return { index: best, confidence: probs[best] ?? 0 }
}
