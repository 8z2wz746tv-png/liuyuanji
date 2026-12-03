@echo off
rem Liuyuanji / Shiliu - training environment (Windows, student edition)
rem Creates .venv, installs torch(CUDA) + ultralytics, then self-checks.
rem Keep the echo text ASCII except the one Chinese path users must copy
rem (01-分类模型\训练脚本). chcp 65001 below makes it render correctly; the
rem Chinese folder names themselves stay out of the file body via %~dp0.
rem
rem Why find-links instead of --index-url for torch:
rem   PyPI's Windows torch wheels are CPU-only; the CUDA builds live on
rem   download.pytorch.org, which is slow/blocked here. Chinese mirrors carry
rem   the same wheels under /pytorch-wheels/cu124/.
rem   Mirror choice is measured, not guessed: aliyun served ~0.1 MB/s for this
rem   file (8 min for 56 MB of 2.4 GB), SJTU served ~5.9 MB/s.
chcp 65001 >nul
setlocal enableextensions

rem Root = two levels up from this file (the student-edition root that holds .venv)
cd /d "%~dp0..\.."
echo.
echo   folder: %CD%
echo.

rem Corporate/lab proxies break pip against mirrors. Clear them for this run.
set "http_proxy="
set "https_proxy="
set "HTTP_PROXY="
set "HTTPS_PROXY="

rem ---- pick a Python: py -3.10 first, then 3.12 / 3.11, then plain python ----
set "PY="
for %%V in (3.10 3.12 3.11) do (
  if not defined PY (
    py -%%V -c "import sys" >nul 2>&1
    if not errorlevel 1 (
      set "PY=py -%%V"
      echo   [py] Python %%V
    )
  )
)
if not defined PY (
  python -c "import sys" >nul 2>&1
  if not errorlevel 1 (
    set "PY=python"
    echo   [py] python on PATH
  )
)
if not defined PY (
  echo   [FAILED] No Python found. Install Python 3.10-3.12, then run again.
  goto :fail
)

rem PyPI mirror: tencent. Measured on this network (2026-10-22):
rem   tuna refused connections (WinError 10061), aliyun hung on opencv,
rem   tencent finished the full -r requirements.txt set in ~79s.
rem torch wheels still come from SJTU: aliyun served that 2.4 GB file at
rem ~0.1 MB/s, SJTU at ~5.9 MB/s.
set "MIRROR=https://mirrors.cloud.tencent.com/pypi/simple/"
set "WHL=https://mirror.sjtu.edu.cn/pytorch-wheels/cu124/"

echo   [1/5] virtualenv .venv
if exist ".venv\Scripts\python.exe" (
  rem A .venv copied from another machine keeps an absolute "home" path in
  rem pyvenv.cfg. If that Python does not exist here the venv is dead: the
  rem launcher says "No Python at 'C:\...'". Catch it now, not 4 steps later.
  ".venv\Scripts\python.exe" -c "import sys" >nul 2>&1
  if errorlevel 1 (
    echo   [FAILED] .venv exists but cannot start - it was built against a
    echo            Python that is not installed on this machine.
    echo            Fix    : open .venv\pyvenv.cfg, point "home =" at a real
    echo                     Python 3.10 and run this again.
    echo            Or wipe : delete .venv and re-run - reinstalls about 5 GB.
    goto :fail
  )
  echo         already there, reuse
) else (
  %PY% -m venv .venv
  if errorlevel 1 goto :fail
)
set "VPY=.venv\Scripts\python.exe"
"%VPY%" -c "import sys;print('        python',sys.version.split()[0])"

echo   [2/5] upgrade pip
"%VPY%" -m pip install -U pip -i %MIRROR% >nul
if errorlevel 1 goto :fail

