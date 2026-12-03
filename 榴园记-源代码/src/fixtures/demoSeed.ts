// 演示用的识别结果夹具：两块真模型在公开数据集测试图上的原始输出（含框、期别、置信度）。
// 调用方是 `store/index.ts`（首次启动灌进 store）与 `pages/capture`（演示模式回放）。
// ⚠️ 真模型接上之后整份删除 —— 页面不能依赖这份数据存在。

import type { DetectedFruit } from '@/domain/fruits'
import type { ShotMode } from '@/domain/stages'

/**
 * 演示种子：两个真模型在公开数据集测试图上的**原始输出** + 真实拍摄日期。
 * ⚠️ 是生成的，别手改（跑 `.scratch/gen_seed2.py`）。
 *
 * 诚实边界：检测框/期别/病名/置信度是真的；「挂在哪个片区、哪一株」是**演示编排**
 * （数据集里没有树身份）；生长期那批是 2023 年拍的，年份做过平移。
 *
 * ⚠️ 两种 `defects` 状态别混：`null` = 不判缺陷（成片模式），
 *    `[]` = 判过了没病。界面上是「未判缺陷」vs「没看出问题」。
 */
export interface SeedRow {
  id: string
  /** 拍摄模式。tree = 成片整树（走检测器）；close = 近景单果（走分类器） */
  mode: ShotMode
  /** 真实拍摄日，MM-DD */
  date: string
  /** 挂到哪个片区（演示编排，数据集里没有）；对应 `blocks` 里的 id */
  block: string
  /** 挂到哪一株（演示编排）；对应 `trees` 里的 id */
  tree: string
  /** 这一张图里检出的果，坐标是相对照片的 0~1 归一化框 */
  fruits: DetectedFruit[]
}

/** 演示照片的目录前缀（相对 `static/`）。拼法由 `domain/asset.ts` 的 `staticUrl` 负责 */
export const DEMO_SEED_IMAGES = 'static/seed/'

