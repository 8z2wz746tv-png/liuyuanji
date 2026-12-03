@echo off
rem labelImg launcher. Uses %~dp0 so it works from any folder,
rem including paths with Chinese characters (the official labelImg.exe
rem cannot start from such a path).
"%~dp0..\.venv\Scripts\python.exe" "%~dp0..\.venv\Scripts\labelImg-script.py" %*