echo   [3/5] torch + torchvision (cu124, about 2.4 GB)
echo         needs an NVIDIA driver new enough for CUDA 12.4; the wheel
echo         carries its own CUDA runtime, no local CUDA Toolkit required
rem ⚠️ Do NOT go back to `--find-links %WHL%` + "torch==2.6.0+cu124".
rem    The mirror lists the file as torch-2.6.0%2Bcu124-cp310-...whl and pip
rem    cannot map that back to version 2.6.0+cu124 -- it fails with
rem    "No matching distribution found" (verified 2026-10-22). Handing pip
rem    the exact wheel URL works.
rem Detect the wheel tag (cp310 / cp311 / cp312) via a temp file instead of
rem for /f: when the command being run starts with a quoted path, cmd strips
rem quotes inside for /f and the line silently becomes garbage. set /p on a
rem file has no quoting rules at all, and this script cannot be tested here.
"%VPY%" -c "import sys;print('cp%d%d' %% sys.version_info[:2])" > "%TEMP%\shiliu-pytag.txt" 2>nul
set "PYTAG="
set /p PYTAG=<"%TEMP%\shiliu-pytag.txt"
del "%TEMP%\shiliu-pytag.txt" >nul 2>nul
if not defined PYTAG (
  echo   [FAILED] cannot detect the Python version tag: cp310 / cp311 / cp312
  goto :fail
)
echo         wheel tag: %PYTAG%
set "TORCH_URL=%WHL%torch-2.6.0+cu124-%PYTAG%-%PYTAG%-win_amd64.whl"
set "TV_URL=%WHL%torchvision-0.21.0+cu124-%PYTAG%-%PYTAG%-win_amd64.whl"
"%VPY%" -m pip install "%TORCH_URL%" "%TV_URL%" -i %MIRROR%
if errorlevel 1 goto :fail

echo   [4/5] ultralytics + onnx + opencv
rem %~dp0 expands to this folder, so the Chinese folder names stay out of the
rem file body -- cmd decodes literal bytes with the active codepage.
"%VPY%" -m pip install -r "%~dp0requirements.txt" -i %MIRROR%
if errorlevel 1 goto :fail

rem ---- onnxruntime must match whether a GPU exists ----
rem The CPU and GPU builds are different package NAMES. ultralytics reads
rem torch.cuda.is_available() and demands that exact name when exporting ONNX
rem (exporter.py:670); the wrong one makes it run pip install mid-export,
rem which looks like "export hangs for minutes" on a slow network (measured).
rem requirements.txt ships the GPU build (this project trains on a GPU), so a
rem CPU-only box swaps it here. Note the version numbers differ between the
rem two packages: 1.20.1 exists for CPU only, GPU has 1.20.0 / 1.20.2.
"%VPY%" -c "import torch,sys;sys.exit(0 if torch.cuda.is_available() else 1)" >nul 2>&1
if errorlevel 1 (
  echo         no CUDA - switching to the CPU onnxruntime
  "%VPY%" -m pip uninstall -y onnxruntime-gpu >nul 2>&1
  "%VPY%" -m pip install "onnxruntime==1.20.1" -i %MIRROR%
  if errorlevel 1 goto :fail
) else (
  echo         CUDA found - onnxruntime-gpu is already installed
)

rem ---- offline prep ----
rem On the first train, ultralytics checks AMP by loading yolo11n.pt and
rem downloads it from GitHub when missing. Blocked here, that shows up as a
rem multi-minute "hang" before it gives up. Seed the file locally and point
rem weights_dir at it once (persisted in %APPDATA%\Ultralytics\settings.json).
echo   [5/5] offline weights (removes a multi-minute stall before the 1st epoch)
"%VPY%" -c "import pathlib,shutil;root=pathlib.Path('%~dp0../..').resolve();w=root/'weights';w.mkdir(exist_ok=True);dst=w/'yolo11n.pt';src=next((p for p in root.rglob('yolo11n.pt') if p!=dst),None);(src is not None and not dst.exists()) and shutil.copy2(src,dst);from ultralytics import settings;settings.update({'weights_dir':str(w)});print('        weights_dir =',settings['weights_dir'],'| yolo11n.pt:',dst.exists())"
if errorlevel 1 goto :fail

echo.
echo   ---- self check ----
"%VPY%" -c "import torch,torchvision,ultralytics;print('  torch',torch.__version__,'| cuda',torch.cuda.is_available(),'|',torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'no GPU','| ultralytics',ultralytics.__version__)"
if errorlevel 1 goto :fail

echo.
echo   Done. Train like this (run from the model folder):
echo     cd 01-分类模型\训练脚本
echo     ..\..\.venv\Scripts\python.exe train.py --epochs 3 --fraction 0.1     ^(smoke test^)
echo     ..\..\.venv\Scripts\python.exe train.py                              ^(full run^)
echo.
echo   No GPU? add --device cpu (slow: hours instead of minutes).
echo.
pause
exit /b 0

:fail
echo.
echo   [FAILED] see the messages above.
echo.
pause
exit /b 1
