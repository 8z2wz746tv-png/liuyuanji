# 不用 Docker 直接配环境：完整清单

> 从代码里查出来的确切要求（`backend/package.json` 的 engines、`config.ts` 的 required()、迁移里的语法、`node_modules` 里的原生模块）。
> 对照的另一条路是 Docker——那份看 `docs/部署操作手册.md`。

## 一、一句话结论

**需要装 4 样东西**：Node 24、PostgreSQL 17（**15 以上都行**）、两个数据库角色、一份 `.env`。
前端构建另需 npm 拉依赖，跑起来还要一个静态服务器或 Nginx。

## 二、必装（缺一个就跑不起来）

### 1. Node.js —— 版本卡得很死

| 项 | 要求 | 出处 |
|---|---|---|
| 版本 | **`>=24 <25`**（24.x，不能 22，也不能 26） | `backend/package.json` 的 `engines` |
| 为什么卡死 | 后端**不编译 TS**，直接 `node src/main.ts` 跑，靠 Node 24 自带的类型剥离 | `infra/docker/backend.Dockerfile` 注释 |
| 装错的表现 | 语法报错 / `ERR_UNKNOWN_FILE_EXTENSION` / 类型剥离不可用 | — |

```bash
node -v      # 必须 v24.x.x
npm -v       # 随 Node 一起装，无需单独装
```

⚠️ **不要用 `nvm use 22` 或系统的旧 node**。这台机器现在是 `v24.21.0`。

### 2. PostgreSQL —— 15 以上

| 项 | 要求 | 出处 |
|---|---|---|
| 最低版本 | **15**（迁移 031 用了 `NULLS NOT DISTINCT`，PG 15+ 才有） | `backend/migrations/031_admin_pw_time_and_price_uq.sql:22` |
| 项目实际用 | **17.6** | `infra/compose.all.yaml`、`infra/compose.yaml` |
| 建议 | 就用 17，跟部署包一致 | — |
| 客户端工具 | `psql`（建角色要用） | `initdb-deploy/01-roles.sh` |

⚠️ 用 14 或更早：迁移 031 会失败，**而且报的是语法错误，看不出是版本问题**。

```bash
psql --version    # psql (PostgreSQL) 17.x
```

### 3. 两个数据库角色（不是"建个库"就完了）

项目**故意用两个角色**：应用角色只读业务表，迁移角色能建表。少建一个，迁移 011 会失败（pg-boss 要建 schema）。

```bash
# 以超级用户连进去
psql -U postgres

CREATE DATABASE shiliu;
CREATE ROLE shiliu_migrate LOGIN PASSWORD '换成长密码' CREATEDB;
CREATE ROLE shiliu_app     LOGIN PASSWORD '换成长密码';

\c shiliu
GRANT CONNECT ON DATABASE shiliu TO shiliu_app, shiliu_migrate;
GRANT CREATE  ON DATABASE shiliu TO shiliu_migrate;   -- pg-boss 要
ALTER SCHEMA public OWNER TO shiliu_migrate;
GRANT USAGE ON SCHEMA public TO shiliu_app;
ALTER DEFAULT PRIVILEGES FOR ROLE shiliu_migrate IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO shiliu_app;
ALTER DEFAULT PRIVILEGES FOR ROLE shiliu_migrate IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO shiliu_app;
```

完整版（含注释与 `ON_ERROR_STOP`）在 `infra/initdb-deploy/01-roles.sh`，可直接照着抄。

⚠️ `GRANT CREATE ON DATABASE ... TO shiliu_migrate` **不能省**：pg-boss 启动时要自己建 `pgboss` schema，不给权限会报 `permission denied for database`，而现象是**迁移失败、服务起不来**。

### 4. 全部依赖（npm 装，不用手装）

后端 15 个生产依赖，全在 `backend/package.json`，`npm install` 自动拉：

| 包 | 版本 | 干什么 |
|---|---|---|
| `fastify` | 5.12.7 | Web 框架 |
| `@fastify/cookie` `cors` `helmet` `jwt` `rate-limit` `swagger` | 11/13/10/10/9 | Fastify 插件（鉴权、跨域、限流、文档） |
| `@sinclair/typebox` | 0.34.41 | 请求校验的 schema |
| `kysely` | 0.28.17 | SQL 查询构造器 |
| `pg` | 8.16.3 | PostgreSQL 驱动 |
| `pg-boss` | ^12.38.0 | 任务队列（**用 PostgreSQL，不需要 Redis**） |
| `jose` | 6.1.0 | JWT（EdDSA） |
| `decimal.js` | 10.6.0 | 金额精确计算 |
| **`onnxruntime-node`** | ^1.30.0 | **跑那两个模型**（原生模块） |
| **`sharp`** | ^0.35.5 | 图像预处理（原生模块） |
| `@shiliu/contracts` | `file:../packages/contracts` | 本地包，共享词表 |

> ✅ **好消息：不需要 Redis**。队列用的是 PostgreSQL（pg-boss），这是这个项目省事的地方之一。

### 5. 两个原生模块有系统级依赖（最容易踩）

