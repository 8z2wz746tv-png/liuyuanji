# 直接部署环境安装（Windows）

给「不装 Docker、直接跑 Node 进程」这条路线用。两个按钮，先 1 后 2。

```
1-下载离线包.bat      ← 在有网的机器上跑一次（约 350 MB）
      ↓  把整个项目目录拷到目标机器（含三处 node_modules）
一键装环境.bat        ← 每台机器跑一次；断网就加 -Offline
      ↑  要演示数据加 -WithDemoData（自动灌 demo.sql、建两个账号、拷照片）
启动开发环境.bat      ← 以后每天用这个起服务（PG + API + worker + H5 + 后台）
```

装完到能用只差这两次双击；剩下的只有「打 APK 要 HBuilderX」「对外要 Nginx」这类不在本脚本范围内的事。

> **换一台新电脑的完整清单**（拷什么、装什么、怎么验收、五个坑）见 `docs/换机器部署清单.md`。
> 本文只讲脚本本身怎么用。

## 一、它到底装了什么

| 件 | 版本 | 装到哪 | 为什么非它不可 |
|---|---|---|---|
| Node.js | **24.x**（`>=24 <25`） | `%LOCALAPPDATA%\shiliu-env\node` | 后端不编译 TS，直接 `node src/main.ts`，靠 Node 24 自带的类型剥离。22 或 26 直接语法错 |
| PostgreSQL | 17.6 便携版 | `%LOCALAPPDATA%\shiliu-env\pgsql` + `pgdata` | 迁移 031 用了 `NULLS NOT DISTINCT`，15 以下报的却是语法错，看不出是版本问题 |
| 数据库 | `shiliu` 库 + 两个角色 | 上面的实例里 | `shiliu_app` 只读写业务表（对审计表没有 UPDATE/DELETE，这是权限挡的，不靠代码自觉）；`shiliu_migrate` 能建表，pg-boss 要的 `pgboss` schema 靠它 |
| 配置 | `backend/.env` | 项目里 | 19 个必填项，`config.ts` 缺一个就拒绝启动，不给默认值 |

**没装的**（别多装）：Redis（队列是 pg-boss，跑在 PostgreSQL 里）、Python（只有训模型要）、TypeScript 编译器（Node 24 直接跑 `.ts`）、Docker。

## 二、为什么 PostgreSQL 是便携版

国内镜像站（阿里云 / 清华 / 华为）只镜像 PostgreSQL **源码**，没有任何 Windows 二进制，
也没有 Windows 安装包 —— 实测过，不是猜的。唯一不用翻墙的路子是 EDB 官方的便携 zip
（`postgresql-17.6-1-windows-x64-binaries.zip`，约 315 MB）。

便携版的额外好处，学生机上很实在：

- **不要管理员权限**，不写系统服务，不改进注册表；
- 卸载 = 删掉 `%LOCALAPPDATA%\shiliu-env`，系统一点没动；
- 端口被占时脚本自动往后找（5433、5434…）。

代价：**不常驻**。关机就停，下次用 `启动开发环境.bat` 或：

```bat
%LOCALAPPDATA%\shiliu-env\pgsql\bin\pg_ctl.exe -D %LOCALAPPDATA%\shiliu-env\pgdata start
```

## 三、离线怎么走

```bat
:: 有网的机器
1-下载离线包.bat
:: 然后把依赖也装一遍（离线机器上没有网，npm 装不了）
cd packages\contracts && npm install && npm run build
cd ..\..\backend && npm install
cd .. && npm install
cd admin && npm install

:: 整个项目目录拷到目标机器（三处 node_modules 约 1 GB，必须一起带）
:: 目标机器
一键装环境.bat -Offline
```

`-Offline` 的含义是**任何需要联网的步骤直接失败并说清缺哪个文件**，不会静默地"我去下一份"
——那样断网机器会跑到一半才炸，前面干完的活白费。

已有 `node_modules` 时脚本会跳过安装（这就是离线能跑起来的原因）。要强制重装加 `-Reinstall`。

