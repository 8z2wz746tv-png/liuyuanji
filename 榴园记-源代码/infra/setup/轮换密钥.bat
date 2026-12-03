@echo off
rem 榴园记 · 轮换知识库签名密钥（Windows）
rem 一键完成：生成新密钥对 -> 写 contracts 公钥 -> 重建 dist -> 清 vite 依赖缓存。
rem 文件内容保持纯 ASCII，避免 cmd 在 GBK 代码页下乱码。
chcp 65001 >nul
setlocal

set "ENVROOT=%LOCALAPPDATA%\shiliu-env"
set "REPO=%~dp0..\.."

rem 便携版 Node 只在本次会话里生效
if exist "%ENVROOT%\node\node.exe" set "PATH=%ENVROOT%\node;%PATH%"

if not exist "%REPO%\packages\contracts\package.json" (
  echo   [FAILED] cannot find the repo at %REPO%
  pause
  exit /b 1
)

echo.
echo   This will REPLACE the knowledge-base signing key pair.
echo   Every already-shipped APK stops accepting new packages,
echo   because the public key is compiled into the app.
echo.
rem set /p instead of choice: choice is an extra .exe whose exit code falls back
rem to "continue" on any hiccup, and rotation replaces the key pair - too costly
rem to start by accident.
set "ANS="
set /p "ANS=  Continue? [y/N] "
if /i not "%ANS%"=="y" (
  echo.
  echo   Cancelled. Nothing was changed.
  echo.
  pause
  exit /b 0
)

node "%REPO%\infra\setup\kb-key.mjs" rotate
if errorlevel 1 (
  echo.
  echo   [FAILED] rotation did not finish - see the messages above.
  pause
  exit /b 1
)

echo.
echo   Done. Next:
echo     1. close the shiliu-api / shiliu-worker / shiliu-h5 windows
echo     2. run 启动开发环境.bat   (it injects the new key into the worker)
echo     3. open the admin UI and publish - the version must go up by one
echo.
echo   Back up .scratch\kb-dev-key.b64. If it is lost you must rotate again.
echo.
pause
endlocal
