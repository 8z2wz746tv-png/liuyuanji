import type { FruitDefect } from './fruits'

/**
 * 两个端侧模型的规格。**唯一出处** —— 原生实现、测试、演示数据生成脚本都读这里，
 * 不许各抄一份（形状或量化参数抄错一个数字，端上就是一片乱框，而且很难查）。
 *
 * 规格来源：`训练产物目录/README.md`、`训练产物目录/DEPLOY_ANDROID.md`、`训练产物目录/disease/README.md`。
 * 那三份里的张量形状与量化参数是训练方用 `tools/inspect_exports.py` **从实际导出文件读出来的**，
 * 不是我推的。我这边**又独立读了一遍**导出文件核对（见 `docs/交接与计划.md`）。
 *
 * ⚠️ 两个模型的用途**正好对应我们的两种拍摄模式**，这不是巧合，是设计对上了：
 *   成片 · 整树 → 生长期检测器（目标检测，出框）
 *   近景 · 病虫害 → 病害分类器（整图一个标签）
 */

/** 端侧模型文件放哪。放 static 里，H5 和 App 都按同一个相对路径取 */
export const MODEL_DIR = '/static/models/'

export interface ModelSpec {
  /** 文件名 */
  file: string
  /** 输入边长（正方形） */
  size: number
  /**
   * 输入量化：`q = real / scale + zero`，real 是 [0,1]。
   * ⚠️ 两个模型的 scale 都约等于 1/255，但**取值不同**（一个 0.0039215689、
   * 一个 0.003921568859），所以必须各存各的，不能"反正差不多"共用一个。
   */
  inScale: number
  inZero: number
  /** 输出量化：`real = (q - zero) * scale` */
  outScale: number
  outZero: number
  /** 预处理要不要 ImageNet 均值方差。**两个都不要**（很多教程会写错） */
  imagenetNorm: false
  /** 产区的原始分辨率，只作记录 */
  note: string
}

/**
 * ① 生长期（物候）检测器。拍整片林子，出果实的框和类别。
 *
 * 类别顺序**必须按这个顺序**映射标签 —— 这是训练时的顺序，不是字母序。
 */
// 消费方：store/vision-actions.ts 按拍摄模式二选一（'close' → DISEASE_MODEL，其余走这里），
// 再把整份规格交给端上推理入口
export const PHENOLOGY_MODEL: ModelSpec = {
  file: 'phenology_int8.tflite',
  size: 640,
  inScale: 0.003921568859,
  inZero: -128,
  outScale: 0.003904812038,
  outZero: -128,
  imagenetNorm: false,
  note: 'YOLO11n 检测 · INT8 · 2.81 MB · 无泄漏 test mAP50 0.906',
  // 注：这个 note 只作记录，不参与推理；推理要的量化参数都在上面几个字段里
}

/**
 * 类别顺序 / 输出形状 / 阈值 **搬到了 `@shiliu/contracts`** —— 后端解码要跟这里
 * 用同一份，各写一份的后果是"类别错一位、黑斑病说成炭疽病"且不报错。
 * 这里 re-export，调用方的 import 路径不变。
 */
export {
  PHENOLOGY_CLASSES,
  PHENOLOGY_CLASS_EN,
  PHENOLOGY_OUT_SHAPE,
  PHENOLOGY_INPUT_SIZE,
  PHENOLOGY_MIN_CONFIDENCE,
  DISEASE_CLASSES,
  DISEASE_OUT_SHAPE,
  DISEASE_INPUT_SIZE,
  DISEASE_MIN_CONFIDENCE,
} from '@shiliu/contracts'

/**
 * ② 病害分类器。拍单个果实特写，整图一个标签。
 *
 * ⚠️ 输入是 **320**，不是 640。两个模型的分辨率不一样，别串了。
 */
export const DISEASE_MODEL: ModelSpec = {
  file: 'disease_int8.tflite',
  size: 320,
  // ⚠️ 病害那份 README 写的是 0.0039215689，**我独立读导出文件得到 0.003921568859**。
  // 差在第 10 位，实际不影响结果，但规格里就该写实际值 —— 转述会失真。
  inScale: 0.003921568859,
  inZero: -128,
  outScale: 0.00390625,
  outZero: -128,
  imagenetNorm: false,
  note: 'YOLO11n-cls 分类 · INT8 · 1.64 MB · test top1 96.87%（fp32 是 98.56%）',
}

/** 病害分类器的输出类别。`healthy` 是**一个正常类别**，不是"没判" */
export type DiseaseClass = FruitDefect | 'healthy'

/**
 * 病害类别 → 中文。
 *
 * ⚠️ 索引是**按数据集文件夹名排序**得到的（ultralytics 分类数据集的规则），
 * 不是按中文名的顺序。顺序错了会把黑斑病说成炭疽病。
 */
export const DISEASE_CLASS_NAME: Record<DiseaseClass, string> = {
  alternaria: '黑斑病',
  anthracnose: '炭疽病',
  bacterial_blight: '细菌性枯萎病',
  cercospora: '褐斑病',
  healthy: '健康果',
}

