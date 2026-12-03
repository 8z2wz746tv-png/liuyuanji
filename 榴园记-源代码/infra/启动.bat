@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

rem ⚠️ **Windows 用这个，不是 启动.sh**。现场是 Windows x86 时，
rem    .sh 根本没法双击运行（除非装了 Git Bash，而现场不一定有）。
rem
rem 这个文件**不能存成 UTF-8 with BOM**：cmd 会把 BOM 当成命令的一部分，
rem 报 "'п»ї@echo' 不是内部或外部命令"（很难看出是编码问题）。
rem
rem 用法：
rem   启动.bat all       一台机器全跑（载镜像 → 生密钥 → 起服务 → 等就绪 → 建管理员 → 自检）
rem   启动.bat backend   后端那台
rem   启动.bat web       前端那台（要先设 BACKEND_UPSTREAM）
rem   启动.bat stop      停掉（数据保留）
rem   启动.bat check     只跑自检（服务已经在跑时用）

set MODE=%~1
if "%MODE%"=="" set MODE=all

echo ══ 载入镜像（不需要联网）══
if not exist "*.tar" (
  echo   ❌ 这个目录里没有 .tar 镜像文件，包不完整。
  goto :fail
)
for %%f in (*.tar) do (
  echo   %%f
  docker load -i "%%f" >nul
  if errorlevel 1 (
    echo   ❌ 载入 %%f 失败。确认 Docker Desktop 已经启动。
    goto :fail
  )
)

if /i "%MODE%"=="check" goto :check
if /i "%MODE%"=="stop"  goto :stop

if not exist "infra\.env" (
  echo.
  echo ══ 第一次跑，先生成密钥 ══
  call :genenv
  if errorlevel 1 goto :fail
  echo.
  echo   ⚠️ infra\.env 里的密钥要保管好 —— 丢了已加密的手机号就解不开了。
  echo.
)

if /i "%MODE%"=="all"     goto :all
if /i "%MODE%"=="backend" goto :backend
if /i "%MODE%"=="web"     goto :web

echo 用法：启动.bat [all^|backend^|web^|stop^|check]
goto :fail

:all
echo ══ 起全套（一台机器）══
docker compose -f infra\compose.all.yaml --env-file infra\.env up -d
if errorlevel 1 goto :fail
call :waitready
call :ensureadmin
call :selfcheck
echo.
echo   起来了。
echo     农户端   http://localhost/
echo     后台管理 http://localhost/admin/
echo   这台机器的局域网地址（手机用这个）：
ipconfig | findstr /i "IPv4"
echo.
echo   演示管理员（若库里已有账号，登录用这个）：
echo     boss@xx.local / Str0ng-Passw0rd-2026
goto :done

:backend
echo ══ 起后端（这台机器）══
docker compose -f infra\compose.backend.yaml --env-file infra\.env up -d
if errorlevel 1 goto :fail
call :waitready
call :selfcheck
echo.
echo   后端在这台机器上跑着，端口 18090。
echo   这台机器的局域网地址：
ipconfig | findstr /i "IPv4"
echo.
echo   前端那台机器启动时把 BACKEND_UPSTREAM 指到上面那个地址：
echo     set BACKEND_UPSTREAM=http://^<上面那个IP^>:18090
echo     启动.bat web
goto :done

:web
if "%BACKEND_UPSTREAM%"=="" (
  echo   ❌ 要先指定后端地址，例如：
  echo        set BACKEND_UPSTREAM=http://192.168.1.5:18090
  echo        启动.bat web
  goto :fail
)
echo ══ 起前端（反代到 %BACKEND_UPSTREAM%）══
docker compose -f infra\compose.web.yaml up -d
if errorlevel 1 goto :fail
echo.
echo   起来了。
echo     农户端   http://localhost/
echo     后台管理 http://localhost/admin/
echo   这台机器的局域网地址（手机用这个）：
ipconfig | findstr /i "IPv4"
goto :done

