# 前端镜像：构建 H5 → 塞进 nginx。
#
# ⚠️ **基础镜像参数必须在所有 `FROM` 之前声明一次**。
#    每个 `ARG` 只对它后面那个 `FROM` 生效；中途再声明一个的话，
#    后面那个 `FROM` 看到的是空值，报 `base name (${X}) should not be blank`（实测）。
#    默认值是**官方名**（仓库保持可移植），打包时可以用 `--build-arg` 指到本地那份 ——
#    因为 BuildKit **总是拿 FROM 里的名字去 docker.io 解析**，
#    即使本地已经有同名镜像、即使它连不上 Docker Hub。
ARG NODE_IMAGE=node:24-alpine
ARG NGINX_IMAGE=nginx:1.27-alpine

# ⚠️ **两阶段**：第一阶段有 node 和源码（大），第二阶段只有 nginx + 静态文件（小）。
#    最终镜像里没有 node_modules、没有源码、没有 vite。
#
# ⚠️ 构建上下文是仓库根。
#    构建命令：`docker build -f infra/docker/web.Dockerfile .`

# ═══ 阶段一：构建 H5 ═══
FROM ${NODE_IMAGE} AS build
WORKDIR /app

# ⚠️ **同源部署**：前端发相对路径 `/api/v1/...`，由 nginx 反代到后端。
#    好处是消掉 CORS 和跨域 cookie 那一整类问题（现场踩过好几次）。
#    要改成前后端不同域，把这个 build-arg 换成完整地址即可。
ARG VITE_API_BASE=same-origin

# ⚠️ 高德 key **不写进仓库**，只在构建时注入（scripts/inject-map-key.mjs 会
#    写进 manifest.json 再还原，保证仓库里那份恒为空）。
#    不传也能构建 —— 地图那块显示"还没配地图 key"，不静默降级成灰图。
ARG VITE_AMAP_KEY=
ARG VITE_AMAP_SECURITY=

COPY package.json package-lock.json ./
# ⚠️ `postinstall` 会调 `scripts/patch-noble-hasown.mjs`（App 端 V8 没有 Object.hasOwn）。
#    它必须在 `npm ci` **之前**进镜像，否则 postinstall 找不到文件 → 容器里构建直接失败
#    （宿主上从仓库跑 `npm ci` 永远碰不到这个错，所以很容易漏）。
COPY scripts/patch-noble-hasown.mjs ./scripts/
# ⚠️ 共享包要先装、先构建：H5 和 `admin/` **都**从这里取词表与守门，
#    而它的 `main` 指向 `dist/` —— 不先构建，两个前端都报找不到模块。
COPY packages/contracts ./packages/contracts
RUN npm ci --no-audit --no-fund
RUN npm --prefix packages/contracts run build

# ⚠️ 这几个是 `npx uni build`（Vite）真正要吃的：
#    `index.html` 是 Vite 的入口，少了会报 "Could not resolve entry module"；
#    `vite.config.ts` 定别名和插件；`tsconfig.json` 定路径别名（@/ → src/）。
COPY index.html vite.config.ts tsconfig.json ./
COPY src ./src
COPY scripts ./scripts

# ⚠️ key 必须在**构建前**注入 manifest.json（uni-app 的 H5 只从那里读地图 key）
RUN if [ -n "$VITE_AMAP_KEY" ]; then \
      node scripts/inject-map-key.mjs; \
    else \
      echo "  ⚠️ 没传 VITE_AMAP_KEY —— 构建出来的包地图不可用（页面会如实提示）"; \
    fi

ENV VITE_API_BASE=$VITE_API_BASE
# ⚠️ 高德两个 key 要显式转成 ENV：`inject-map-key.mjs` 和 Vite 都从**环境变量**读，
#    ARG 虽然对 RUN 可见，但 npm 子进程里更稳的是 ENV（这里踩过一次：
#    只给 ARG，构建出来的 manifest 里 key 是空的，包里的地图就死了）。
ENV VITE_AMAP_KEY=$VITE_AMAP_KEY
ENV VITE_AMAP_SECURITY=$VITE_AMAP_SECURITY
RUN npm run build:h5

# ⚠️ **后台管理前端跟 H5 同一个镜像、同一个 nginx**，挂在 `/admin/` 下。
#    给它单独一个容器就得多一套 nginx 配置和一份反代，而它俩本来就同源。
#    ⚠️ 但**不并进 H5 那个包**：管理接口的名字和参数不该随用户包一起被下载到
#       （见 docs/后台管理系统清单.md §九 分叉 A）。
#    ⚠️ 先 `npm ci` 再 build：`admin/` 有自己的 package.json / lock。
COPY admin ./admin
RUN npm --prefix admin ci --no-audit --no-fund
RUN npm --prefix admin run build

# ═══ 阶段二：nginx ═══
FROM ${NGINX_IMAGE}

# ⚠️ 用 envsubst 在**启动时**生成配置，把 `BACKEND_UPSTREAM` 填进去 ——
#    这样同一个镜像能用在"两台机器"和"一台机器"两种部署上，
#    不用为不同的后端 IP 重新构建。
COPY infra/docker/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY infra/docker/web-entrypoint.sh /docker-entrypoint.d/40-shiliu-check.sh
# ⚠️ 755 不是 +x —— 见 backend.Dockerfile 里同一处的说明
RUN chmod 755 /docker-entrypoint.d/40-shiliu-check.sh

COPY --from=build /app/dist/build/h5 /usr/share/nginx/html
# ⚠️ 后台挂在 `/admin/` 子目录下（见 admin/vite.config.ts 的 `base`）
COPY --from=build /app/admin/dist /usr/share/nginx/html/admin

# ⚠️ 默认值是同机部署（all-in-one compose）用的。
#    两台机器时在 compose 里传 `BACKEND_UPSTREAM=http://<后端机器IP>:18090`。
ENV BACKEND_UPSTREAM=http://api:18090

EXPOSE 80

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1/ || exit 1
