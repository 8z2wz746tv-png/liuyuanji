@echo off
rem Shiliu (Liuyuanji) - one-click automated test
rem
rem This file is deliberately a thin shell: all assertions, parsing and the
rem report layout live in scripts/test-report.mjs. A .bat cannot be verified
rem reliably here (%errorlevel% inside an if-block reads a stale value, and
rem Chinese literals depend on the console codepage). Keep it ASCII-only.
rem
rem   test.bat         standard report: 9 gates + backend unit + shared logic
rem   test.bat full    also runs PostgreSQL integration and the admin E2E
rem   test.bat menu    the old interactive developer menu
chcp 65001 >nul
setlocal enableextensions
title Shiliu automated test
cd /d "%~dp0"

rem Node 24+ is mandatory: the backend runs TypeScript through native type
rem stripping. Prefer the project-managed runtime, accept PATH only if 24+.
set "NODE_EXE="
if exist "%LOCALAPPDATA%\shiliu-env\node\node.exe" (
  "%LOCALAPPDATA%\shiliu-env\node\node.exe" -e "process.exit(process.versions.node.split('.')[0]>=24?0:1)" >nul 2>&1
  if not errorlevel 1 set "NODE_EXE=%LOCALAPPDATA%\shiliu-env\node\node.exe"
)
if not defined NODE_EXE (
  node -e "process.exit(process.versions.node.split('.')[0]>=24?0:1)" >nul 2>&1
  if not errorlevel 1 set "NODE_EXE=node"
)
if not defined NODE_EXE (
  echo.
  echo   [FAILED] Node 24 or newer not found.
  echo            Looked at %LOCALAPPDATA%\shiliu-env\node\node.exe
  echo            and "node" on PATH.
  echo.
  echo   A newer Node is required: the backend runs TypeScript through the
  echo   built-in type stripping, which older versions do not support.
  echo.
  pause
  exit /b 1
)

rem Chinese output from the Node side must stay UTF-8 regardless of codepage.
set "PYTHONUTF8=1"

set "ARGS="
if /i "%~1"=="menu" set "ARGS=menu"
if /i "%~1"=="full" set "ARGS=--full"
if not "%~1"=="" if "%ARGS%"=="" (
  echo.
  echo   [NOTE] unknown option "%~1" - running the standard report instead.
  echo          usage: test.bat [full ^| menu]
)

rem The node call sits inside an if-block, so %ERRORLEVEL% must be captured on
rem its own line afterwards - reading it inside the block returns the old value.
if "%ARGS%"=="menu" (
  "%NODE_EXE%" "scripts\test-all.mjs"
) else (
  "%NODE_EXE%" "scripts\test-report.mjs" %ARGS%
)
set "RC=%ERRORLEVEL%"

if "%RC%" neq "0" (
  echo.
  echo   [NOTE] some checks did not pass - see the summary above.
  if "%~1"=="" (
    echo.
    pause
  )
  exit /b %RC%
)

rem Double-clicked with no arguments: keep the window open so the report stays
rem readable. Called from another script: return the exit code and get out.
if "%~1"=="" (
  echo.
  pause
)
exit /b 0
