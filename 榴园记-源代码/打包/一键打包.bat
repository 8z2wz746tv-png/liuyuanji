@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem 双击入口：把参数原样交给同目录的 PowerShell 脚本。真正的逻辑全在 .ps1 里。
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0一键打包.ps1" %*
if errorlevel 1 (
  echo.
  echo 打包失败，看上面红字。
  pause
  exit /b 1
)
echo.
pause
exit /b 0
