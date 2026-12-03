#!/bin/sh
# 打包：构建镜像 → 导出成 tar → 附上 compose 和启动脚本。
#
# 产物可以直接拷到**没有外网**的机器上，`docker load` 之后就能起 ——
# 现场不需要联网拉任何东西。
#
# 用法：
#   sh infra/pack.sh              # 打全部（后端 + 前端）
#   sh infra/pack.sh backend      # 只打后端
#   sh infra/pack.sh web          # 只打前端
#
# 产物在 `infra/dist/`：
#   shiliu-backend.tar        后端镜像（含 Node、依赖、源码）
#   shiliu-web.tar            前端镜像（nginx + 构建好的 H5）
#   shiliu-images-postgres.tar  PostgreSQL 基础镜像
#   shiliu-deploy-<时间>.tar.gz  上面全部 + compose + 说明（一个包拷走）
set -e

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$DIR/.." && pwd)
# ⚠️ 产物目录。默认放仓库根的 `发布包/<架构>/` ——
#    两个架构**分开放**，因为现场拿错的那个装上去才报 `exec format error`，
#    而那是在另一台机器上、没法当场重打。分目录比看文件名可靠。
#    `OUT_DIR=... sh infra/pack.sh` 可以改到别处。
PLATFORM="${PLATFORM:-linux/amd64}"
PLAT="--platform $PLATFORM"

OUT="${OUT_DIR:-$ROOT/发布包/$([ "${PLATFORM:-linux/amd64}" = "linux/amd64" ] && echo x64 || echo arm64)}"
WHICH="${1:-all}"
STAMP=$(date '+%Y%m%d-%H%M')

cd "$ROOT"

# 什么时候跑：改了后端/前端，或改了 infra/docker/* 之后要出发布包时；一次跑完
#   构建 → 导出镜像 → 装配部署目录 → 打 tar.gz。
# 依赖命令：docker（构建 + save 基础镜像）、node（构建 contracts、导演示种子），
#   缺任何一个都会在下面 need 这里直接退。另外机器要能解析三个基础镜像名：
#   后端 node:24-slim、前端 nginx:1.27-alpine、库 postgres:17.6-alpine
#   （都可用环境变量换成本地能解析的全名）。
# 产物落点以代码为准：OUT 默认 发布包/<x64|arm64>/ —— 文件头写的 infra/dist/ 是旧路径。
need() { command -v "$1" >/dev/null 2>&1 || { echo "  ❌ 缺 $1"; exit 1; }; }
need docker
need node

echo "══ 打包石榴记账后端/前端 ══"

# ── ① contracts 必须先构建（后端镜像里只有它的 dist） ──
# ⚠️ 不构建的话镜像里 `@shiliu/contracts` 的入口 `dist/index.js` 不存在，
#    后端第一个请求就会炸在 import 上。
if [ ! -d packages/contracts/dist ]; then
  echo "  contracts/dist 不存在 —— 先构建"
  (cd packages/contracts && npm ci --no-audit --no-fund && npm run build)
else
  echo "  ✓ packages/contracts/dist 在（要强制重建就删掉它再跑）"
fi

# ── ①.5 服务端推理要用的 ONNX 权重 ──
# ⚠️ 权重**不进 git**（16 MB 二进制）。打包前必须确保 `backend/models/` 里有，
#    否则后端镜像里没有模型 → `POST /vision/identify` 全部 INFERENCE_FAILED。
#    优先用 `npm run vision:models` 的回落到 `src/static/models/`（那两份是进仓库的），
#    所以**全新 clone 也能打出带模型的包**。
mkdir -p backend/models
for f in phenology_yolo11n.onnx disease_cls_yolo11n.onnx; do
  if [ ! -f "backend/models/$f" ]; then
    if [ -f "src/static/models/$f" ]; then
      cp "src/static/models/$f" "backend/models/$f"
      echo "  ✓ backend/models/$f ← 从 src/static/models 复制"
    else
      echo "  ❌ 缺 backend/models/$f —— 先跑 (cd backend && npm run vision:models)"
      exit 1
    fi
  fi
done