/** 全部演示行。⚠️ 生成物，改动前先看文件头的出处，别手编坐标 */
export const DEMO_SEED: SeedRow[] = [
  {
    "id": "004250014",
    "mode": "tree",
    "date": "04-25",
    "block": "b1",
    "tree": "t1",
    "fruits": [
      {
        "stage": "flowering",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.406,
          "y": 0.4666,
          "w": 0.0833,
          "h": 0.0664
        },
        "confidence": 0.867
      },
      {
        "stage": "flowering",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.4165,
          "y": 0.4647,
          "w": 0.0833,
          "h": 0.0625
        },
        "confidence": 0.804
      },
      {
        "stage": "squaring",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.4112,
          "y": 0.0937,
          "w": 0.0417,
          "h": 0.0312
        },
        "confidence": 0.613
      },
      {
        "stage": "squaring",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.4034,
          "y": 0.0996,
          "w": 0.0469,
          "h": 0.0273
        },
        "confidence": 0.5
      },
      {
        "stage": "squaring",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.7653,
          "y": 0.1445,
          "w": 0.0521,
          "h": 0.0234
        },
        "confidence": 0.804
      },
      {
        "stage": "squaring",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.8668,
          "y": 0.2772,
          "w": 0.0364,
          "h": 0.0234
        },
        "confidence": 0.613
      },
      {
        "stage": "squaring",
        "sizeGrade": "small",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.859,
          "y": 0.2831,
          "w": 0.0417,
          "h": 0.0195
        },
        "confidence": 0.718
      },
      {
        "stage": "flowering",
        "sizeGrade": "small",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.2472,
          "y": 0.6775,
          "w": 0.026,
          "h": 0.0117
        },
        "confidence": 0.387
      },
      {
        "stage": "flowering",
        "sizeGrade": "small",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.2551,
          "y": 0.6775,
          "w": 0.0208,
          "h": 0.0117
        },
        "confidence": 0.281
      }
    ]
  },
  {
    "id": "004250017",
    "mode": "tree",
    "date": "04-25",
    "block": "b1",
    "tree": "t2",
    "fruits": [
      {
        "stage": "squaring",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.3956,
          "y": 0.4783,
          "w": 0.1562,
          "h": 0.0586
        },
        "confidence": 0.867
      },
      {
        "stage": "squaring",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.1275,
          "y": 0.8532,
          "w": 0.0989,
          "h": 0.043
        },
        "confidence": 0.867
      },
      {
        "stage": "squaring",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.2212,
          "y": 0.8298,
          "w": 0.0573,
          "h": 0.043
        },
        "confidence": 0.281
      },
      {
        "stage": "squaring",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.2264,
          "y": 0.8278,
          "w": 0.0469,
          "h": 0.039
        },
        "confidence": 0.613
      },
      {
        "stage": "flowering",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.6716,
          "y": 0.1464,
          "w": 0.0417,
          "h": 0.0273
        },
        "confidence": 0.281
      },
      {
        "stage": "flowering",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.6768,
          "y": 0.1464,
          "w": 0.0312,
          "h": 0.0351
        },
        "confidence": 0.387
      },
      {
        "stage": "squaring",
        "sizeGrade": "small",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.8694,
          "y": 0.8298,
          "w": 0.0312,
          "h": 0.0195
        },
        "confidence": 0.281
      },
      {
        "stage": "squaring",
        "sizeGrade": "small",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.8772,
          "y": 0.8337,
          "w": 0.026,
          "h": 0.0195
        },
        "confidence": 0.281
      }
    ]
  },
  {
    "id": "005062018",
    "mode": "tree",
    "date": "05-06",
    "block": "b1",
    "tree": "t1",
    "fruits": [
      {
        "stage": "flowering",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.3384,
          "y": 0.4705,
          "w": 0.3228,
          "h": 0.1601
        },
        "confidence": 0.941
      },
      {
        "stage": "fruit_set",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.3123,
          "y": 0.9059,
          "w": 0.2499,
          "h": 0.0859
        },
        "confidence": 0.5
      },
      {
        "stage": "squaring",
        "sizeGrade": "small",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.393,
          "y": 0.904,
          "w": 0.1718,
          "h": 0.096
        },
        "confidence": 0.281
      }
    ]
  },
  {
    "id": "007194617",
    "mode": "tree",
    "date": "07-19",
    "block": "b1",
    "tree": "t1",
    "fruits": [
      {
        "stage": "fruit_set",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.1822,
          "y": 0.2929,
          "w": 0.4269,
          "h": 0.2265
        },
        "confidence": 0.941
      },
      {
        "stage": "flowering",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.0077,
          "y": 0.6306,
          "w": 0.3176,
          "h": 0.1913
        },
        "confidence": 0.941
      },
      {
        "stage": "squaring",
        "sizeGrade": "small",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.3618,
          "y": 0.2323,
          "w": 0.1093,
          "h": 0.0664
        },
        "confidence": 0.867
      }
    ]
  },
  {
    "id": "007194616",
    "mode": "tree",
    "date": "07-19",
    "block": "b1",
    "tree": "t2",
    "fruits": [
      {
        "stage": "fruit_set",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.5076,
          "y": 0.287,
          "w": 0.2655,
          "h": 0.1367
        },
        "confidence": 0.91
      },
      {
        "stage": "flowering",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.4008,
          "y": 0.4783,
          "w": 0.2083,
          "h": 0.121
        },
        "confidence": 0.964
      },
      {
        "stage": "flowering",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.1796,
          "y": 0.5447,
          "w": 0.1822,
          "h": 0.1054
        },
        "confidence": 0.91
      },
      {
        "stage": "squaring",
        "sizeGrade": "small",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.5987,
          "y": 0.2441,
          "w": 0.0729,
          "h": 0.043
        },
        "confidence": 0.804
      }
    ]
  },
  {
    "id": "007264647",
    "mode": "tree",
    "date": "07-26",
    "block": "b2",
    "tree": "t3",
    "fruits": [
      {
        "stage": "fruit_growth",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.3963,
          "y": 0.5024,
          "w": 0.1835,
          "h": 0.1822
        },
        "confidence": 0.941
      },
      {
        "stage": "fruit_growth",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.5721,
          "y": 0.4919,
          "w": 0.1679,
          "h": 0.151
        },
        "confidence": 0.91
      },
      {
        "stage": "ripe",
        "sizeGrade": "small",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.1113,
          "y": 0.1561,
          "w": 0.082,
          "h": 0.125
        },
        "confidence": 0.91
      }
    ]
  },
  {
    "id": "008185057",
    "mode": "tree",
    "date": "08-18",
    "block": "b2",
    "tree": "t3",
    "fruits": [
      {
        "stage": "ripe",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.1691,
          "y": 0.5447,
          "w": 0.4842,
          "h": 0.3553
        },
        "confidence": 0.964
      },
      {
        "stage": "ripe",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.3696,
          "y": 0.3397,
          "w": 0.2499,
          "h": 0.1718
        },
        "confidence": 0.941
      }
    ]
  },
  {
    "id": "008315430",
    "mode": "tree",
    "date": "08-31",
    "block": "b1",
    "tree": "t1",
    "fruits": [
      {
        "stage": "ripe",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.5544,
          "y": 0.4549,
          "w": 0.2239,
          "h": 0.1523
        },
        "confidence": 0.964
      },
      {
        "stage": "ripe",
        "sizeGrade": "large",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.3592,
          "y": 0.3573,
          "w": 0.1978,
          "h": 0.1601
        },
        "confidence": 0.941
      },
      {
        "stage": "ripe",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.8173,
          "y": 0.3671,
          "w": 0.0937,
          "h": 0.0625
        },
        "confidence": 0.867
      },
      {
        "stage": "ripe",
        "sizeGrade": "medium",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.3201,
          "y": 0.9098,
          "w": 0.0677,
          "h": 0.0781
        },
        "confidence": 0.613
      },
      {
        "stage": "ripe",
        "sizeGrade": "small",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.2863,
          "y": 0.4412,
          "w": 0.0729,
          "h": 0.0703
        },
        "confidence": 0.718
      },
      {
        "stage": "ripe",
        "sizeGrade": "small",
        "diameterMm": null,
        "defects": null,
        "box": {
          "x": 0.2785,
          "y": 0.4354,
          "w": 0.0677,
          "h": 0.0742
        },
        "confidence": 0.804
      }
    ]
  },
  {
    "id": "dis-IMG_20230910_121033_1",
    "mode": "close",
    "date": "09-10",
    "block": "b1",
    "tree": "t1",
    "fruits": [
      {
        "stage": null,
        "sizeGrade": null,
        "diameterMm": null,
        "defects": [],
        "box": {
          "x": 0,
          "y": 0,
          "w": 1,
          "h": 1
        },
        "confidence": 0.996
      }
    ]
  },
  {
    "id": "dis-IMG_20230916_125508",
    "mode": "close",
    "date": "09-16",
    "block": "b1",
    "tree": "t1",
    "fruits": [
      {
        "stage": null,
        "sizeGrade": null,
        "diameterMm": null,
        "defects": [
          "alternaria"
        ],
        "box": {
          "x": 0,
          "y": 0,
          "w": 1,
          "h": 1
        },
        "confidence": 0.961
      }
    ]
  },
  {
    "id": "dis-IMG_20230903_144129",
    "mode": "close",
    "date": "09-03",
    "block": "b1",
    "tree": "t2",
    "fruits": [
      {
        "stage": null,
        "sizeGrade": null,
        "diameterMm": null,
        "defects": [
          "anthracnose"
        ],
        "box": {
          "x": 0,
          "y": 0,
          "w": 1,
          "h": 1
        },
        "confidence": 0.996
      }
    ]
  },
  {
    "id": "dis-IMG_20230813_150223",
    "mode": "close",
    "date": "08-13",
    "block": "b2",
    "tree": "t3",
    "fruits": [
      {
        "stage": null,
        "sizeGrade": null,
        "diameterMm": null,
        "defects": [
          "bacterial_blight"
        ],
        "box": {
          "x": 0,
          "y": 0,
          "w": 1,
          "h": 1
        },
        "confidence": 0.996
      }
    ]
  },
  {
    "id": "dis-IMG_20230813_161514_1",
    "mode": "close",
    "date": "08-13",
    "block": "b2",
    "tree": "t3",
    "fruits": [
      {
        "stage": null,
        "sizeGrade": null,
        "diameterMm": null,
        "defects": [
          "cercospora"
        ],
        "box": {
          "x": 0,
          "y": 0,
          "w": 1,
          "h": 1
        },
        "confidence": 0.996
      }
    ]
  }
]