:stop
docker compose -f infra\compose.all.yaml --env-file infra\.env down 2>nul
docker compose -f infra\compose.backend.yaml --env-file infra\.env down 2>nul
docker compose -f infra\compose.web.yaml down 2>nul
echo   都停了（数据卷还在；要连数据一起清就加 -v）
goto :done

rem ══════════ 自检 ══════════
:check
echo ══ 自检 ══
call :selfcheck
goto :done

rem 等后端就绪：最多 90 秒。**不靠 sleep 猜**，直接问 api 容器自己
:waitready
echo ══ 等后端就绪（最多 90 秒）══
set /a WAITED=0
:waitloop
docker compose -f infra\compose.all.yaml --env-file infra\.env exec -T api node -e "fetch('http://127.0.0.1:18090/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >nul 2>nul
if not errorlevel 1 (
  echo   后端就绪。
  exit /b 0
)
set /a WAITED+=2
if !WAITED! GEQ 90 (
  echo   ⚠️ 90 秒还没就绪，继续往下（自检会显示具体哪项没通）。
  exit /b 0
)
ping -n 3 127.0.0.1 >nul
goto :waitloop

rem 建演示管理员：**已经有了会报错，不算失败**（第一次跑才需要）
:ensureadmin
echo ══ 准备演示管理员 ══
docker compose -f infra\compose.all.yaml --env-file infra\.env exec -T api node backend/scripts/admin-add.ts boss@xx.local "Str0ng-Passw0rd-2026" "石榴园管理员" >nul 2>nul
if errorlevel 1 (
  echo   已有管理员账号，跳过创建。
) else (
  echo   已创建：boss@xx.local
)
exit /b 0

rem 自检：逐项打印，不通过也继续（现场要看到哪一项红）
:selfcheck
echo ══ 自检结果 ══
docker compose -f infra\compose.all.yaml --env-file infra\.env exec -T api node -e "const u='http://127.0.0.1:18090';const t=async(p)=>{try{const r=await fetch(u+p);const j=await r.json();return r.ok&&j.ok!==false}catch(e){return false}};(async()=>{const h=await t('/health/ready');const v=await t('/api/v1/vision/health');const k=await t('/api/v1/kb');console.log('  '+(h?'✅':'❌')+' 后端健康');console.log('  '+(v?'✅':'❌')+' 识别模型');console.log('  '+(k?'✅':'❌')+' 知识库');process.exit(h&&v&&k?0:1)})()" 2>nul
if errorlevel 1 (
  echo   ⚠️ 有项目没通过，看上面的 ❌ 和这条日志：
  echo      docker compose -f infra\compose.all.yaml --env-file infra\.env logs api --tail=50
)
exit /b 0

rem ⚠️ 生成 .env。**优先用本机 node，没有就借后端镜像里的 node** ——
rem    现场那台 Windows 上通常只装了 Docker Desktop，不会为这个再装 Node。
:genenv
where node >nul 2>nul
if not errorlevel 1 (
  node "infra\gen-env.mjs" "infra\.env"
  rem ⚠️ 不能写成 exit /b %errorlevel%：%VAR% 在**解析整个块**时就展开了，
  rem    拿到的是上面 where node 的 0，于是 node 失败也会返回成功，
  rem    后面 compose up 拿着半截 .env 起来，报错原因全被掩盖。
  rem    if errorlevel 是运行时判断，才拿得到真实退出码。
  if errorlevel 1 exit /b 1
  exit /b 0
)
echo   这台机器没装 node，借后端镜像里的 node 生成密钥…
docker run --rm -v "%CD%\infra:/gen" --entrypoint node shiliu-backend:latest /gen/gen-env.mjs /gen/.env
if errorlevel 1 (
  echo   ❌ 生成密钥失败。
  exit /b 1
)
exit /b 0

:fail
echo.
echo   出问题了，先看这几条：
echo     1. Docker Desktop 起来了吗（右下角鲸鱼图标是绿的）
echo     2. docker compose version 能输出吗
echo     3. docker compose -f infra\compose.all.yaml --env-file infra\.env logs api
echo     4. 之前用过旧版本？数据卷里密码对不上：加 -v 删卷重来
echo.
pause
exit /b 1

:done
echo.
pause
exit /b 0
