#!/bin/sh
# 后端容器入口：**等数据库 → 跑迁移 → 起服务**。
#
# ⚠️ 顺序不能换。带着旧 schema 起服务比不起来更糟：
#    查询会以各种奇怪的方式失败，而看起来"服务是好的"。
#
# ⚠️ 迁移**只在 api 上跑，worker 上不跑** —— 两个容器同时跑迁移会互相撞
#    （`schema_migrations` 的主键冲突，或更糟：一个跑到一半被另一个打断）。
#    靠 `ROLE=api` 区分：compose 里 worker 传 `RUN_MIGRATIONS=0`。
set -e

ROLE="${1:-api}"

# ── ① 等数据库 ──
# ⚠️ **不能只等 TCP 通**。PostgreSQL 容器起来后要跑 initdb，
#    这期间端口可能还没监听，或者监听了但拒绝连接。
#    所以直接问它"能不能连上"。
if [ -n "$DATABASE_URL_MIGRATE" ] || [ -n "$DATABASE_URL" ]; then
  echo "[entrypoint] 等数据库…"
  i=0
  # ⚠️ **必须 cd 到 backend**：`pg` 装在 `/app/backend/node_modules`，
  #    在 `/app` 下 `require('pg')` 直接 MODULE_NOT_FOUND ——
  #    而它在 `2>/dev/null` 里被吞掉，表现成"一直连不上数据库"（实测卡在这）。
  until (cd /app/backend && node -e "
    const { Client } = require('pg')
    const url = process.env.DATABASE_URL_MIGRATE || process.env.DATABASE_URL
    const c = new Client({ connectionString: url })
    c.connect().then(() => c.end()).then(() => process.exit(0)).catch(() => process.exit(1))
  ") 2>/dev/null; do
    i=$((i + 1))
    if [ "$i" -ge 60 ]; then
      echo "[entrypoint] ❌ 等了 60 次还连不上数据库，退出。" >&2
      echo "[entrypoint]    检查 DATABASE_URL 和数据库容器是否起来了。" >&2
      exit 1
    fi
    sleep 2
  done
  echo "[entrypoint] 数据库通了"
fi

# ── ② 跑迁移 ──
if [ "$RUN_MIGRATIONS" = "1" ]; then
  echo "[entrypoint] 跑迁移…"
  cd /app/backend
  # ⚠️ 失败就退出（set -e 已经保证）—— **不许带着旧 schema 起服务**
  node scripts/migrate.ts
  echo "[entrypoint] 迁移完成"
fi

# ── ③ 灌演示数据（只在空库时）+ 首次把种子照片拷进媒体卷 ──
# ⚠️ **必须在「种内置建议」之前**：种子里的内容带审定状态和固定 kb_id，
#    先种内置建议的话会先插一批 kb_id 相同的行，种子那批被 `ON CONFLICT` 跳过，
#    结果库里是"内置建议 + 一个对不上的已发布包"，后台会一直显示"有改动未发布"。

# ⚠️ 只在 api 上跑（跟迁移一样）：worker 同时插会撞唯一键。
if [ "$RUN_MIGRATIONS" = "1" ]; then
  echo "[entrypoint] 演示数据（空库才灌）…"
  cd /app/backend
  # ⚠️ 失败不拦住启动：没有演示数据也能用，只是第一次要自己注册。
  node scripts/seed-demo.ts || echo "[entrypoint] ⚠️ 演示数据没灌成功，继续启动"

  # 照片文件在镜像里，媒体目录是卷。**卷是空的时候**才拷一次 ——
  # 否则每次重启都会把用户新传的照片挤掉（或者覆盖掉同名文件）。
  if [ -n "$MEDIA_LOCAL_ROOT" ] && [ -d /app/seed/media ]; then
    if [ -z "$(ls -A "$MEDIA_LOCAL_ROOT" 2>/dev/null)" ]; then
      echo "[entrypoint] 首次启动：把演示照片拷进媒体目录…"
      mkdir -p "$MEDIA_LOCAL_ROOT"
      # ⚠️ **不吞错误**：这里失败过一次（卷属主是 root，容器是 node），
      #    而 `2>/dev/null || true` 让日志看起来"跑过了"，照片却一张没有。
      if cp -R /app/seed/media/. "$MEDIA_LOCAL_ROOT"/; then
        echo "[entrypoint] 演示照片已就位：$(ls "$MEDIA_LOCAL_ROOT" | head -1)"
      else
        echo "[entrypoint] ⚠️ 演示照片拷贝失败（照片会显示不出来）" >&2
      fi
    fi
  fi
fi

# ── ④ 种内置建议 ──
# ⚠️ **必须在起服务之前**，而且只在 api 上跑（跟迁移一样，避免两个容器同时写）。
#    不跑这一步的话库是空的，而**发布是整包替换** ——
#    第一次发布就会发一个空包，把农户手机上那 17 条全清掉。
#    （脚本是幂等的：`ON CONFLICT (kb_id) DO NOTHING`，而且**不覆盖已经改过的行**。）
if [ "$RUN_MIGRATIONS" = "1" ]; then
  echo "[entrypoint] 种内置建议（幂等）…"
  cd /app/backend
  node scripts/kb-seed.ts
fi

# ── ⑤ 起服务 ──
cd /app/backend
case "$ROLE" in
  api)
    echo "[entrypoint] 起 API（端口 ${PORT:-18090}）"
    exec node src/main.ts
    ;;
  worker)
    echo "[entrypoint] 起 worker"
    exec node src/worker.ts
    ;;
  *)
    # ⚠️ 允许直接跑别的命令（排查用：`docker compose run api sh`），
    #    但不能是"悄悄什么都不做"—— 那样容器会立刻退出而看不出原因。
    echo "[entrypoint] 直接执行：$*"
    exec "$@"
    ;;
esac
