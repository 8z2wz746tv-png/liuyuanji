@echo off
rem 榴园记 · 一键装环境（Windows）
rem 双击即跑；参数透传给 setup-windows.ps1，例如：
rem   一键装环境.bat -DryRun            只体检，不装东西
rem   一键装环境.bat -PgMode portable   强制用便携版 PostgreSQL
rem 文件内容保持纯 ASCII，避免 cmd 在 GBK 代码页下把中文注释吃成乱码。
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo.
echo   ============================================
echo     Shiliu / Liuyuanji - environment setup
echo   ============================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-windows.ps1" %*
set "RC=%ERRORLEVEL%"

echo.
if not "%RC%"=="0" (
  echo   [FAILED] exit code %RC% - scroll up for the reason.
) else (
  echo   [DONE]
)
echo.
pause
endlocal