`onnxruntime-node` 和 `sharp` 都带**预编译的二进制**，不是纯 JS。实测 `node_modules` 里有 6 个 `.node` 文件：

```text
onnxruntime-node/bin/napi-v6/{linux,darwin,win32}/{x64,arm64}/onnxruntime_binding.node
@img/sharp-darwin-arm64/lib/sharp-darwin-arm64-0.35.5.node
```

| 依赖 | 要求 | 不符会怎样 |
|---|---|---|
| **libc** | **glibc**（Ubuntu/Debian/CentOS/macOS ✅；**Alpine ❌**） | `Error loading shared library ld-linux-x86-64.so.2` —— 但表现是 **API 起不来、容器 unhealthy**，看日志才知道是推理库 |
| 架构 | 装依赖的机器架构要和跑的机器一致（x64 装好别搬到 arm64） | `cannot open shared object file` |
| sharp 的 libvips | `@img/sharp-libvips-*` 会自动装对应平台那份 | 图片预处理失败 |

⚠️ **这条是 Dockerfile 里专门写了的坑**：「必须是 glibc 基础镜像（slim），不能是 alpine（musl）」——自己配环境同理，**别用 Alpine Linux**。

## 三、`.env` 要填的全部变量

`backend/src/config.ts` 里 `required()` 的**一个都不能少**（缺了直接拒绝启动，并一次列出所有问题）。

| 变量 | 举例 / 怎么生成 | 说明 |
|---|---|---|
| `NODE_ENV` | `development` / `production` | 无默认值 |
| `PORT` | `18090` | API 端口 |
| `DATABASE_URL` | `postgres://shiliu_app:密码@127.0.0.1:5432/shiliu` | **应用角色** |
| `DATABASE_URL_MIGRATE` | `postgres://shiliu_migrate:密码@127.0.0.1:5432/shiliu` | **迁移角色** |
| `APP_ORIGIN` | `http://localhost` | H5 的 origin，cookie 域靠它 |
| `ALLOWED_ORIGINS` | `http://localhost` | CORS 白名单，**不许 `*`** |
| `JWT_PRIVATE_KEY` / `JWT_PUBLIC_KEY` | 见下「密钥怎么生成」 | Ed25519 一对 |
| `JWT_ISSUER` / `JWT_AUDIENCE` | `shiliu` / `shiliu-app` | 有默认值，可不写 |
| `REFRESH_REPLAY_KEY` | 随机 32 字节 | refresh 重放加密 |
| `OTP_HMAC_KEY` | 随机 32 字节 | 验证码的 pepper |
| `PHONE_ENCRYPTION_KEY` | 随机 32 字节 | 手机号加密（**丢了数据解不开**） |
| `PHONE_INDEX_KEY` | 随机 32 字节 | 手机号唯一索引 |
| `CURSOR_HMAC_KEY` | 随机 32 字节 | 同步游标签名 |
| `MEDIA_URL_KEY` | 随机 32 字节 | 照片签名 URL |
| `MEDIA_STORAGE_DRIVER` | `local-fs` | 生产要求 `s3`（config 会拒 `production + local-fs`） |
| `S3_*`（5 个） | — | 只在 `MEDIA_STORAGE_DRIVER=s3` 时必填 |
| `SMS_PROVIDER` | `dev` | **生产不许 `dev`**（会拒启动，因为是假短信） |
| `SMS_CREDENTIALS` | — | 非 `dev` 时必填 |
| `BUILD_SHA` | `dev-local` | `/health` 显示，排查用 |
| `KB_SIGNING_KEY` | 见下 | 只有 worker 需要 |

### 密钥怎么生成（最省事）

直接用项目自带的脚本，**不需要手搓**：

```bash
node infra/gen-env.mjs infra/.env
```

它会：生成 7 个随机密钥（`randomBytes(32).base64url`，**不是 `Math.random`**）→ 用 Node 内置 WebCrypto 生成 Ed25519 密钥对 → 自检 → 设权限 600。**零依赖**，只要 Node。

### 前端构建还要一个高德地图 key

`src/manifest.json` 里恒为空，构建前由 `scripts/inject-map-key.mjs` 从 `.env` 注入：

```
VITE_AMAP_KEY=你的key
```

（`npm run dev:h5` 和 `build:h5` 会自动先跑注入脚本。）没配**不报错**，地图页显示「还没配地图 key」。

## 四、跑起来要执行的动作

```bash
# 1. 装依赖（三个 package 各自装，或在前端根一次装）
cd backend && npm install
cd ../packages/contracts && npm install && npm run build   # 有 dist 才能被引用
cd ../.. && npm install                                    # 前端

# 2. 建表（32 个迁移，按序）
cd backend && npm run db:migrate

# 3. 灌演示数据（可选，只在空库时灌）
node scripts/seed-demo.ts
node scripts/kb-seed.ts        # 内置农事建议，幂等

# 4. 模型就位
npm run vision:models

# 5. 起两个进程（⚠️ 是两个，不是一个）
npm run dev          # API，监听 18090
npm run dev:worker   # worker，后台任务（导出、发布）
```

