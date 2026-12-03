# 项目目录说明（交付版）

一颗石榴从拍照到后台发布的全部代码都在这个目录里。
**纯代码 356 个文件 / 3.5 MB**，其余是依赖、构建产物、演示照片与报告。

## 一、代码目录（交付时保留）

```
uniapp/
├── src/                      农户端（uni-app + Vue3，H5 / Android 同一套代码）
│   ├── pages/                  11 个页面：首页、拍照、结果、天气、果园、浏览、我的…
│   ├── components/             复用组件（今日提醒弹层、图标、季节带…）
│   ├── domain/                 业务规则与词表（唯一出处，纯函数好测）
│   │   ├── rules.ts              八条天气致灾因素 + 建议三层筛选
│   │   ├── knowledge/local.ts    内置建议 48 条（期别 17 / 病害 15 / 天气 16）
│   │   ├── kbVerify.ts           知识库包验签（Ed25519 + 纯 JS 兜底）
│   │   └── models.ts / stages.ts / fruits.ts / advice.ts …
│   ├── services/               接口封装（client 统一信封、401 重试、上传、天气）
│   ├── store/                  全局状态（片区、期别、天气缓存、操作记录）
│   ├── vision/                 端上本地兜底推理（WASM，后端不可用时）
│   └── static/                 图标、示例照片、两个 ONNX、ORT 运行时（39 MB）
│
├── backend/                   服务端（Fastify + PostgreSQL）
│   ├── src/modules/              16 个模块
│   │   ├── vision/                 ① 识别：routes / service / model（模型 API）/ modes（业务判定）
│   │   ├── weather/                ② 天气取数（Open-Meteo，仅回事实）
│   │   ├── risk/                   ② 后端算风险：GET /api/v1/risk（规则来自 contracts）
│   │   ├── admin/                  ③ 后台：内容、观测、行情、发布与签名
│   │   ├── auth/ farms/ media/ observations/ operations/ kb/ sync/ …
│   ├── migrations/             36 个 SQL 迁移（schema v36，文件不可改内容）
│   ├── test/                   332 条测试（单元 / 集成 / 契约）
│   ├── scripts/                迁移、种子、模型导出、配置自检
│   ├── demo/                   三个功能的**单文件版**（现场可直接 node 跑，见 demo/README.md）
│   └── models/                 两个 ONNX 权重（16 MB，不进 git，镜像里带）
│
├── admin/                     管理后台（Vue3 + 原生路由，构建到 /admin/）
│   ├── src/views/              9 个视图：内容、来源、观测、行情、农户、审计、发布…
│   └── test/                   后台端到端脚本（CDP 驱动）
│
├── packages/contracts/        前后端共享契约（**单一出处**）
│   ├── vision.ts               模型清单、类别顺序、输入尺寸、阈值
│   ├── advice.ts               建议形状、风险/病害词表
│   ├── stages.ts               9 个期别词表
│   ├── kb.ts                   签名包形状、验签入口
│   └── knowledge/local.ts      内置建议语料（后端种子 + 端上兜底同一份）
│
├── tests/                     前端守门测试（建议、风险、验签、知识库包）
│
├── scripts/                   构建与开发脚本
│   ├── build-h5.mjs             H5 构建（含静态资源校验）
│   ├── build-kb.mjs             知识库离线包（签名 + 自验）
│   ├── serve.mjs                本地静态服务 + /api 反代
│   ├── vision-assets.mjs        端上 ONNX 拷贝
│   └── check-*.mjs              六条守门（注释、文案、路由、动效、样式重复…）
│
├── infra/                     部署与打包
│   ├── compose*.yaml            本地 / 后端 / 前端 / 全套 四套编排
│   ├── docker/*.Dockerfile      镜像构建
│   ├── pack.sh                  一键打包（三镜像 → 离线 tar.gz）
│   └── seed/                    演示数据种子（含 100 张照片，打包时生成）
│
├── docs/                      文档（需求、技术方案、培训、答辩、部署）
│
├── AGENTS.md / PROJECT_STRUCTURE.md / README.md
├── package.json / tsconfig.json / vite.config.ts / .env.example
└── .gitignore
```

## 二、体积构成（本机实测）

