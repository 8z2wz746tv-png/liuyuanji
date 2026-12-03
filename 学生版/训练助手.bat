@echo off
rem Liuyuanji / Shiliu - training helper launcher (Windows)
rem This file is deliberately a ~20-line shell. All menu logic lives in
rem train_helper.py, because a .bat cannot be executed/verified on the dev
rem box: %errorlevel% inside an if-block reads a stale value, `choice`
rem mis-reads keys, and literal Chinese text in the body depends on the
rem console codepage. Python has none of those failure modes.
rem Keep this file ASCII-only (except this comment block's English text) and
rem pass every path through %~dp0 -- that is how the other .bat files here
rem keep Chinese folder names out of the body.
chcp 65001 >nul
setlocal enableextensions
title Liuyuanji training helper
cd /d "%~dp0"

rem Force UTF-8 for the Python side. chcp 65001 alone is not enough: if the
rem console codepage is anything else (GBK on most machines here) Python picks
rem that for stdout and the menu turns into mojibake. These two make the choice
rem explicit instead of leaving it to codepage detection.
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"

if not exist ".venv\Scripts\python.exe" (
  echo.
  echo   [FAILED] .venv not found under:
  echo            %CD%
  echo.
  echo   Run the setup .bat inside the "03-" folder first.
  echo.
  pause
  exit /b 1
)

rem A .venv copied from another machine keeps an absolute "home" path in
rem pyvenv.cfg. If that Python is gone the launcher dies with
rem "No Python at 'C:\...'" -- catch it here with a readable message.
".venv\Scripts\python.exe" -c "import sys" >nul 2>&1
if errorlevel 1 (
  echo.
  echo   [FAILED] .venv cannot start - it points at a Python that is not
  echo            installed here. Either fix "home =" in .venv\pyvenv.cfg,
  echo            or delete .venv and re-run the setup script.
  echo.
  pause
  exit /b 1
)

rem Capture the exit code into a variable first. `if errorlevel 1 exit /b %errorlevel%`
rem does NOT work here: %errorlevel% is expanded when the line is parsed, i.e.
rem before the python call, so it always returns the old value (bug seen in
rem another .bat in this repo). Plain %RC% on its own line is fine.
".venv\Scripts\python.exe" "train_helper.py" %*
set "RC=%ERRORLEVEL%"
if %RC% neq 0 (
  echo.
  echo   [FAILED] see the messages above.
  echo.
  pause
)
exit /b %RC%