# ── ①.4 演示数据种子（农户 + 园子 + 记录 + 照片 + 后台内容） ──
# ⚠️ 没有种子的话，部署完 App 里没有农户账号、园子空、一张照片也没有 ——
#    现场演示是个空壳，跟"文档里说有一个演示农户"对不上。
# ⚠️ 从**本机开发库**导出（`DEMO_FARM_ID` 指定那个园子）。导不出就警告并继续：
#    没有演示数据的包仍然能用（只是第一次要自己注册）。
echo "  生成演示数据种子…"
if (cd backend && node --experimental-strip-types scripts/gen-demo-seed.ts) 2>&1 | sed 's/^/    /'; then
  :
else
  echo "  ⚠️ 演示数据没导出成功（包仍可打，但第一次启动库里是空的）"
fi

mkdir -p "$OUT"

# ── ② 构建镜像 ──
#
# ⚠️ **默认打 linux/amd64**：现场那两台是 x86 Windows。
#    在 Apple Silicon 上构建 amd64 走 QEMU 模拟（前端那次要几分钟）。
#    要在 arm64 上本地跑测试就 `PLATFORM=linux/arm64 sh infra/pack.sh`。
# ⚠️ **基础镜像必须能解析**。BuildKit **总是拿 FROM 里的名字去 docker.io 查**，
#    即使本地已经有那份镜像、即使它根本连不上 Docker Hub ——
#    表现是构建卡在 `resolve docker.io/library/node:...` 直到超时。
#    所以这里允许把 `FROM` 里的名字换成"本地能解析到的那个"（比如镜像源的全名）。
#    默认值就是官方名，**仓库保持可移植**；本机打包时用环境变量指过来。
# ⚠️ **高德 key 必须一起打进前端**：不传的话包里地图显示"还没配地图 key"，
#    而开发机上明明有 —— 现场会觉得"打包打漏了"。
#    从仓库根的 `.env` 读（那本来就不进 git），打包时注入构建。
if [ -f "$ROOT/.env" ]; then
  AMAP_KEY=$(grep -E '^VITE_AMAP_KEY=' "$ROOT/.env" | head -1 | cut -d= -f2-)
  AMAP_SEC=$(grep -E '^VITE_AMAP_SECURITY=' "$ROOT/.env" | head -1 | cut -d= -f2-)
fi
AMAP_KEY="${AMAP_KEY:-${VITE_AMAP_KEY:-}}"
AMAP_SEC="${AMAP_SEC:-${VITE_AMAP_SECURITY:-}}"
if [ -z "$AMAP_KEY" ]; then
  echo "  ⚠️ 没找到 VITE_AMAP_KEY（.env 里没有）—— 包里的地图会不可用"
fi

NODE_IMAGE="${NODE_IMAGE:-node:24-alpine}"
# ⚠️ **后端要 glibc（slim），前端构建阶段 alpine 就行**：
#    后端要加载 onnxruntime-node/sharp 的原生库（glibc 编的），alpine 上 import 直接崩。
#    前端构建阶段只跑 node 脚本 + vite，没有原生模块，alpine 更快更小。
BACKEND_NODE_IMAGE="${BACKEND_NODE_IMAGE:-node:24-slim}"
NGINX_IMAGE="${NGINX_IMAGE:-nginx:1.27-alpine}"
BUILD_ARGS="--build-arg NODE_IMAGE=$NODE_IMAGE --build-arg NGINX_IMAGE=$NGINX_IMAGE \
  --build-arg VITE_AMAP_KEY=$AMAP_KEY --build-arg VITE_AMAP_SECURITY=$AMAP_SEC"
BACKEND_BUILD_ARGS="--build-arg NODE_IMAGE=$BACKEND_NODE_IMAGE --build-arg NGINX_IMAGE=$NGINX_IMAGE"

echo "  目标平台 $PLATFORM"
# ⚠️ 跨架构时提醒一句：打完的镜像在本机跑不了，别拿 `docker compose up` 当验证。
case "$PLATFORM" in
  *amd64*) [ "$(docker version --format '{{.Server.Arch}}' 2>/dev/null)" = "arm64" ] && \
    echo "    （本机是 arm64，会走 QEMU 模拟；打出来的镜像**只能在那台 x86 机器上跑**）" ;;
esac

if [ "$WHICH" = "all" ] || [ "$WHICH" = "backend" ]; then
  echo "  构建后端镜像…"
  docker build $PLAT $BACKEND_BUILD_ARGS -f infra/docker/backend.Dockerfile -t shiliu-backend:latest .
  docker save shiliu-backend:latest -o "$OUT/shiliu-backend.tar"
  echo "    → shiliu-backend.tar  $(du -h "$OUT/shiliu-backend.tar" | cut -f1)"
