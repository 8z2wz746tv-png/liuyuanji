# 三个功能的「单文件版」代码

每个功能一个文件，**能直接跑**，不用读整个工程。

⚠️ **三个 demo 都直接 import 真实现**（下面那张表），**自己不判任何业务规则**：
没有阈值表、没有分档 `if`、没有自带副本。这样演示结论永远跟线上一致 ——
以前每个文件各抄一份判定，改完规则 demo 还在打印旧结论，比没有 demo 更坏。

| 文件 | 功能 | 直接 import 的真实现 |
|---|---|---|
| `01-recognize.mjs` | 拍照识别（预处理 → ONNX 推理 → 解码 → 结论） | `backend/src/modules/vision/model/index.ts` + `modes/*` + `@shiliu/contracts` |
| `02-weather-risk.mjs` | 天气与八类致灾因素（含裂果） | `@shiliu/contracts` 的 `risk.ts`（+ `weather/service.ts` 的 `mapOpenMeteo`，仅 `--live`） |
| `03-publish-sign.mjs` | 发布签名（确定性序列化 → ed25519 → 验签） | `backend/src/modules/admin/publish.ts` + `@shiliu/contracts` 的 `stable.ts` |

## 怎么跑（装好依赖的本机）

⚠️ 三个都要带 `--experimental-strip-types`：它们 import 的是 `.ts` 真实现。
容器里的 Node 版本可能比本机旧，所以命令里显式写出来，别依赖默认开。

```bash
cd backend
node --experimental-strip-types demo/01-recognize.mjs
node --experimental-strip-types demo/01-recognize.mjs --mode close --image demo/samples/disease.jpg
node --experimental-strip-types demo/02-weather-risk.mjs --stage fruit_growth --temp 36.5 --rain-48h 30 --irrigation-days 13
node --experimental-strip-types demo/03-publish-sign.mjs
KB_SIGNING_KEY=$(cat ../infra/kb-signing-key.txt) node --experimental-strip-types demo/03-publish-sign.mjs   # 用包里真实密钥
```

## 怎么跑（现场：解包后的目录里，不用装 Node）

```bash
# 进解包目录后（docker compose 已经起好）
docker compose -f infra/compose.all.yaml exec api node --experimental-strip-types backend/demo/01-recognize.mjs
docker compose -f infra/compose.all.yaml exec api node --experimental-strip-types backend/demo/01-recognize.mjs --mode close
docker compose -f infra/compose.all.yaml exec api node --experimental-strip-types backend/demo/02-weather-risk.mjs --stage fruit_growth --temp 36.5 --rain-48h 30 --irrigation-days 13
# 签名：在 worker 里跑（只有它有私钥，会自动用环境变量里的 KB_SIGNING_KEY）
docker compose -f infra/compose.all.yaml exec worker node --experimental-strip-types backend/demo/03-publish-sign.mjs
```

## 每个脚本「跑对了」长什么样

**01 整树**：`结论   成熟 · ripe`（自带示例图的实际输出）
**01 近景**：`结论   黑斑病（置信度 0.998）`
**02 恶劣天气**：`需要提醒的：3 条 → 裂果(高)、日灼(中)、连阴雨病害(中)`
**03 签名**（用真实密钥）：
```
与 App   一致
验签（原包）      通过
验签（改一个字节） 拒绝（正确）
验签（换一把公钥） 拒绝（正确）

结论：通过
```
退出码 0 = 通过；非 0 = 有问题（01 没给出结论、03 验收失败都会返回非 0，方便现场判断）。

## 现场出问题先看这三条

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 01 报 `Cannot find module 'onnxruntime-node'` | 不在 `backend/` 目录跑，或没装后端依赖 | `cd backend` 再跑；现场用 `docker compose exec api` |
| 任意一个报 `Unknown file extension ".ts"` / 语法错 | 漏了 `--experimental-strip-types` | 命令补上这个参数（见上） |
| 01 报 `找不到模型` | `backend/models/*.onnx` 不在 | 包里的镜像自带；本机跑先 `cp src/static/models/*.onnx backend/models/` |
| 03 打「与 App 不一致」 | 用的不是 App 里那把公钥对应的私钥 | 换 `infra/kb-signing-key.txt` 里那把；否则发出去的包所有手机拒收 |
