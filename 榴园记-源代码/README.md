# 榴园记 · 石榴园数字管家（源代码交付）

农户端（uni-app Vue3）+ 管理后台（Vue3）+ 后端（Fastify + PostgreSQL）三端一体。
拍照识别物候/病害、天气与八类致灾预警、知识库签名发布。

## 快速开始

```bash
npm install                       # 根依赖（前端构建 + 守门脚本）
npm test                          # 六条守门 + 前端测试
npm run build:h5                  # 构建农户端（产出 dist/build/h5）

cd backend && npm install && npm test   # 后端 332 条测试（需要 PostgreSQL）
cd ../admin && npm install && npm run build
```

本地起服务：

```bash
# 一次起前端 4399 + API 18090 的组合（见 scripts/serve.mjs 与 backend 的 README）
node scripts/serve.mjs 4399 dist/build/h5
```

## 这一份里有什么

- `src/` 农户端；`backend/` 服务端；`admin/` 后台；`packages/contracts/` 前后端共享契约
- `backend/models/` 与 `src/static/models/`：两个 ONNX 权重（**模型跟着代码走**）
- `docs/` 需求、技术方案、培训、答辩材料
- `infra/` 部署编排与一键打包脚本（离线包用 `sh infra/pack.sh all` 重新生成）

目录职责见 **[PROJECT_STRUCTURE.md](PROJECT_STRUCTURE.md)**。

## 三处密钥（都不在仓库里）

| 密钥 | 用途 | 放哪 |
|---|---|---|
| `KB_SIGNING_KEY` | 知识库包签名（ed25519 私钥） | 只给 worker 进程；`backend/.env` 或部署时生成 |
| JWT / 数据库口令 | 部署 | 复制 `.env.example` → `.env` 后填 |
| `VITE_AMAP_KEY` | 构建期高德地图 key | 根 `.env` |

## 与比赛三道后端题对应的代码

- ① 拍照识别：`backend/src/modules/vision/`（routes → service → engine → modes）
- ② 天气与裂果：`backend/src/modules/weather/`（取数）+ `packages/contracts/src/risk.ts`（规则，前后端共用；`src/domain/rules.ts` 只再导出）
- ③ 一键发布与签名：`backend/src/modules/admin/publish*.ts` + `backend/src/worker.ts`

详细讲法与接口传参见 `docs/培训/07-三个功能的接口交互.md`、`docs/答辩-后端三问.md`。