## 四、常用参数

| 参数 | 作用 |
|---|---|
| `-DryRun` | 只体检，不下载不安装。先跑这个看缺什么 |
| `-Offline` | 不联网，只用 `offline\` 里的包 |
| `-Prepare` | 只下载离线包 |
| `-PgMode existing` | 只用本机已装的 PostgreSQL（必须 15+），会问一次 postgres 密码 |
| `-PgMode portable` | 强制用便携版 |
| `-PgPort 55432` | 换数据库端口（默认 5432） |
| `-SkipNpm` | 只装环境、建库、生成 `.env`，不碰 npm |
| `-Reinstall` | `node_modules` 已存在也重装 |
| `-Force` | 重建 `backend/.env`。**会换掉全部密钥**：已加密的手机号解不开、token 全失效 |

## 五、装完的目录长这样

```
%LOCALAPPDATA%\shiliu-env\
├── node\                    Node 24（解压版，不写 PATH 全局）
├── pgsql\                   PostgreSQL 17.6 便携版
├── pgdata\                  数据目录（删了 = 数据没了）
├── pg.log                   数据库日志，起不来先看它
├── pg-superuser.txt         postgres 超级用户密码
└── offline 缓存的 zip 不在这，在项目的 infra\setup\offline\
```

工具目录刻意用**纯 ASCII 路径**：项目路径是 `D:\榴园记\...`，PostgreSQL 的
`initdb`/`pg_ctl` 在中文路径下容易出编码问题，绕开比事后查划算。

## 六、踩坑清单

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 提示"当前是管理员窗口" | Windows 上 postgres 拒绝以管理员身份运行 | 关掉，用普通用户双击 |
| 迁移卡在第 11 个 | `pgboss` schema 没建（`GRANT CREATE ON DATABASE` 漏了） | 脚本已带这一步；手工补见 `docs/不用Docker配环境清单.md` §二.3 |
| 后端说"配置不合法" | `backend/.env` 缺项 | `cd backend && npm run config:check`，它会一次点完所有问题 |
| 点了发布一直是"排队中" | worker 没起 | worker 是独立进程，`npm run dev:worker` |
| 自己开命令行敲 `node` 报语法错 | 便携版 Node 只在启动脚本里生效 | 用 `启动开发环境.bat`，或手动把 `%LOCALAPPDATA%\shiliu-env\node` 加到 PATH 最前 |
| `'uni' 不是内部或外部命令` | `node_modules` 是从 macOS/Linux 拷来的，缺 Windows 的 `.bin` 垫片 | 加 `-Reinstall` 重装一次（脚本已会用 `.bin\uni.cmd` 这类探针识别这种树） |
| 地图页空白 | 没配 `VITE_AMAP_KEY` | 根 `.env` 里填高德 key，不配不报错 |
| 后台发布失败 | `KB_SIGNING_KEY` 是空的 | 公钥编译进 App 了，**不能自己生成一对**；要拿原来的私钥 |
| `GET /api/v1/kb` 返回 404 | 还没发过知识库包，也没打离线包 | 设计如此（不给 200 + 空包）。后台录内容 → 发布，或 `npm run build:kb` |
| 双击 .bat「闪一下就没了」 | 见第十一节，三种原因都写在那儿了 | 用 `debug` 参数跑一次，或从 cmd 窗口里跑 |

### 改 .bat 时的四条硬规矩（2026-10-22 全量检查的结论）

| 规矩 | 违反后的现象 |
|---|---|
| **CRLF 换行，不能是 LF** | cmd 把整个文件当一行，各种诡异行为（`1-下载离线包.bat` 就是这个问题，已修） |
| **不要加 UTF-8 BOM** | 第一行 `@echo off` 失效，屏幕上会刷一堆命令回显 |
| **中文 echo 必须配 `chcp 65001`** | 否则 GBK 代码页下全是乱码。文件用 UTF-8 存 + `chcp 65001` 是正常组合 |
| **`if (...)` 块内的 echo 不要出现裸括号** | 括号计数被破坏，块后面的行变成块外命令（轻则乱跑，重则 `exit /b` 直接关窗口） |

另外两条容易忘的：

- **块内不要写 `exit /b %VAR%`**：`%VAR%` 在解析整个块时就展开了，拿到的是块**外**的旧值。用 `if errorlevel 1 exit /b 1` 代替
- **`for /f` 里别执行「以引号开头的命令」**：cmd 会剥掉内层引号，命令变成垃圾。改成 `命令 > "%TEMP%\x.txt"` + `set /p VAR=<file`

## 七、还原 / 卸载

- 工具：删 `%LOCALAPPDATA%\shiliu-env`（数据库和照片一起没，先备份 `pgdata`）
- npm 源：删掉项目根 `.npmrc` 里带 `npmmirror` 的那两行
- 配置：删 `backend/.env`（删了就解不开已加密的手机号，没别的数据损失）

## 八、灌演示数据（可选，装完环境才做）

装环境只建表，**不灌业务数据**。要看到有园子、有 47 条识别记录、有照片的界面，**加一个开关就行**：

```powershell
.\一键装环境.bat -WithDemoData
```

它多跑第 8 步，四件事全自动：`demo.sql` → 演示农户的已知密码 → 后台管理员 → 照片拷进 `.media`。

手动分步（等价于那个开关，出问题时按这个拆）：

```powershell
cd backend
# ⚠️ seed-demo.ts 不读 .env（它是给容器注入环境变量用的），用 --env-file 喂进去
node --env-file=.env --experimental-strip-types scripts/seed-demo.ts
# 农户密码 + 后台管理员（重跑安全，"已存在"会沿用）
node --experimental-strip-types scripts/demo-credentials.ts
# 照片：种子里只有元数据，图片文件在 infra\seed\media，要落到 MEDIA_LOCAL_ROOT
Copy-Item ..\infra\seed\media\* .media\ -Recurse -Force
```

四个坑，都已实测：

| 坑 | 后果 | 原因 |
|---|---|---|
| 漏 `PHONE_INDEX_KEY` | 演示农户登录报"手机号或密码不对" | `phone_hmac` 是带 pepper 的 HMAC，种子是别的机器的 pepper 算的，必须按本机重算 |
| 漏拷 `infra\seed\media` | 记录里图片全空白 | 库里只存 `object_key`，文件得在 `MEDIA_LOCAL_ROOT` 下同名路径 |
| 库非空时重跑 | 直接跳过 | 判据是 `admin_users` 与 `users` 都为空，免得升级部署时往真库掺演示数据 |
| 先建管理员再 seed | seed 整段跳过 | 同一个判据。所以 `-WithDemoData` 一定是先 seed 再建号 |

灌完的本地演示账号：农户 `13941591440` / `Shiliu2026`，后台 `admin@shiliu.local` / `Shiliu2026`。

⚠️ `infra/seed/` 是 **gitignore** 的（含真实手机号与 16MB 照片）。用 `git clone` 拿到的树里没有它，
`-WithDemoData` 会明确告警并跳过这一步（不当成失败）。要演示数据就整目录拷贝项目。

## 九、这份脚本验证到哪一步（2026-10-22 实跑记录）

| 项 | 结果 |
|---|---|
| 镜像可达性 | ✅ npmmirror Node 包 200 / 36 MB；EDB 便携包 200 / 314.6 MB |
| 下载 → 解压 → initdb → 启动 PG | ✅ Node v24.22.1 + PostgreSQL 17.6（端口 5432，`database system is ready`） |
| 建库 + 双角色 | ✅ `shiliu` / `shiliu_app` / `shiliu_migrate`，授权齐全 |
| `backend/.env` | ✅ 19 个必填项 + Ed25519 一对，`loadConfig()` 校验通过 |
| 36 个迁移 | ✅ 1–36 全部 applied |
| 后端 API | ✅ `/health/live` 200、`/health/ready` 200（`schemaVersion: 36`）、`/api/v1/vision/health` 200（`ready:true`，两个 ONNX 已加载） |
| worker | ✅ 起来了（存储 local-fs）；私钥由 `启动开发环境.bat` 注入 → `✓ 有知识库签名密钥` |
| 农户端 H5 | ✅ `vite 5.2.8` 起在 http://localhost:5173，页面 200 |
| 管理后台 | ✅ `vite build` 通过（68 modules，122 kB js / 44 kB css） |
| 鉴权链路 | ✅ `GET /api/v1/scopes` 返回 401（路由已挂、守卫生效） |

**踩过并修掉的两个真坑**：

1. `& pg_ctl ... | Out-Null` 会挂死 —— postgres 子进程继承了管道句柄且长期存活，
   管道永不结束。现在改成把端口写进 `postgresql.conf`，用 `Start-Process -Wait` 启动。
2. 只看"node_modules 非空"会把 macOS 装的树当成装好了。现在按 `.bin\uni.cmd`、
   `@img\sharp-win32-x64` 这类平台探针判定。

**没验证的**：Linux/macOS 没做脚本（那条路用 Docker）；APK 打包需要 HBuilderX。

## 十、签名密钥（跟「发布」有关）

后台点「发布」要用 ed25519 私钥签包，端上用**编译进去的公钥**验签。私钥一旦对不上公钥，
表现是「后台显示发布成功、手机上什么都不更新」，而端上只报一句 `bad_signature`。

### 私钥放哪

| 位置 | 说明 |
|---|---|
| `.scratch\kb-dev-key.b64` | **唯一一份**，已 gitignore，不进仓库。丢了只能轮换 |
| `backend\.env` | `KB_SIGNING_KEY=` **保持空**。那文件 api 和 worker 都读，填了 api 也会拿到私钥 |
| 启动脚本 | `启动开发环境.bat` 启动前把私钥读出来，**只注入 worker 那个窗口** |

所以换机器/换密钥都不用改代码，把 `.scratch\kb-dev-key.b64` 带过去即可。

### 启动时自动做的检查

`启动开发环境.bat` 会调 `node infra/setup/kb-key.mjs check`，核对三处是否一致：

```
私钥  →（推出来的公钥）
        ↕ 一致？
