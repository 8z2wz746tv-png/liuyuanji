#!/bin/sh
# 生成部署要用的 `infra/.env`。**Unix 版**（Windows 用 `启动.bat`）。
#
# ⚠️ 真正的逻辑在 `infra/gen-env.mjs` 里，这里只是个入口。
#    不把生成逻辑写在 shell 里，是因为 Windows 那份启动脚本也得干同一件事 ——
#    写两遍迟早会漂（比如一边记得给 ALLOWED_ORIGINS 兜底、另一边忘了，
#    表现就是"Linux 上能起、Windows 上拒绝启动"）。
#
# 用法：
#   sh infra/gen-secrets.sh              # 已存在会拒绝覆盖
#   sh infra/gen-secrets.sh --force      # 覆盖（⚠️ 旧数据会解不开，见下面提示）
set -e

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ENV_FILE="${1:-$DIR/.env}"
case "$1" in --force) ENV_FILE="$DIR/.env" ;; esac

# ⚠️ **没装 node 就借后端镜像里的 node 跑**。要部署到的那台机器上
#    通常只装了 Docker，不会为了生成两个密钥再装一个 Node。
#    后端镜像本身就是 node 镜像，借它最省事（镜像要么本地有、要么刚 load 过）。
#
# ⚠️ 挂载的是 `infra/` 整个目录：脚本在 /gen，输出也写 /gen，
#    这样容器里写出来的文件宿主机这边直接能读到。
run_gen() {
  if command -v node >/dev/null 2>&1; then
    node "$DIR/gen-env.mjs" "$@"
    return
  fi
  echo "  这台机器没装 node，借后端镜像里的 node 生成…" >&2
  docker run --rm -v "$DIR:/gen" --entrypoint node \
    "${BACKEND_IMAGE:-shiliu-backend:latest}" \
    /gen/gen-env.mjs "/gen/$(basename "$1")" "${@:2}"
  mv "$DIR/$(basename "$1")" "$1"
}

run_gen "$ENV_FILE" "$@" || {
  rc=$?
  # ⚠️ 退出码 2 = "已存在，拒绝覆盖"。这不是错误，是保护 —— 别报成失败。
  [ "$rc" = "2" ] && exit 1
  exit "$rc"
}
