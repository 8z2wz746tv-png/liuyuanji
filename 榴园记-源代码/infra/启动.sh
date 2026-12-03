#!/bin/sh
# 现场启动。**不需要联网**：镜像都在 tar 里。
set -e
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$DIR"

MODE="${1:-all}"

# ⚠️ 取局域网 IP。**`hostname -I` 只有 Linux 有**，macOS 上它不存在 ——
#    只写那一句的话，打印出来的是 `localhost`，而现场要的正是"手机该访问哪个地址"。
lan_ip() {
  if command -v ipconfig >/dev/null 2>&1; then
    ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null
  fi
  if command -v hostname >/dev/null 2>&1; then
    hostname -I 2>/dev/null | awk '{print $1}'
  fi
}


# 等后端就绪：**不靠 sleep 猜**，直接问 api 容器自己（最多 90 秒）
wait_ready() {
  echo "══ 等后端就绪（最多 90 秒）══"
  WAITED=0
  while [ "$WAITED" -lt 90 ]; do
    if docker compose -f infra/compose.all.yaml --env-file infra/.env exec -T api \
        node -e "fetch('http://127.0.0.1:18090/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
      echo "  后端就绪。"; return 0
    fi
    WAITED=$((WAITED + 2)); sleep 2
  done
  echo "  ⚠️ 90 秒还没就绪，继续往下（自检会显示具体哪项没通）。"
  return 0
}

# 建演示管理员：**已经有了会报错，不算失败**（第一次跑才需要）
ensure_admin() {
  echo "══ 准备演示管理员 ══"
  if docker compose -f infra/compose.all.yaml --env-file infra/.env exec -T api \
      node backend/scripts/admin-add.ts boss@xx.local "Str0ng-Passw0rd-2026" "石榴园管理员" >/dev/null 2>&1; then
    echo "  已创建：boss@xx.local"
  else
    echo "  已有管理员账号，跳过创建。"
  fi
  return 0
}

# 自检：逐项打印，不通过也继续（现场要看到哪一项红）
self_check() {
  echo "══ 自检结果 ══"
  docker compose -f infra/compose.all.yaml --env-file infra/.env exec -T api node -e "
    const u='http://127.0.0.1:18090';
    const t=async p=>{try{const r=await fetch(u+p);const j=await r.json();return r.ok&&j.ok!==false}catch(e){return false}};
    (async()=>{const h=await t('/health/ready');const v=await t('/api/v1/vision/health');const k=await t('/api/v1/kb');
    console.log('  '+(h?'✅':'❌')+' 后端健康');console.log('  '+(v?'✅':'❌')+' 识别模型');console.log('  '+(k?'✅':'❌')+' 知识库');
    process.exit(h&&v&&k?0:1)})()" 2>/dev/null || echo "  ⚠️ 有项目没通过，看：docker compose -f infra/compose.all.yaml --env-file infra/.env logs api --tail=50"
  return 0
}

echo "══ 载入镜像（不需要联网）══"
for f in *.tar; do
  [ -f "$f" ] && echo "  $f" && docker load -i "$f" >/dev/null
done

if [ ! -f infra/.env ]; then
  echo
  echo "══ 第一次跑，先生成密钥 ══"
  sh infra/gen-secrets.sh
  echo
  echo "  ⚠️ infra/.env 里的密钥要保管好 —— 丢了已加密的手机号就解不开了。"
  echo
fi

case "$MODE" in
  all)
    echo "══ 起全套（一台机器）══"
    docker compose -f infra/compose.all.yaml --env-file infra/.env up -d
    wait_ready
    ensure_admin
    self_check
    IP=$(lan_ip)
    echo
    echo "  起来了。"
    echo "    农户端   http://${IP:-localhost}/"
    echo "    后台管理 http://${IP:-localhost}/admin/"
    echo "  手机连着同一个 WiFi 的话，也用这个地址。"
    echo
    echo "  演示管理员（若库里已有账号，登录用这个）："
    echo "     boss@xx.local / Str0ng-Passw0rd-2026"
    ;;
  backend)
    echo "══ 起后端（这台机器）══"
    docker compose -f infra/compose.backend.yaml --env-file infra/.env up -d
    wait_ready
    self_check
    echo
    echo "  后端在这台机器上跑着，端口 18090。"
    echo "  前端那台机器启动时把 BACKEND_UPSTREAM 指到这台机器的 IP："
    echo "    BACKEND_UPSTREAM=http://<这台机器的IP>:18090 sh 启动.sh web"
    ;;
  web)
    : "${BACKEND_UPSTREAM:?要指定后端地址：BACKEND_UPSTREAM=http://<后端IP>:18090 sh 启动.sh web}"
    echo "══ 起前端（反代到 $BACKEND_UPSTREAM）══"
    BACKEND_UPSTREAM="$BACKEND_UPSTREAM" \
      docker compose -f infra/compose.web.yaml up -d
    IP=$(lan_ip)
    echo
    echo "  起来了。"
    echo "    农户端   http://${IP:-localhost}/"
    echo "    后台管理 http://${IP:-localhost}/admin/"
    ;;
  stop)
    docker compose -f infra/compose.all.yaml --env-file infra/.env down
    docker compose -f infra/compose.backend.yaml --env-file infra/.env down
    docker compose -f infra/compose.web.yaml down
    echo "  都停了（数据卷还在）"
    ;;
  *)
    echo "用法：sh 启动.sh [all|backend|web|stop]"
    exit 1
    ;;
esac