packages/contracts/src/kbKey.ts     （端上验签读这里）
        ↕ 一致？
packages/contracts/dist/kbKey.js    （vite 真正加载的是这个）
```

任何一处不一致都会打 `[kb] MISMATCH`。常见两种：

- **私钥和 src 不一致** → 有人换了钥匙但没重建端上 → 跑 `轮换密钥.bat`
- **dist 过期** → `cd packages\contracts && npm run build`

### 换一对新钥匙

双击 **`轮换密钥.bat`**，它做四件事：生成密钥对 → 写 `kbKey.ts` → 重建 contracts →
删 `node_modules\.vite`（不清的话 vite 还用旧公钥验新包，全部拒收）。

跑完必须：① 关掉四个窗口，② 重跑 `启动开发环境.bat`，③ 后台点发布（版本号会 +1）。

⚠️ **代价**：公钥是编译进 App 的，轮换之后**已打好的 APK 全部收不到新包**。
只跑 H5 / 演示不受影响。正式环境请把私钥放密钥管理服务，别留在磁盘上。

## 十一、启停 / 重启（现场改代码用这个）

`启动开发环境.bat` 现在既能起，也能停和重启——**不用去任务管理器找进程**：

| 命令 | 行为 |
|---|---|
| `启动开发环境.bat` | 起四个窗口。**如果已经在跑**，会问 `Restart? [y/N]`：y 停掉重起，直接回车只打开浏览器 |
| `启动开发环境.bat restart` | 无条件先清老进程再起，不问 |
| `启动开发环境.bat stop` | 全停，**连便携 PostgreSQL 一起停**（数据不动） |
| `启动开发环境.bat debug` | 同 start，但回显每条命令——**双击闪退时用这个** |

> ⚠️ **架构说明（2026-10-22 重构）**：`启动开发环境.bat` 现在只有 5 行，是个壳；
> 真正的逻辑在 `start-dev.ps1`，清进程在 `stop-dev.ps1`。
> 原因很实在：cmd 脚本在这台机器上**没法自动化验证**（沙箱禁 cmd.exe），
> 而 bat 一旦写错就"闪一下就没了"、连错在哪都看不到。PowerShell 版每条分支都能实跑。

### 双击后窗口一闪就没了，怎么查

先按这个顺序看：

1. **跑 `启动开发环境.bat debug`**：会回显每条命令，卡在哪一行一眼可见
2. **或者从已有的 cmd 窗口里跑**（窗口不会自己关）：
   ```bat
   cd /d D:\榴园记\榴园记-源代码\infra\setup
   启动开发环境.bat
   ```
3. 直接把 `start-dev.ps1` 跑起来看报错：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File start-dev.ps1
   ```

