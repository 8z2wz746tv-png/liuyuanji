# 榴园记 · 石榴园数字管家

一颗石榴从**拍照**到**后台发布**的全套实现：农户端拍照识别物候与病害、天气八类致灾预警、知识库签名发布。

三端一体 + 一条训练链路。

| 目录 | 是什么 |
|---|---|
| [`榴园记-源代码/`](榴园记-源代码/) | 农户端（uni-app + Vue3）、管理后台（Vue3）、服务端（Fastify + PostgreSQL）、前后端共享契约 |
| [`学生版/`](学生版/) | 两个模型的**训练链路**：全量数据已按训练要求排好，脚本与线上同参 |

## 三条功能主线

| | 做什么 | 代码入口 |
|---|---|---|
| ① 拍照识别 | 拍一颗果判病害、拍一片林找果与期别 | `backend/src/modules/vision/` |
| ② 天气与裂果预警 | 取天气事实 → 八条致灾规则 → 建议三层筛选 | `backend/src/modules/weather/` + `packages/contracts/src/risk.ts` |
| ③ 一键发布与签名 | 知识库离线包 Ed25519 签名，端上验签 | `backend/src/modules/admin/publish*.ts` + `backend/src/worker.ts` |

## 快速开始

```bash
cd 榴园记-源代码

npm install                        # 根依赖（前端构建 + 守门脚本）
npm test                           # 六条守门 + 前端测试
npm run build:h5                   # 构建农户端，产出 dist/build/h5

cd backend && npm install && npm test    # 后端 332 条（需要 PostgreSQL）
cd ../admin && npm install && npm run build
```

本地起服务（前端 4399 + API 18090）：

```bash
node scripts/serve.mjs 4399 dist/build/h5
```

## 模型：仓库里带哪两份

端上兜底推理要的两个 ONNX 权重**跟着代码走**，在 `榴园记-源代码/src/static/models/`：

| 文件 | 任务 |
|---|---|
| `disease_cls_yolo11n.onnx` | 病害分类 |
| `phenology_yolo11n.onnx` | 物候目标检测 |

**服务端的 `backend/models/` 不进 git**（见该目录下 `.gitignore`）。部署时二选一：把上面两份复制过去，或用 `VISION_MODEL_DIR` 指到别处。

想自己重训，走 [`学生版/`](学生版/README.md)：分类 test top1 96.87%、检测 test mAP50 0.906，导出脚本在 `学生版/03-通用/导出脚本/`。

## 三处密钥，都不在仓库里

| 密钥 | 用途 | 放哪 |
|---|---|---|
| `KB_SIGNING_KEY` | 知识库包签名（Ed25519 私钥） | 只给 worker 进程；`backend/.env` 或部署时生成 |
| JWT / 数据库口令 | 部署 | 复制 `.env.example` → `.env` 后填 |
| `VITE_AMAP_KEY` | 构建期高德地图 key | 根 `.env` |

`.gitignore` 已挡住 `.env*`、`*.key`、`*.pem`、`.scratch/`（`--gen-key` 默认把私钥写在这里）。

## 为什么训练数据不在仓库里

`学生版/*/数据/` 共 **1.24 GB**（分类 5099 张、检测 5857 对），被 `.gitignore` 排除。git 一旦收下就把这份体积永久写进历史，且 GitHub 单文件上限 100 MB。

但**划分方式不能重做**：数据按连拍分组切分，同一天连拍的果不会一半在训练、一半在测试。手动重分会让人脸熟的样本泄漏进测试集，准确率虚高。数据请从比赛交付盘取。

## 文档

- [`榴园记-源代码/README.md`](榴园记-源代码/README.md) — 交付说明与三处密钥
- [`榴园记-源代码/PROJECT_STRUCTURE.md`](榴园记-源代码/PROJECT_STRUCTURE.md) — 逐目录职责、体积构成、清理记录
- `榴园记-源代码/docs/` — 需求报告、技术方案、培训材料、答辩稿、部署手册

## 改代码前先看这两条

1. **改契约先改 `packages/contracts/`**。类别顺序、期别词表、建议形状都在那儿，前后端各抄一份必然错位——而顺序错了不报错，只会把"黑斑病"说成"炭疽病"。
2. **规则是纯函数**。`packages/contracts/src/risk.ts` 不碰网络也不碰界面，加一条风险只改这里加词表。
