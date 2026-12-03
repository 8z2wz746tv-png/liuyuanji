# 后端镜像：API 和 worker 共用这一个。
#
# ⚠️ **不编译 TS**。Node 24 自带类型剥离，`node src/main.ts` 直接跑
#    （`--experimental-strip-types` 在 24 里已经不需要了）。
#    代码里也没有 enum / namespace / 参数属性 / decorator 这类剥不掉的语法 ——
#    所以省掉一整个构建阶段，镜像里跑的就是仓库里那份源码，出问题好对。
#
# ⚠️ **构建上下文是仓库根**，不是 `backend/`：因为
#    `backend/package.json` 里写着 `"@shiliu/contracts": "file:../packages/contracts"`，
#    两条路径的相对关系必须保住（`/app/backend` 和 `/app/packages/contracts`）。
#    构建命令：`docker build -f infra/docker/backend.Dockerfile .`

# ⚠️ 基础镜像做成 ARG：默认是**官方名**（仓库保持可移植，换谁都能构建），
#    打包时可以指到本地已有的那份（`--build-arg NODE_IMAGE=...`）。
#    需要这个是因为 BuildKit **总是拿 FROM 里的名字去 docker.io 解析**，
#    即使本地已经有同名镜像、即使它压根连不上 Docker Hub。
#    实测：镜像源只给 arm64 时，只能按 digest 把 amd64 那份拉到本地再指过来。
# ⚠️ **必须是 glibc 基础镜像（slim），不能是 alpine（musl）**：
#    服务端推理用 `onnxruntime-node`，它带的原生库是 glibc 编的
#    （`libonnxruntime.so.1` 依赖 `ld-linux-x86-64.so.2`）。alpine 上 import 直接崩：
#    `Error loading shared library ld-linux-x86-64.so.2` —— 而表现是 API 起不来、
#    容器 unhealthy，看日志才知道是推理库。`sharp` 的预编译包同理。
#    ⚠️ 这条以前是"零原生模块、所以用 alpine 没问题"，加了推理之后不成立了。
ARG NODE_IMAGE=node:24-slim
FROM ${NODE_IMAGE}

# ⚠️ alpine 是 musl。整个后端**零原生模块**
#    （实测 `find backend/node_modules -name '*.node'` 为空），所以没有兼容问题。
WORKDIR /app

# ── 依赖层：先只拷清单，改代码不用重装依赖 ──
COPY packages/contracts/package.json packages/contracts/package-lock.json ./packages/contracts/
COPY backend/package.json backend/package-lock.json ./backend/

# ⚠️ contracts 的入口是 `dist/index.js`（package.json 的 main），**必须先构建**。
#    构建在宿主机做（见 infra/pack.sh），这里只拷产物 —— 镜像里不带 typescript。
COPY packages/contracts/dist ./packages/contracts/dist

# ⚠️ `--omit=dev`：devDeps 只有 @types/node、@types/pg、typescript，运行时一个都不用。
# ⚠️ `--ignore-scripts`：没有需要编译的依赖，禁掉更安全（少一个供应链面）。
RUN cd backend && npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ── 源码层 ──
COPY backend/src ./backend/src
COPY backend/migrations ./backend/migrations
COPY backend/scripts ./backend/scripts
# 三个功能的单文件版（现场 `docker compose exec api node backend/demo/01-recognize.mjs` 用）
COPY backend/demo ./backend/demo
COPY backend/tsconfig.json ./backend/

# ⚠️ **两个 ONNX 权重必须进镜像**（16 MB）：没有它 `POST /vision/identify`
#    一律返回 INFERENCE_FAILED —— 表现是"拍照识别永远失败"，而日志里只有一句
#    "找不到生长期模型"。前端还有本地兜底（B 方案），但服务端那条主路会整个空掉。
#    权重是**平台无关**的，所以放进镜像没有兼容问题。
#    ⚠️ 缺文件时**不让构建失败**（模型没跑过 `npm run vision:models` 的机器仍能构建），
#       但会在下面 RUN 里打一行警告，部署时看构建日志就知道。
COPY backend/models ./backend/models/

