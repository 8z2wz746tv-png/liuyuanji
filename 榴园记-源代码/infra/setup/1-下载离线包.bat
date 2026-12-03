@echo off
rem 榴园记 · 第一步：备离线包（在有网的机器上跑一次）
rem 把 Node 24 与 PostgreSQL 17 的官方包下到 offline\，之后装环境就不用联网了。
rem 文件内容保持纯 ASCII，避免 cmd 在 GBK 代码页下乱码。
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo.
echo   ============================================
echo     Step 1 - download offline packages
echo     (Node 24 + PostgreSQL 17, ~350 MB)
echo   ============================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-windows.ps1" -Prepare %*
set "RC=%ERRORLEVEL%"

echo.
if not "%RC%"=="0" (
  echo   [FAILED] exit code %RC%
) else (
  echo   [DONE] next: run 一键装环境.bat
)
echo.
pause
endlocal
