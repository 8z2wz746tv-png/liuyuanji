@echo off
rem Liuyuanji / Shiliu - labelImg annotation tool installer (student edition)
rem Keep this file ASCII-only: the Chinese messages live in install.py,
rem which prints through chcp 65001. Mixing Chinese into a .bat here is
rem what makes batch files render as mojibake on some machines.
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo.
echo   labelImg annotation tool - installer
echo.

rem ---- locate a Python: student-edition venv first, then PATH, then py -3.10 ----
set "PY="
if exist "%~dp0..\.venv\Scripts\python.exe" set "PY=%~dp0..\.venv\Scripts\python.exe"

if not defined PY (
  for /f "delims=" %%I in ('where python 2^>nul') do (
    if not defined PY set "PY=%%I"
  )
)

if not defined PY (
  for /f "delims=" %%I in ('py -3.10 -c "import sys;print(sys.executable)" 2^>nul') do (
    if not defined PY set "PY=%%I"
  )
)

if not defined PY (
  echo   [ERROR] Python not found.
  echo.
  echo   Install Python 3.10 first, or run the training-environment
  echo   installer inside the 03 folder.
  echo.
  pause
  exit /b 1
)

echo   python: %PY%
echo.
"%PY%" "%~dp0install.py"
if errorlevel 1 (
  echo.
  echo   Installation did not finish - see the messages above.
  pause
  exit /b 1
)

echo.
pause
endlocal