| 部分 | 大小 | 是否随源码交付 |
|---|---|---|
| 纯代码（src / backend/src / admin/src / packages / tests / scripts / infra 配置 / server） | **3.5 MB**（356 个文件） | ✅ |
| `src/static/`（图标 + 示例图 + 两个 ONNX + ORT） | 39 MB | ✅（运行必需） |
| `backend/models/`（两个 ONNX） | 16 MB | 不进 git，镜像里带 |
| `infra/seed/`（演示照片） | 15.7 MB | 不进 git，打包时生成 |
| `docs/` | 39 MB | ✅（含两份 11 MB 的 docx 与报告配图） |
| `node_modules/`（根 + backend + admin） | 约 970 MB | ❌ `npm install` 重装 |
| `dist/`、`admin/dist/`、`packages/contracts/dist/` | 可变 | ❌ 构建产出 |
| `发布包/`（离线部署 tar.gz） | 502 MB | ❌ 单独交付 |

## 三、不随源码交付的东西

| 路径 | 为什么不带 | 怎么恢复 |
|---|---|---|
| `node_modules/` | 近 1 GB，平台相关 | `npm install && cd backend && npm install && cd ../admin && npm install` |
| `dist/`、`admin/dist/`、`packages/contracts/dist/` | 构建产物 | `npm run build:h5`、`cd admin && npm run build`、`cd packages/contracts && npm run build` |
| `发布包/x64/*.tar.gz` | 502 MB 离线镜像 | `sh infra/pack.sh all` |
| `backend/models/*.onnx` | 16 MB 权重 | 训练产物导出，或从 `发布包` 镜像里取 |
| `infra/seed/` | 含演示用户与照片 | `node backend/scripts/gen-demo-seed.ts` |
| `.env*` | 含密钥 | 复制 `.env.example` 后填 |

## 四、这份交付副本与原目录的差异

- **未包含 `server/`**（老原型服务）：它只被 `tests/weather.test.ts` 引用，而后端
  `backend/test/unit/weather.test.ts` 已经覆盖同一个映射函数，所以这条重复用例也一并没带；
- **未包含** `prototype/`、`image/`（早期原型图，另存在 `uniapp-设计资料/`）、
  `AI_SHILIU/`（抓取参考页）、`发布包/`（502 MB 离线包，单独交付）、
  `node_modules/`、`dist/`、`.env*`（密钥）；
- **模型跟着走**：`backend/models/*.onnx`（服务端）与 `src/static/models/*.onnx`（端上）都在；
- 其余代码与主仓库 `b0d0bcf` 一致。

## 五、原目录的清理记录（2026-10-21）

| 删掉/移出的 | 大小 | 理由 |
|---|---|---|
| `prototype/`、`image/` | 90 MB | 早期 HTML 原型与设计源图；已移出到同级 `uniapp-设计资料/`，不删 |
| `AI_SHILIU/` | 0.9 MB | 抓取参考的静态页面，全项目 0 处引用 |
| `.playwright-cli/`、`output/` | 6.9 MB | CDP 调试缓存与截图证据，可重新生成 |
| `.scratch/`、`.idea/`、`dist/` | 62 MB | 本地私钥/调试缓存、IDE 配置、构建产物 |
| `发布包.zip` | 1.0 GB | 与 `发布包/x64/*.tar.gz` 完全重复 |
| `发布包/.../` 解包目录 | 502 MB | 只保留 tar.gz |
| `test/`、`uniapp/` | 88 KB | HBuilderX 建的空模板项目，与本工程无关（`.gitignore` 里早注明） |

清理后顶层（不含隐藏目录）从 **16 个目录**降到 **11 个**，仓库体积从约 3.3 GB 降到 **约 1.9 GB**（含 `.git` 252 MB 与 502 MB 离线包）。

## 六、常用命令

```bash
npm install                       # 根依赖（前端构建 + 守门脚本）
npm test                          # 六条守门 + 62 条前端测试
npm run build:h5                  # 构建农户端 H5
cd backend && npm install && npm test   # 后端 332 条
cd admin && npm install && npm run build
sh infra/pack.sh all              # 打离线部署包
```

## 七、给接手的人三句话

1. **改契约先改 `packages/contracts/`**：类别顺序、期别词表、建议形状都在那儿，前后端各抄一份必然错位。
2. **规则是纯函数**：`packages/contracts/src/risk.ts` 里的预警不碰网络也不碰界面（`src/domain/rules.ts` 只再导出），加一条风险只改这里 + 词表。
3. **密钥有三处不能碰**：`backend/.env` 的 `KB_SIGNING_KEY`（只给 worker）、`infra/.env`（部署生成）、`.env`（构建期高德 key）。