fi

if [ "$WHICH" = "all" ] || [ "$WHICH" = "web" ]; then
  echo "  构建前端镜像（这一步要几分钟：要装依赖 + 跑一次完整构建）…"
  docker build $PLAT $BUILD_ARGS -f infra/docker/web.Dockerfile -t shiliu-web:latest .
  docker save shiliu-web:latest -o "$OUT/shiliu-web.tar"
  echo "    → shiliu-web.tar  $(du -h "$OUT/shiliu-web.tar" | cut -f1)"
fi

# ── ③ 基础镜像也要一起带走 ──
# ⚠️ 只导出自己的镜像是不够的：`postgres:17.6-alpine` 和 `nginx:1.27-alpine`
#    在现场那台机器上**也要能拉到**，没网就起不来。
if [ "$WHICH" = "all" ] || [ "$WHICH" = "backend" ]; then
  echo "  导出 PostgreSQL 基础镜像…"
  # ⚠️ **先看本地有没有，有就别 pull**。`docker pull` 每次都要连 Docker Hub
  #    确认一次，网络不通就整条打包失败 —— 而镜像明明在本机躺着。
  # ⚠️ 用 `docker image ls -q` 而不是 `docker image inspect` 判在不在：
  #    这台机器上 inspect 对**确实存在**的 `postgres:17.6-alpine` 报
  #    "No such image"，而同一时刻 `docker images` 列得出来、`docker save` 也导得出来。
  #    inspect 挂了的话下面就会去 pull，而 Docker Hub 连不上 → 整轮打包在最后一步挂掉。
  # ⚠️ **必须用 compose 里那个名字**（`postgres:17.6-alpine`）保存：
  #    导出的 tar 里带的 tag 就是 `docker load` 之后的 tag。存成镜像源的全名的话，
  #    现场 `docker compose up` 找不到 `postgres:17.6-alpine`，起不来。
  PG_IMAGE="${PG_IMAGE:-postgres:17.6-alpine}"
  if [ -z "$(docker image ls -q "$PG_IMAGE")" ]; then
    echo "    本地没有，拉一次…"
    docker pull "$PG_IMAGE" >/dev/null
  fi
  docker save "$PG_IMAGE" -o "$OUT/shiliu-images-postgres.tar"
  echo "    → shiliu-images-postgres.tar  $(du -h "$OUT/shiliu-images-postgres.tar" | cut -f1)"
fi

# ── ④ 装配一个"拷走就能用"的目录 ──
STAGE="$OUT/shiliu-deploy"
rm -rf "$STAGE"
mkdir -p "$STAGE/infra/docker" "$STAGE/infra/initdb-deploy"

# ⚠️ **只放这一形态用得上的 compose**，不是三份都塞。
#    前端那台机器不需要"怎么起数据库"的说明 —— 多给一份只会让人拿错文件。
case "$WHICH" in
  backend) cp infra/compose.backend.yaml "$STAGE/infra/" ;;
  web)     cp infra/compose.web.yaml "$STAGE/infra/" ;;
  *)       cp infra/compose.backend.yaml infra/compose.web.yaml infra/compose.all.yaml "$STAGE/infra/" ;;
esac
# ⚠️ 密钥生成**必须一起打包**：它是启动的第一步，而且零依赖
#    （只用 Node 内置 WebCrypto），没装 node 的机器借后端镜像也能跑。
#    ⚠️ 逻辑在 `.mjs` 里、shell 只是入口 —— Windows 那份启动脚本要调同一个文件，
#       逻辑写两遍的话，一边忘了给 ALLOWED_ORIGINS 兜底就是"Linux 能起、Windows 拒启动"。
cp infra/gen-env.mjs infra/gen-secrets.sh "$STAGE/infra/"

# ⚠️ **知识库签名私钥要随包走**，否则解开的现场点"发布"会失败 ——
#    而工单上写的是"发布功能做好了"，现场看到的是"这台 worker 没配签名密钥"。
#    ⚠️ 这不是"部署时生成"的密钥：公钥**编译进了 App**（src/domain/kbKey.ts），
#       每台机器各生成一对的话端上一律拒收。所以只能把同一份搬过去。
#    ⚠️ 优先用环境变量给的（正式环境从密钥管理服务取），否则用仓库里的开发密钥。
KBKEY="${KB_SIGNING_KEY:-}"
if [ -z "$KBKEY" ] && [ -f "$ROOT/.scratch/kb-dev-key.b64" ]; then
  KBKEY=$(cat "$ROOT/.scratch/kb-dev-key.b64")
  echo "  ⚠️ 用的是仓库里的**开发签名密钥**（.scratch/kb-dev-key.b64）—— 演示可以，正式环境请换"
