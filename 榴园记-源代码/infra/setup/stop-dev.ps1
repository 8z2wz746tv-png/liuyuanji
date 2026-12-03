# 停掉本项目的四个开发进程：api / worker / H5 / admin。
#
# ⚠️ 为什么要单独一个 ps1：在 .bat 里写引号和进程过滤条件极难维护，
#    而且 bat 一行写错就整段静默失败（cmd 不报错，只是不干活）。
#
# 三条判据，按可靠性排序：
#   ① 窗口标题 shiliu-*      —— 启动 bat 用 start "shiliu-api" 开的，最准
#   ② 端口 18090/5173/4398   —— 兜底：手工起的、或标题被改过的
#   ③ 命令行特征 + 便携 node —— worker 没有端口，只能靠这个认
#
# 不碰 PostgreSQL：停进程不该动数据目录，而且 PG 一直跑着重启更快。
# 要连库一起停，加 -WithPg。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File stop-dev.ps1
#   powershell ... -File stop-dev.ps1 -WithPg      # 连便携 PG 一起停
#   powershell ... -File stop-dev.ps1 -Quiet       # 少输出（bat 里用）

param(
  [switch]$WithPg,
  [switch]$Quiet
)

$ErrorActionPreference = 'SilentlyContinue'
$repo  = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$ports = @(18090, 5173, 4398)
$script:killed = @{}

function Say($msg, $color) {
  if ($Quiet) { return }
  Write-Host $msg -ForegroundColor $color
}

# taskkill /T 连子进程一起杀：npm 会再 spawn 一层 node，只杀父会留下孤儿占着端口。
function Stop-Tree([int]$procId, [string]$why) {
  if ($procId -le 4) { return }
  if ($script:killed.ContainsKey($procId)) { return }
  $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if (-not $p) { return }
  $script:killed[$procId] = ("{0}  ({1})" -f $p.ProcessName, $why)
  & taskkill.exe /F /T /PID $procId 2>&1 | Out-Null
}

# ---- ① 窗口标题 ----
foreach ($w in (Get-Process | Where-Object { $_.MainWindowTitle -like 'shiliu-*' })) {
  Stop-Tree $w.Id ("window " + $w.MainWindowTitle)
}

# ---- ② 端口 ----
$listening = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
             Where-Object { $ports -contains $_.LocalPort }
foreach ($c in $listening) {
  Stop-Tree ([int]$c.OwningProcess) ("port " + $c.LocalPort)
}

# ---- ③ 命令行特征（worker 只能靠这条）----
# 只认「跑着 dev 类命令」且「用的是便携 node 或工作目录在本仓库」的进程，
# 避免误杀 WorkBuddy 自己的 node（它的命令行里也是 .workbuddy\...\node.exe）。
foreach ($n in (Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue)) {
  $cmd = $n.CommandLine
  if (-not $cmd) { continue }
  $isDevCmd   = $cmd -match 'src[\\/](main|worker)\.ts|npm-cli\.js\s+run\s+dev|vite\.js|uni\.js'
  $isPortable = $n.ExecutablePath -like '*\shiliu-env\node\*'
  $inRepo     = $cmd -like "*$repo*"
  if ($isDevCmd -and ($isPortable -or $inRepo)) {
    Stop-Tree ([int]$n.ProcessId) 'node dev process'
  }
}

if ($script:killed.Count -eq 0) {
  Say '  [stop] nothing was running' 'DarkGray'
} else {
  foreach ($k in $script:killed.GetEnumerator()) {
    Say ('  [stop] killed pid ' + $k.Key + '  ' + $k.Value) 'DarkGray'
  }
}

# 端口要真的空出来才继续，否则新进程起来还是 EADDRINUSE。
# Windows 释放监听端口通常 1 秒内完成，给 10 秒上限足够。
$deadline = (Get-Date).AddSeconds(10)
while ((Get-Date) -lt $deadline) {
  $still = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
           Where-Object { $ports -contains $_.LocalPort }
  if (-not $still) { break }
  Start-Sleep -Milliseconds 400
}
$still = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
         Where-Object { $ports -contains $_.LocalPort }
if ($still) {
  Say ('  [stop] WARNING: still listening on ' + (($still | ForEach-Object { $_.LocalPort }) -join ', ')) 'Yellow'
  Say '         close those windows by hand, then run this again' 'Yellow'
  if (-not $WithPg) { exit 1 }
} else {
  Say '  [stop] ports 18090 / 5173 / 4398 are free' 'DarkGray'
}

# ---- PostgreSQL（可选）----
if ($WithPg) {
  $envRoot = Join-Path $env:LOCALAPPDATA 'shiliu-env'
  $pgCtl   = Join-Path $envRoot 'pgsql\bin\pg_ctl.exe'
  $pgData  = Join-Path $envRoot 'pgdata'
  if ((Test-Path $pgCtl) -and (Test-Path $pgData)) {
    & $pgCtl -D $pgData status 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) {
      # -m fast：断开所有连接后关，不等到连接自己断（默认 -m smart 会挂住）
      & $pgCtl -D $pgData -m fast -w stop 2>&1 | Out-Null
      Say '  [stop] portable PostgreSQL stopped' 'DarkGray'
    } else {
      Say '  [stop] portable PostgreSQL was not running' 'DarkGray'
    }
  }
}