已经被踩过、并且在 `start-dev.ps1` 里修掉的三类原因：

| 现象 | 原因 |
|---|---|
| 窗口秒关、无任何提示 | `$ErrorActionPreference='Stop'` + `pg_ctl` 往 stderr 写 "another server might be running"，PowerShell 把原生 stderr 当致命错误 → 脚本当场终止。**已改成 Continue，全部靠 `$LASTEXITCODE` 判断** |
| 卡住十几分钟不动 | `pg_ctl start` 接了管道（`\| Out-String`）：postgres 子进程继承管道句柄并长期存活，管道永远等不到 EOF。**已改成直接调用 + 问 `status`** |
| 报「重复的键 https_proxy / HTTPS_PROXY」 | PowerShell 5.1 的 `Start-Process` 拼环境变量字典时，大小写两份代理变量会撞车。**已在小写那份上做清理** |

清进程的实际逻辑在 `stop-dev.ps1`，三条判据并用（窗口标题 `shiliu-*` → 端口 18090/5173/4398 → 命令行特征），
`taskkill /T` 连 npm 那层子进程一起带走，最后等端口真正空出来才返回，避免下一个进程 `EADDRINUSE`。

### 什么时候**不用**重启

改代码基本都不用重启，两条热更新已经在跑：

| 改了什么 | 谁负责热更新 |
|---|---|
| `src\**`（农户端 .vue / .ts） | vite HMR，浏览器里立刻变 |
| `admin\src\**` | vite HMR |
| `backend\src\**`（.ts） | `node --watch` 自动重启进程 |
| `students\` 训练脚本 | 不在服务里，跟这个脚本无关 |

### 什么时候**必须** `restart`

| 情况 | 为什么 |
|---|---|
| 改了 `backend\.env` | dotenv 只在进程启动时读一次 |
| 装了新 npm 依赖 | 新包不会进正在跑的进程 |
| 重建了 `packages\contracts` 的 dist | `--watch` 只盯 `backend\src`，看不到 `contracts\dist` 变了 |
| 某个 `--watch` 进程已经退出了 | 端口占用 / 未捕获异常会让它停下，得重新起 |
| 轮换了签名密钥 | worker 要拿到新私钥（bat 每次启动时注入） |

### 现场改代码的推荐顺序

```
1) 改代码                     → 前端 HMR / 后端 --watch 自己生效，先在浏览器里看
2) 改了 .env / 装了依赖 / 重建了 contracts
   → 双击 启动开发环境.bat  → 回车（选 Y）
3) 想全部收工 → 启动开发环境.bat stop
```

⚠️ 两个细节：

- **`stop` 会停 PostgreSQL**，数据在 `%LOCALAPPDATA%\shiliu-env\pgdata`，下次起会重新拉，不丢。
- **清进程只认本项目的进程**（判据里要求「便携 node」或「命令行含本仓库路径」），
  不会误杀 WorkBuddy、IDE 或别的项目开的 node。