fi
if [ -n "$KBKEY" ]; then
  printf '%s\n' "$KBKEY" > "$STAGE/infra/kb-signing-key.txt"
  chmod 600 "$STAGE/infra/kb-signing-key.txt"
  echo "  ✓ 签名密钥已随包（infra/kb-signing-key.txt，权限 600）"
else
  echo "  ⚠️ 没有签名密钥可随包 —— 现场后台能录入/审定，但**点发布会失败**"
fi
cp infra/initdb-deploy/01-roles.sh "$STAGE/infra/initdb-deploy/"
cp infra/docker/*.sh "$STAGE/infra/docker/"

# ⚠️ compose 里的挂载路径是**相对 compose 文件**的（`./initdb-deploy`），
#    所以目录结构必须跟仓库里一致，不能把文件都平铺到一起。
# ⚠️ **两个平台的启动脚本都放进去**。现场是 x86 Windows，
#    只有 `.sh` 的话双击没法用（除非装了 Git Bash，而现场不一定有）。
cp infra/启动.bat "$STAGE/启动.bat"

# ⚠️ **部署指南随包走**：拿到包的人第一件事是照着做，不该再去仓库里翻文档。
#    它也是唯一写着"识别有两套引擎、怎么自检模型在不在"的地方 ——
#    缺了它，现场只会看到"识别没跑起来"而不知道去查 /vision/health。
cp docs/部署指南.md "$STAGE/部署指南.md"

cp infra/启动.sh "$STAGE/启动.sh"
# ⚠️ **755 不是 +x**。这两个坑实测各踩过一次：
#    ① `initdb-deploy/01-roles.sh` 是**挂载**进 postgres 容器的，
#       宿主机上没执行位的话 postgres 报 `bad interpreter: Permission denied`，
#       角色建不出来 —— 而后端只会说"密码不对"，很难指向这里。
#    ② Dockerfile 里 COPY 的脚本会**保留宿主机的权限位**，
#       600 的文件 `chmod +x` 之后是 711（group/others 没有读位），
#       容器以非 root 跑就读不了。
#    所以统一在这里按 755 发出去。
chmod 755 "$STAGE/启动.sh" "$STAGE"/infra/*.sh "$STAGE"/infra/docker/*.sh "$STAGE"/infra/initdb-deploy/*.sh 2>/dev/null || true
chmod 644 "$STAGE/启动.bat" 2>/dev/null || true

# 镜像 tar 也放进这个目录
mv "$OUT"/*.tar "$STAGE/" 2>/dev/null || true

cp infra/说明.md "$STAGE/说明.md"

# ── ⑤ 打成一个大包 ──
# ⚠️ **包名带上平台**。架上同时放 arm64 和 amd64 两份时，
#    名字一样的话现场拿错的那个**装上去才报 exec format error**，
#    而那是在另一台机器上、没法当场重打。
case "$PLATFORM" in
  *amd64*) ARCHTAG="x64" ;;
  *arm64*) ARCHTAG="arm64" ;;
  *)       ARCHTAG="$(echo "$PLATFORM" | tr '/' '-')" ;;
esac
case "$WHICH" in
  backend) NAME="shiliu-后端-$ARCHTAG-$STAMP" ;;
  web)     NAME="shiliu-前端-$ARCHTAG-$STAMP" ;;
  *)       NAME="shiliu-全套-$ARCHTAG-$STAMP" ;;
esac
TARBALL="$OUT/$NAME.tar.gz"
mv "$STAGE" "$OUT/$NAME"
tar -C "$OUT" -czf "$TARBALL" "$NAME"
echo
echo "══ 完成 ══"
echo "  目录：$OUT/$NAME"
echo "  打包：$TARBALL  $(du -h "$TARBALL" | cut -f1)"
echo
echo "  拷到现场那台机器上，解开："
echo "    tar -xzf $(basename "$TARBALL") && cd $NAME && sh 启动.sh all"
