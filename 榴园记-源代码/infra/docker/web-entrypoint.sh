#!/bin/sh
# 启动前自检：**先把配置里的坑说清楚，而不是等页面白屏**。
#
# ⚠️ 这个脚本放在 `/docker-entrypoint.d/` 里，nginx 官方镜像会按文件名顺序执行。
#    它**不阻塞启动** —— 配错了照样起，只是把问题说出来。
#    理由：起不来更难查（要 docker logs 才知道为什么，而且看不到后面的报错）。
set -e

echo "──────────────────────────────────────────"
echo "  前端容器启动"
echo "  后端地址  BACKEND_UPSTREAM = ${BACKEND_UPSTREAM}"
echo "  主应用    http://<这台机器>/"
echo "  后台管理  http://<这台机器>/admin/"
echo "            ⚠️ 管理员没有注册入口，要在**后端容器**里用命令行建："
echo "               docker compose exec api node backend/scripts/admin-add.ts <邮箱> <密码> [名字]"
echo "──────────────────────────────────────────"

case "$BACKEND_UPSTREAM" in
  http://*|https://*) ;;
  *)
    echo "  ⚠️ BACKEND_UPSTREAM 看起来不像地址（要形如 http://192.168.1.5:18090）"
    echo "     现在配的是：'${BACKEND_UPSTREAM}' —— 反代会失败。"
    ;;
esac

# ⚠️ 探一次后端。**探不通不阻止启动**：后端可能比前端晚起来几秒，
#    而且前端静态资源本来就该能打开（打开后由页面自己提示"连不上"）。
if command -v wget >/dev/null 2>&1; then
  if wget -q -T 3 -O /dev/null "${BACKEND_UPSTREAM}/health/live" 2>/dev/null; then
    echo "  ✓ 后端 /health/live 通了"
  else
    echo "  ⚠️ 现在连不上后端（${BACKEND_UPSTREAM}）"
    echo "     页面照样能打开，登录时会提示「连不上服务器」。"
    echo "     两台机器部署时检查：后端机器防火墙放行 18090、BACKEND_UPSTREAM 填后端机器的 IP。"
  fi
fi
