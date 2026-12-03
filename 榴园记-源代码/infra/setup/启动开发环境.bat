@echo off
rem Liuyuanji / Shiliu - thin launcher. Keep this file tiny: every extra line of
rem cmd logic is another chance for the window to flash and die without telling
rem you why. All the real work lives in start-dev.ps1, which can be tested alone.
rem
rem arg: (none) = start    restart = clean then start    stop = stop everything
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-dev.ps1" %*
if errorlevel 1 pause