# ⚠️ **演示数据种子**（`infra/seed/`：demo.sql + 演示园子的照片）。
#    第一次启动时空库自动灌一次（见 scripts/seed-demo.ts），这样部署完整出来的
#    跟开发机一致：有农户账号、有园子有两株树、有识别记录和照片、后台内容齐全。
#    ⚠️ 种子是**可选的**：没有它包照样能起（`seed-demo.ts` 会跳过）。
COPY infra/seed ./seed
COPY infra/docker/api-entrypoint.sh /app/entrypoint.sh

# ⚠️ **改回符号链接**。宿主机上 `backend/node_modules/@shiliu/contracts` 指向
#    `../../../packages/contracts`；而 `npm ci` 会把 file: 依赖装成**实体拷贝**。
#    不改成链接的话镜像里是**另一份** contracts —— 改了 `packages/contracts`
#    而镜像没变，会出现"改了没生效"这种最难查的问题。
# ⚠️ `chmod 755` **不是 `chmod +x`**：COPY 会保留宿主机的权限位，
#    而这个文件在宿主机上是 700 —— `+x` 只补执行位，group/others 仍然**没有读位**。
#    容器以 `node`(uid 1000) 跑、不是 owner，于是 `/bin/sh` 连读都读不了，
#    报的是 "can't open ...: Permission denied"（看着像文件不存在，其实是权限）。
RUN rm -rf backend/node_modules/@shiliu/contracts \
 && ln -s ../../../packages/contracts backend/node_modules/@shiliu/contracts \
 && chmod 755 /app/entrypoint.sh

# ⚠️ **规范化读权限**。`COPY` 会**原样保留宿主机的权限位**，而仓库里
#    个别文件是 600（实测 `backend/src/config.ts` 就是）——
#    容器以 `node`(uid 1000) 跑、不是 owner，于是读不了那个文件，
#    报 `EACCES: permission denied, open '/app/backend/src/config.ts'`。
#    ⚠️ 这类问题的坑在于**只有那一个文件坏**：99% 的文件是 644，构建照过、
#       类型检查照过，只有真跑到它的那条路才炸。所以不能靠"记得 chmod 那几个"，
#       要在镜像里统一规范化 —— 这样任何 umask 的机器构建出来都能跑。
#    `X`（大写）= 只给目录加执行位，不给普通文件加。
RUN chmod -R a+rX /app/backend /app/packages/contracts /app/entrypoint.sh

# ⚠️ 构建期就验一次 contracts 能被加载 —— 不然这个错会等到第一个请求才炸。
RUN cd backend && node -e "import('@shiliu/contracts').then((m) => console.log('  ✓ contracts 可加载，' + Object.keys(m).length + ' 个导出'))"

# ⚠️ 媒体存储默认本地磁盘，挂载点固定在这里（compose 里挂卷）。
#    用 s3 时这个目录空着也不影响。
# ⚠️ **变量名必须是 `MEDIA_LOCAL_ROOT`** —— 那是 `config.ts` 真正读的名字。
#    原来写的是 `MEDIA_LOCAL_DIR`（没人读），于是本地存储模式下照片全写到
#    容器内的 `/tmp/shiliu-media`：既没进挂载卷、容器一重建就全没了，
#    而且 `/data/media` 那个卷永远空着。实测照片接口 500（ENOENT）。
ENV MEDIA_LOCAL_ROOT=/data/media

# ⚠️ **必须在 `USER node` 之前用 root 建目录并改属主**：
#    compose 把匿名卷挂到 `/data/media`，卷的属主取自镜像里那个目录。
#    不建的话卷是 root:root，而容器以 `node` 跑 —— 写不进去，
#    首次启动拷演示照片会失败，表现是照片接口 500、一张图都显示不出来。
#    ⚠️ 放在 USER node 之后跑 chown 会直接 `Operation not permitted`（实测构建失败）。
RUN mkdir -p /data/media && chown -R node:node /data/media

# ⚠️ **非 root 运行**（node 镜像自带 uid 1000 的 `node`）。
USER node

EXPOSE 18090

# ⚠️ 健康检查打 `/health/live`，**不是 `/health/ready`**：
#    ready 要求数据库和 schema 都就绪，用它做容器健康检查会因为
#    数据库抖一下就把 API 重启掉 —— "进程活着"和"依赖可用"是两件事。
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||18090)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# ⚠️ 入口先等数据库、再跑迁移、最后才起服务。
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["api"]