⚠️ **`api` 和 `worker` 是两个独立进程**，要么都起，要么导出/发布功能不可用。

## 五、前端部分

| 项 | 要求 |
|---|---|
| 依赖 | `vue 3.4.21`、`@dcloudio/uni-app 3.0.0-alpha-*`（**alpha 版，版本号钉死**）、`onnxruntime-web ^1.30.0`（本地兜底推理） |
| 开发 | `npm run dev:h5` → Vite 5.2.8，**默认 5173，只能用 `localhost` 访问，`127.0.0.1` 连不上**（实测） |
| 构建 | `npm run build:h5` → 产物在 `dist/`，交给 Nginx 或任意静态服务器 |
| 出 APK | **需要 HBuilderX**，不是命令行能做到的（uni-app 原生打包） |
| 后台管理 | `admin/` 是独立 Vite 应用，单独 `npm install && npm run build` |

⚠️ `@dcloudio/*` 是 `3.0.0-alpha-5020520260821001` 这种**带时间戳的 alpha 版**，升级会炸，别乱动。

## 六、不需要装的东西（很多人会多装）

| 常被误装 | 实际 |
|---|---|
| **Redis** | ❌ 不需要。队列用 pg-boss，跑在 PostgreSQL 里 |
| **Docker** | ❌ 这条路线不用 |
| **Python** | ❌ 跑服务不需要。只有训模型、或要把文档转 Word 才要 |
| **TypeScript 编译器** | ❌ 后端不编译（Node 24 直接跑 .ts）；前端由 Vite 处理 |
| **pnpm / yarn** | 选装，`package-lock.json` 是 npm 的格式，用 npm 最稳 |
| **Nginx** | 选装。开发不用，正式对外要（或 `npm run serve`） |

## 七、和 Docker 路线比，差在哪

| | 直接配环境 | Docker |
|---|---|---|
| 内存 | 实测约 **525 MB**（4 个进程） | 实测约 **525 MB**（4 个容器）**基本相同** |
| 要装 | Node 24 + PostgreSQL 17 + 角色 + .env | 只装 Docker Desktop |
| 版本踩坑 | **要自己保证** Node 24 / PG 15+ / glibc | 镜像里全固定 |
| 一次性配好 | 之后更轻（没有虚拟化层） | 多一层，但换来"换机器不用重配" |
| 适合 | **本机开发** | **演示、交付、换机器** |

> 内存实测数据（本机跑起来）：api 256 MB + worker 128 MB + postgres 115 MB + web 28 MB。
> 模型加载本身只要 **+49 MB**（RSS 72 → 121 MB），不吃内存。

## 八、最短路径（照着敲）

```bash
# 前置：Node 24.x、PostgreSQL 17 已装并启动

node -v                                  # v24.x
psql --version                           # 17.x

# ① 建角色（见 §二.3 的 SQL）
# ② 生成 .env
node infra/gen-env.mjs infra/.env
# ③ 编辑 infra/.env，至少填 DATABASE_URL / DATABASE_URL_MIGRATE / APP_ORIGIN / ALLOWED_ORIGINS

# ④ 装依赖
(cd packages/contracts && npm install && npm run build)
(cd backend && npm install)
npm install

# ⑤ 建表 + 模型
(cd backend && npm run db:migrate && npm run vision:models)

# ⑥ 起两个进程（两个终端）
(cd backend && npm run dev)
(cd backend && npm run dev:worker)

# ⑦ 自检
curl -s localhost:18090/health/live
curl -s localhost:18090/health/ready
curl -s localhost:18090/api/v1/vision/health

# ⑧ 前端（第三个终端）
npm run dev:h5            # 浏览器打开 http://localhost:5173
```

⚠️ 直接配环境时 API 默认端口是 **18090**（Docker 里前端经 nginx 走 80）。但**不要以为要手工配后端地址**——规则比这细：

| 场景 | 后端地址怎么来 |
|---|---|
| **H5**（`npm run dev:h5` / 浏览器打开） | **自动推导**：取页面地址的 host + 固定端口 `18090`。换网段/换机器都不用重新打包 |
| **App**（打包成 APK 之后） | 只能用 `VITE_API_BASE` 显式配 —— App 里没有 `location`，推不出来 |
| **同源部署**（nginx 把 `/api` 反代到后端） | 把 `VITE_API_BASE` 设成字符串 `same-origin`，请求走相对路径 `/api/v1/...` |

⚠️ **`VITE_API_BASE` 配成空串 ≠ 同源**。空串的含义是「**没接后端**」，前端会走离线/演示路径；要同源必须写 `same-origin` 这个显式标记（`src/services/backend/config.ts` 里两件事是分开的）。

⚠️ H5 下「推导出来的」**优先级高于配置的**：页面从 `http://192.168.1.5:5173` 加载，后端就必然是同一台机器的 18090。这时候 `VITE_API_BASE` 里写 `127.0.0.1` 只会出错——手机上 `127.0.0.1` 指的是手机自己。
