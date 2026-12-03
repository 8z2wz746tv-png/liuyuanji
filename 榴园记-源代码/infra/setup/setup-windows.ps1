<#
.SYNOPSIS
  榴园记 · 一键装好「直接部署」所需环境（Windows）。

.DESCRIPTION
  两种用法：

  A. 联网机器先备货（一次）
       .\setup-windows.ps1 -Prepare
     把 Node 24 与 PostgreSQL 17 的官方包下到 infra\setup\offline\。
     之后整台机器可以断网，也可以把整个项目拷到别的机器上用。

  B. 装环境（每台机器一次）
       .\setup-windows.ps1 [-Offline]
     1. 配 npm 国内源（registry.npmmirror.com）
     2. Node 24（优先用 offline\ 里的包，没有才联网下）
     3. PostgreSQL 17（同上；便携版，免安装、免管理员、不写系统服务）
     4. 建库 + 两个角色（shiliu_app / shiliu_migrate）
     5. 生成 backend\.env（密钥调 infra\gen-jwt-keys.mjs，不重写一份）
     6. 装依赖（contracts → backend → 前端 → admin；已有 node_modules 就跳过）
     7. 跑迁移 + 校验配置

  ⚠️ 为什么 Node 必须 24：后端不编译 TS，直接 `node src/main.ts`，
     靠 Node 24 自带的类型剥离。22 或 26 都会在启动时炸。

  ⚠️ 为什么 PG 用便携版：国内镜像站（阿里云/清华/华为）只镜像 PostgreSQL 源码，
     没有 Windows 二进制。便携 zip 解压即用，不碰系统、不写服务，
     也不用管理员权限 —— 学生机上这个差别很大。

.PARAMETER Prepare
  只下载离线包到 infra\setup\offline\，不装任何东西。

.PARAMETER Offline
  只用本地 offline\ 里的包。任何需要联网的步骤直接失败并说清缺哪个文件。

.PARAMETER DryRun
  只体检、不下载不安装。用来确认"到底缺什么"。

.PARAMETER PgMode
  auto（默认）= 有本机 psql 15+ 就用，没有就装便携版
  existing     = 只用本机已装的 PostgreSQL（必须 15+）
  portable     = 强制用便携版

.PARAMETER PgPort
  数据库端口，默认 5432。被占用时脚本会自己往后找。

.PARAMETER SkipNpm
  跳过 npm install 与构建（只装环境、建库、生成 .env）。

.PARAMETER WithDemoData
  装完再灌一份演示数据：demo.sql（农户/片区/观测/行情）、演示农户的已知密码、
  一个后台管理员、以及把照片从 `infra\seed\media` 拷进 `backend\.media`。
  ⚠️ `infra\seed` 是 gitignore 的（含真实手机号与照片），git clone 来的树里没有，
     这种情况会明确告警并跳过，不会当成失败。

.PARAMETER Reinstall
  node_modules 已存在也重装（默认跳过，为了离线可用）。

.PARAMETER Force
  backend\.env 已存在也重新生成。**会换掉全部密钥**：已加密的手机号解不开、
  已签发的 token 全部失效。除非确认过后果，不要用。

.EXAMPLE
  .\setup-windows.ps1 -Prepare

.EXAMPLE
  .\setup-windows.ps1 -DryRun

.EXAMPLE
  .\setup-windows.ps1 -Offline -PgMode portable
#>
[CmdletBinding()]
param(
  [switch]$Prepare,
  [switch]$Offline,
  [switch]$DryRun,
  [ValidateSet('auto', 'existing', 'portable')]
  [string]$PgMode = 'auto',
  [int]$PgPort = 5432,
  [switch]$SkipNpm,
  [switch]$WithDemoData,
  [switch]$Reinstall,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
# ⚠️ IE 的下载进度条会让 Invoke-WebRequest 慢十倍，关掉
$ProgressPreference = 'SilentlyContinue'
# ⚠️ 这里**不**强制 [Console]::OutputEncoding=UTF8：脚本存的是 UTF-8 BOM，
#    PS 5.1 会按当前控制台代码页输出，cp936 的窗口反而显示正常；强行设 UTF-8
#    会让 cp936 窗口花屏。入口 .bat 里已 chcp 65001，两边一致。

# ── 常量：能走镜像的都走镜像 ──
$NpmRegistry = 'https://registry.npmmirror.com'
$NodeMirror = 'https://registry.npmmirror.com/-/binary/node'
# ⚠️ 国内没有任何镜像站提供 Windows 版 PostgreSQL 二进制，这条只能走 EDB 官方。
#    所以 -Prepare 时务必先把它备下来，否则断网机器装不了库。
$PgZipUrl = 'https://get.enterprisedb.com/postgresql/postgresql-17.6-1-windows-x64-binaries.zip'
$PgZipName = 'postgresql-17.6-1-windows-x64-binaries.zip'
# 取版本列表失败时的兜底（实测镜像上有这个版本）
$NodeFallbackVersion = 'v24.22.1'

# 离线包目录：跟脚本放在一起，随项目一起拷
$OfflineDir = Join-Path $PSScriptRoot 'offline'

# ⚠️ 工具全装在 %LOCALAPPDATA%\shiliu-env，不放项目里：
#    项目路径带中文（D:\榴园记\...），PostgreSQL 的 initdb/pg_ctl 在中文路径下
#    容易出编码问题。工具目录用纯 ASCII，绕开这一类坑。
$EnvRoot = Join-Path $env:LOCALAPPDATA 'shiliu-env'
$NodeDir = Join-Path $EnvRoot 'node'
$PgRoot = Join-Path $EnvRoot 'pgsql'
$PgData = Join-Path $EnvRoot 'pgdata'

# 仓库根：本脚本在 infra\setup\，往上两级
$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$BackendDir = Join-Path $RepoRoot 'backend'
$ContractsDir = Join-Path $RepoRoot 'packages\contracts'
$AdminDir = Join-Path $RepoRoot 'admin'
$BackendEnv = Join-Path $BackendDir '.env'

$script:stepNo = 0
# 演示数据是可选的第 8 步，进度条分母跟着变，不然会显示成 7/7 之后又冒出一步
$script:stepTotal = if ($WithDemoData) { 8 } else { 7 }
$script:Warnings = New-Object System.Collections.ArrayList

function Step($text) {
  $script:stepNo++
  Write-Host ''
  Write-Host ("[{0}/{1}] {2}" -f $script:stepNo, $script:stepTotal, $text) -ForegroundColor Cyan
}
function Ok($text) { Write-Host "      OK   $text" -ForegroundColor Green }
function Info($text) { Write-Host "      ·    $text" -ForegroundColor Gray }
function Warn($text) {
  Write-Host "      注意 $text" -ForegroundColor Yellow
  [void]$script:Warnings.Add($text)
}
function Fail($text) {
  Write-Host ''
  Write-Host "      失败 $text" -ForegroundColor Red
  Write-Host ''
  exit 1
}

function Test-Port($port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $task = $client.ConnectAsync('127.0.0.1', $port)
    return $task.Wait(600) -and $client.Connected
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-RandomSecret {
  # 32 字节的 base64url：只含 [A-Za-z0-9_-]，塞进连接串和 SQL 都不用转义
  $bytes = New-Object 'byte[]' 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $rng.Dispose()
  return [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=')
}

function Get-EnvValue($file, $key) {
  if (-not (Test-Path $file)) { return '' }
  $m = Select-String -Path $file -Pattern ("^" + $key + "=") | Select-Object -First 1
  if ($null -eq $m) { return '' }
  return ($m.Line -replace ("^" + $key + "="), '').Trim().Trim('"')
}

<#
  取一个大文件：**先看本地离线包，再联网**。

  ⚠️ 顺序不能反。学生机上没网是常态，先联网会先卡 60 秒超时才回落到本地。
  ⚠️ -Offline 下联网直接判失败 —— 静默降级成"我去下一份"会让断网机器
     跑到一半才炸，前面已经干完的活白费。
#>
function Get-Package($url, $fileName) {
  $local = Join-Path $OfflineDir $fileName
  if ((Test-Path $local) -and ((Get-Item $local).Length -gt 0)) {
    Ok ("用本地离线包：" + $fileName + "（" + [math]::Round((Get-Item $local).Length / 1MB, 1) + " MB）")
    return $local
  }
  if ($Offline) {
    Fail ("离线模式，但本地没有 " + $local + "`n      在有网的机器上跑一次：一键装环境.bat -Prepare`n      然后把整个 infra\setup\offline 目录拷过来")
  }
  if ($DryRun) {
    Info ("[DryRun] 本地没有，将联网下载：" + $url)
    return $null
  }
  New-Item -ItemType Directory -Path $OfflineDir -Force | Out-Null
  Info "本地没有，联网下载（下完会留在 offline\ 里，下次不用再下）："
  Info $url
  try {
    Invoke-WebRequest -Uri $url -OutFile $local -UseBasicParsing
  } catch {
    Remove-Item $local -Force -ErrorAction SilentlyContinue
    Fail ("下载失败：" + $url + "`n      可手动下载后放到 " + $local + "`n      原因：" + $_.Exception.Message)
  }
  Ok ("下载完成：" + [math]::Round((Get-Item $local).Length / 1MB, 1) + " MB → offline\" + $fileName)
  return $local
}

function Test-DepsReady($dir, $probe) {
  # ⚠️ 只看目录非空**不够**：从 macOS/Linux 拷过来的 node_modules 目录也在，
  #    但缺 Windows 的 .bin 垫片和原生二进制。症状分别是
  #    `'uni' 不是内部或外部命令` 和 sharp/onnxruntime 加载失败。
  #    所以用各目录的平台特征文件判定（实测踩过：整棵树是 Mac 上装的）。
  $nm = Join-Path $dir 'node_modules'
  if (-not (Test-Path $nm)) { return $false }
  if ($probe) { return (Test-Path (Join-Path $dir $probe)) }
  return ((Get-ChildItem $nm -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0)
}

Write-Host ''
Write-Host '  榴园记 · 直接部署环境' -ForegroundColor White
Write-Host ("  仓库：    " + $RepoRoot)
Write-Host ("  工具目录：" + $EnvRoot)
Write-Host ("  离线包：  " + $OfflineDir)
if ($Prepare) { Write-Host '  模式：只备离线包（不安装）' -ForegroundColor Yellow }
if ($Offline) { Write-Host '  模式：离线（不联网）' -ForegroundColor Yellow }
if ($DryRun) { Write-Host '  模式：DryRun（只体检，不改任何东西）' -ForegroundColor Yellow }

# ══════════════════════════════════════════════════════
if ($Prepare) {
  # ══════════════════════════════════════════════════════
  Write-Host ''
  Write-Host '  备离线包：两个官方包，加起来约 350 MB' -ForegroundColor Cyan
  New-Item -ItemType Directory -Path $OfflineDir -Force | Out-Null

  # Node 24：取镜像上最新的 v24，不硬编码版本号（24 会一直打补丁）
  $ver = $NodeFallbackVersion
  try {
    $idx = Invoke-RestMethod -Uri ($NodeMirror + '/index.json') -UseBasicParsing -TimeoutSec 30
    $cand = $idx | Where-Object { $_.version -like 'v24.*' } |
      Sort-Object { [version]($_.version.TrimStart('v')) } | Select-Object -Last 1
    if ($null -ne $cand) { $ver = $cand.version }
  } catch {
    Warn ("取 Node 版本列表失败，用固定版本 " + $ver)
  }
  Write-Host ''
  Write-Host ("  Node " + $ver) -ForegroundColor White
  [void](Get-Package ($NodeMirror + '/' + $ver + '/node-' + $ver + '-win-x64.zip') ('node-' + $ver + '-win-x64.zip'))

  Write-Host ''
  Write-Host '  PostgreSQL 17.6（EDB 官方便携包，国内无镜像可用）' -ForegroundColor White
  [void](Get-Package $PgZipUrl $PgZipName)

  Write-Host ''
  Write-Host '  ── 离线包备好了 ──' -ForegroundColor White
  $files = Get-ChildItem $OfflineDir -Filter *.zip
  $total = ($files | Measure-Object -Property Length -Sum).Sum
  Write-Host ("  目录：" + $OfflineDir)
  foreach ($f in $files) {
    Write-Host ("    " + $f.Name + "  " + [math]::Round($f.Length / 1MB, 1) + " MB")
  }
  Write-Host ("  合计：" + [math]::Round($total / 1MB, 1) + " MB")
  Write-Host ''
  Write-Host '  下一步（要在断网机器上装，npm 依赖也得先备好）：' -ForegroundColor Yellow
  Write-Host '    1) 在**有网**的机器上把依赖装一遍：'
  Write-Host '         cd packages\contracts && npm install && npm run build'
  Write-Host '         cd ..\..\backend && npm install'
  Write-Host '         cd .. && npm install'
  Write-Host '         cd admin && npm install'
  Write-Host '    2) 把整个项目目录（含三处 node_modules，约 1 GB）拷到目标机器'
  Write-Host '    3) 目标机器上双击：一键装环境.bat -Offline'
  Write-Host ''
  exit 0
}

# ══════════════════════════════════════════════════════
Step '配置 npm 国内源'
# ══════════════════════════════════════════════════════
# ⚠️ 写进项目根的 .npmrc 而不是只设环境变量：环境变量只对本次脚本有效，
#    用户以后自己敲 npm install 又走回官方源（国内基本拉不动）。
#    要还原：删掉 .npmrc 里带 npmmirror 的那两行。
$npmrcPath = Join-Path $RepoRoot '.npmrc'
$npmrcLine = "registry=$NpmRegistry"
if ($DryRun) {
  # ⚠️ 必须整体加括号：PowerShell 里 `Info "x" + $y` 会把 "+" 和 $y 当成另外两个参数，
  #    第一个参数照常打印，后面两个被函数忽略 —— 现象是"那段文字凭空消失"，不报错。
  Info ("[DryRun] 会在 " + $npmrcPath + " 追加：" + $npmrcLine)
} else {
  $existing = ''
  if (Test-Path $npmrcPath) { $existing = Get-Content $npmrcPath -Raw -Encoding UTF8 }
  if ($existing -match [regex]::Escape($NpmRegistry)) {
    Ok 'npm 已经是国内源'
  } else {
    $append = "`r`n; 国内镜像（由 infra/setup/setup-windows.ps1 写入，换回官方源时删掉本行与下一行）`r`n" + $npmrcLine + "`r`n"
    Add-Content -Path $npmrcPath -Value $append -Encoding UTF8
    Ok '已写入 npm 国内源'
  }
}
# 本次会话内也钉住，避免用户级 .npmrc 把它盖回去
$env:npm_config_registry = $NpmRegistry
# ⚠️ onnxruntime-node 的 postinstall 会去 NuGet 下 CUDA 二进制（我们只用 CPU，
#    那些文件本来就打包在 npm 包里）。跳过 = 少一次可能超时的外网请求。
$env:ONNXRUNTIME_NODE_INSTALL = 'skip'
$env:npm_config_audit = 'false'
$env:npm_config_fund = 'false'

# ══════════════════════════════════════════════════════
Step 'Node.js 24（版本卡死：>=24 <25）'
# ══════════════════════════════════════════════════════
$nodeExe = $null
$nodeVer = $null
$sysNode = Get-Command node -ErrorAction SilentlyContinue
if ($null -ne $sysNode) {
  $nodeVer = (& node -v).Trim()
  if ($nodeVer -match '^v24\.') {
    $nodeExe = $sysNode.Source
    Ok ("用系统已装的 Node " + $nodeVer)
  } else {
    Info ("系统 Node 是 " + $nodeVer + "，不能用（后端要 v24.x）")
  }
}

if ($null -eq $nodeExe) {
  $portableNode = Join-Path $NodeDir 'node.exe'
  if (Test-Path $portableNode) {
    $nodeVer = (& $portableNode -v).Trim()
    $nodeExe = $portableNode
    Ok ("用已解压的便携版 Node " + $nodeVer)
  } else {
    # 优先用 offline\ 里已有的包（备过货就不用管版本号了）
    $localZip = Get-ChildItem $OfflineDir -Filter 'node-v24*-win-x64.zip' -ErrorAction SilentlyContinue |
      Sort-Object Name | Select-Object -Last 1
    if ($null -ne $localZip) {
      $zipPath = Get-Package $null $localZip.Name
    } else {
      $ver = $NodeFallbackVersion
      try {
        $idx = Invoke-RestMethod -Uri ($NodeMirror + '/index.json') -UseBasicParsing -TimeoutSec 20
        $cand = $idx | Where-Object { $_.version -like 'v24.*' } |
          Sort-Object { [version]($_.version.TrimStart('v')) } | Select-Object -Last 1
        if ($null -ne $cand) { $ver = $cand.version }
        Ok ("镜像上最新的 v24 是 " + $ver)
      } catch {
        Warn ("取 Node 版本列表失败，退回固定版本 " + $ver)
      }
      $zipPath = Get-Package ($NodeMirror + '/' + $ver + '/node-' + $ver + '-win-x64.zip') ('node-' + $ver + '-win-x64.zip')
    }

    if (-not $DryRun) {
      if ($null -eq $zipPath) { Fail '拿不到 Node 安装包' }
      Info '解压中…'
      $tmpDir = Join-Path $EnvRoot 'node-unzip'
      if (Test-Path $tmpDir) { Remove-Item $tmpDir -Recurse -Force }
      Expand-Archive -Path $zipPath -DestinationPath $tmpDir -Force
      $inner = Get-ChildItem $tmpDir -Directory | Select-Object -First 1
      if (Test-Path $NodeDir) { Remove-Item $NodeDir -Recurse -Force }
      Move-Item $inner.FullName $NodeDir
      Remove-Item $tmpDir -Recurse -Force
      $nodeExe = Join-Path $NodeDir 'node.exe'
      $nodeVer = (& $nodeExe -v).Trim()
      Ok ("便携版 Node 就位：" + $nodeVer + " → " + $NodeDir)
    }
  }
}

if ($DryRun -and $null -eq $nodeExe) {
  Info ('[DryRun] 之后会用便携版 Node，路径：' + $NodeDir)
} elseif (-not $DryRun) {
  # ⚠️ 把便携版 Node 放到 PATH 最前面：后面所有 npm/node 调用都走它，
  #    不然会静默用到系统的 v22，后端一启动就报类型剥离语法错。
  $env:PATH = $NodeDir + ';' + $env:PATH
}
$npmCmd = 'npm'
if (Test-Path (Join-Path $NodeDir 'npm.cmd')) { $npmCmd = Join-Path $NodeDir 'npm.cmd' }

# ══════════════════════════════════════════════════════
Step 'PostgreSQL 15+（两个角色少一个迁移就挂）'
# ══════════════════════════════════════════════════════
$sqlPsql = $null
$pgUsePortable = $false
$pgSuperPassword = ''
$sysPsql = Get-Command psql -ErrorAction SilentlyContinue

if ($PgMode -eq 'portable') {
  $pgUsePortable = $true
} elseif ($null -ne $sysPsql) {
  $psqlVer = (& psql --version) -join ' '
  if ($psqlVer -match '(\d+)\.') {
    $major = [int]$Matches[1]
    if ($major -ge 15) {
      $sqlPsql = $sysPsql.Source
      Ok ("用系统已装的 " + $psqlVer)
    } else {
      Warn ("系统 psql 是 " + $psqlVer + "，低于 15（迁移 031 会报语法错，且看不出是版本问题）")
      $pgUsePortable = $true
    }
  } else {
    Warn '认不出系统 psql 版本，改用便携版'
    $pgUsePortable = $true
  }
} else {
  if ($PgMode -eq 'existing') {
    Fail '没找到 psql，但指定了 -PgMode existing。先装 PostgreSQL 15+，或去掉这个参数让脚本装便携版。'
  }
  $pgUsePortable = $true
}

if ($pgUsePortable) {
  Info '使用便携版 PostgreSQL 17（免安装、不写系统服务、不要管理员）'
  # ⚠️ Windows 上 postgres 服务进程拒绝以管理员身份运行。
  #    不提前挡住的话，失败发生在 initdb/pg_ctl，报错看不懂。
  if ((Test-Admin) -and (-not $DryRun)) {
    Fail '当前是管理员窗口，PostgreSQL 会拒绝启动。关掉这个窗口，用普通用户重新双击。'
  }
  $pgBin = Join-Path $PgRoot 'bin'
  if (-not (Test-Path (Join-Path $pgBin 'initdb.exe'))) {
    $zipPath = Get-Package $PgZipUrl $PgZipName
    if (-not $DryRun) {
      if ($null -eq $zipPath) { Fail '拿不到 PostgreSQL 便携包' }
      Info '解压中（约 1 GB 落盘，等一会儿）…'
      $tmpDir = Join-Path $EnvRoot 'pg-unzip'
      if (Test-Path $tmpDir) { Remove-Item $tmpDir -Recurse -Force }
      Expand-Archive -Path $zipPath -DestinationPath $tmpDir -Force
      $inner = Get-ChildItem $tmpDir -Directory | Where-Object { $_.Name -eq 'pgsql' } | Select-Object -First 1
      if ($null -eq $inner) { $inner = Get-ChildItem $tmpDir -Directory | Select-Object -First 1 }
      if (Test-Path $PgRoot) { Remove-Item $PgRoot -Recurse -Force }
      Move-Item $inner.FullName $PgRoot
      Remove-Item $tmpDir -Recurse -Force
      Ok ("便携版 PostgreSQL 就位：" + $PgRoot)
    }
  } else {
    Ok '便携版 PostgreSQL 已存在'
  }
  $sqlPsql = Join-Path $pgBin 'psql.exe'

  if (-not (Test-Path (Join-Path $PgData 'PG_VERSION'))) {
    $pgSuperPassword = Get-RandomSecret
    if (-not $DryRun) {
      $pwFile = Join-Path $env:TEMP 'shiliu-pgpw.txt'
      Set-Content -Path $pwFile -Value $pgSuperPassword -Encoding ASCII -NoNewline
      Info '初始化数据目录（initdb）…'
      & (Join-Path $pgBin 'initdb.exe') -D $PgData -U postgres -E UTF8 --locale=C --pwfile=$pwFile | Out-Null
      Remove-Item $pwFile -Force
      if ($LASTEXITCODE -ne 0) { Fail 'initdb 失败，看上面输出' }
      Ok ("数据目录：" + $PgData)
      # ⚠️ 写成 KEY=VALUE：读回来走同一个 Get-EnvValue，别搞两套解析
      Set-Content -Path (Join-Path $EnvRoot 'pg-superuser.txt') -Value ("PG_SUPER_PASSWORD=" + $pgSuperPassword) -Encoding UTF8
      Ok ('超级用户密码存到 ' + (Join-Path $EnvRoot 'pg-superuser.txt'))
    }
  } else {
    Ok '数据目录已存在，沿用'
    $pgSuperPassword = Get-EnvValue (Join-Path $EnvRoot 'pg-superuser.txt') 'PG_SUPER_PASSWORD'
    if (($pgSuperPassword -eq '') -and (-not $DryRun)) {
      Fail ('数据目录在，但找不到超级用户密码：' + (Join-Path $EnvRoot 'pg-superuser.txt') + "`n      补回那个文件，或删掉 " + $PgData + ' 重新初始化（会丢本机演示数据）。')
    }
  }
}

# ── 端口与启动 ──
# ⚠️ 先判断"是不是我们自己已经在跑"，**不能**只看端口是否在监听：
#    上次跑过的便携版可能还活着，这时候把端口挪到 5433 再起第二个实例，
#    会撞同一个数据目录（lock file exists），现象是"明明有库却连不上"。
$targetPort = $PgPort
$pgRunning = $false
if ($pgUsePortable -and (Test-Path (Join-Path $PgData 'postmaster.pid'))) {
  $null = & (Join-Path $PgRoot 'bin\pg_ctl.exe') -D $PgData status 2>&1
  if ($LASTEXITCODE -eq 0) {
    $pgRunning = $true
    # postmaster.pid 第 4 行是实际端口 —— 读它比猜可靠
    $pidLines = @(Get-Content (Join-Path $PgData 'postmaster.pid'))
    if ($pidLines.Count -ge 4 -and $pidLines[3].Trim() -match '^\d+$') {
      $targetPort = [int]$pidLines[3].Trim()
    }
    Ok ("便携版 PostgreSQL 已在运行（端口 " + $targetPort + "），沿用")
  }
}

if ($pgUsePortable -and (-not $pgRunning) -and (-not $DryRun)) {
  while ((Test-Port $targetPort) -and ($targetPort -lt ($PgPort + 10))) { $targetPort++ }

  # ⚠️ 端口写进 postgresql.conf，**不用** `pg_ctl -o "-p 5432 ..."`：
  #    那个参数里有空格，PowerShell 传给 Start-Process 时不会自动加引号，会被拆成几段。
  # ⚠️ 也**不能**写 `& pg_ctl ... | Out-Null`：管道要等所有句柄关闭，
  #    而 pg_ctl 起的 postgres 子进程继承了那个管道句柄、且会一直活着 ——
  #    管道永远不结束，脚本看起来像卡死。实测踩过（卡了 12 分钟，库其实早就起来了）。
  $conf = Join-Path $PgData 'postgresql.conf'
  $confText = Get-Content $conf -Raw
  $confText = [regex]::Replace($confText, '(?m)^\s*port\s*=.*$', '')
  $confText = [regex]::Replace($confText, '(?m)^\s*listen_addresses\s*=.*$', '')
  $confText = $confText + "`r`n# 由 infra/setup/setup-windows.ps1 写入`r`nport = " + $targetPort + "`r`nlisten_addresses = '127.0.0.1'`r`n"
  [System.IO.File]::WriteAllText($conf, $confText, (New-Object System.Text.UTF8Encoding($false)))

  Info ("启动便携版 PostgreSQL（端口 " + $targetPort + "）…")
  $ctl = Start-Process -FilePath (Join-Path $PgRoot 'bin\pg_ctl.exe') `
    -ArgumentList @('-D', $PgData, '-l', (Join-Path $EnvRoot 'pg.log'), '-w', 'start') `
    -NoNewWindow -Wait -PassThru
  if ($ctl.ExitCode -ne 0) { Fail ('启动失败。看日志：' + (Join-Path $EnvRoot 'pg.log')) }
  Ok 'PostgreSQL 已启动'
}
if ($DryRun) {
  # 已经在跑就报实际端口（postmaster.pid 里那个），别拿探测结果盖掉它 ——
  # 盖掉的话会误报"端口要挪到 5433"，进而误报 .env 端口不一致。
  if (-not $pgRunning) {
    while ((Test-Port $targetPort) -and ($targetPort -lt ($PgPort + 10))) { $targetPort++ }
  }
  Info ("[DryRun] 数据库端口将是 " + $targetPort)
}

# ══════════════════════════════════════════════════════
Step '建库 + 两个角色'
# ══════════════════════════════════════════════════════
# ⚠️ 复用已有 backend/.env 里的密码：不这么做的话，重跑脚本会改掉角色密码，
#    而后端还在用旧密码连 —— 现象是"昨天还好好的，今天密码错误"。
$appPw = ''
$migratePw = ''
if (Test-Path $BackendEnv) {
  $oldUrl = Get-EnvValue $BackendEnv 'DATABASE_URL'
  if ($oldUrl -match '://shiliu_app:([^@]+)@') { $appPw = $Matches[1] }
  $oldMig = Get-EnvValue $BackendEnv 'DATABASE_URL_MIGRATE'
  if ($oldMig -match '://shiliu_migrate:([^@]+)@') { $migratePw = $Matches[1] }
  if ($appPw -ne '') { Ok '沿用 backend/.env 里已有的角色密码' }
}
if ($appPw -eq '') { $appPw = Get-RandomSecret }
if ($migratePw -eq '') { $migratePw = Get-RandomSecret }

$superPwForSql = $pgSuperPassword
if ($superPwForSql -eq '' -and -not $pgUsePortable) {
  if ($DryRun) {
    Info '[DryRun] 用系统 PG 时需要交互输入 postgres 密码'
  } else {
    Info '需要本机 PostgreSQL 超级用户（postgres）密码来建库。'
    $sec = Read-Host -Prompt '  postgres 密码' -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { $superPwForSql = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  }
}

$sqlText = @"
-- 建库（CREATE DATABASE 不能在事务/DO 块里，用 \gexec 兜）
SELECT 'CREATE DATABASE shiliu'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'shiliu')\gexec

-- 两个角色：应用只读写业务表，迁移能建表。
-- ⚠️ 幂等写法：已存在就只改密码，不报错
DO `$`$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shiliu_app') THEN
    CREATE ROLE shiliu_app LOGIN PASSWORD '$appPw';
  ELSE
    ALTER ROLE shiliu_app WITH LOGIN PASSWORD '$appPw';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shiliu_migrate') THEN
    CREATE ROLE shiliu_migrate LOGIN PASSWORD '$migratePw' CREATEDB;
  ELSE
    ALTER ROLE shiliu_migrate WITH LOGIN PASSWORD '$migratePw' CREATEDB;
  END IF;
END
`$`$;

GRANT CONNECT ON DATABASE shiliu TO shiliu_app, shiliu_migrate;
-- ⚠️ 数据库级 CREATE 是 pg-boss 要的（它启动时自己建 pgboss schema）。
--    不给的话迁移死在 011，报 permission denied for database，很难指向这里。
GRANT CREATE ON DATABASE shiliu TO shiliu_migrate;
"@

$sqlText2 = @"
ALTER SCHEMA public OWNER TO shiliu_migrate;
GRANT USAGE ON SCHEMA public TO shiliu_app;
ALTER DEFAULT PRIVILEGES FOR ROLE shiliu_migrate IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO shiliu_app;
ALTER DEFAULT PRIVILEGES FOR ROLE shiliu_migrate IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO shiliu_app;
"@

if ($DryRun) {
  Info '[DryRun] 会建库 shiliu、角色 shiliu_app / shiliu_migrate，并授权'
} else {
  $sqlFile = Join-Path $env:TEMP 'shiliu-roles.sql'
  $sqlFile2 = Join-Path $env:TEMP 'shiliu-grants.sql'
  # ⚠️ 不带 BOM：psql 会把 BOM 当成 SQL 的第一个字符，报 syntax error
  [System.IO.File]::WriteAllText($sqlFile, $sqlText, (New-Object System.Text.UTF8Encoding($false)))
  [System.IO.File]::WriteAllText($sqlFile2, $sqlText2, (New-Object System.Text.UTF8Encoding($false)))

  $env:PGPASSWORD = $superPwForSql
  & $sqlPsql -h 127.0.0.1 -p $targetPort -U postgres -d postgres -v ON_ERROR_STOP=1 -f $sqlFile
  if ($LASTEXITCODE -ne 0) { Fail '建角色/建库失败（看上面 psql 的报错）' }
  & $sqlPsql -h 127.0.0.1 -p $targetPort -U postgres -d shiliu -v ON_ERROR_STOP=1 -f $sqlFile2
  if ($LASTEXITCODE -ne 0) { Fail '授权失败（看上面 psql 的报错）' }
  Remove-Item $sqlFile, $sqlFile2 -Force -ErrorAction SilentlyContinue
  Ok '库与角色就位（shiliu / shiliu_app / shiliu_migrate）'
}

# ══════════════════════════════════════════════════════
Step '生成 backend/.env'
# ══════════════════════════════════════════════════════
if ((Test-Path $BackendEnv) -and (-not $Force)) {
  Ok 'backend/.env 已存在，没动它（要重建加 -Force，但那会换掉全部密钥）'
  $curUrl = Get-EnvValue $BackendEnv 'DATABASE_URL'
  if ($curUrl -notmatch (":" + $targetPort + "/")) {
    Warn ('backend/.env 里的端口跟本次不同（现在连的是 ' + $curUrl + '）。要改成 ' + $targetPort + ' 就得重建：加 -Force')
  }
} elseif ($DryRun) {
  Info '[DryRun] 会生成 backend/.env（19 个必填项 + Ed25519 密钥对）'
} else {
  $env:SHILIU_DB_APP_URL = "postgres://shiliu_app:$appPw@127.0.0.1:$targetPort/shiliu"
  $env:SHILIU_DB_MIGRATE_URL = "postgres://shiliu_migrate:$migratePw@127.0.0.1:$targetPort/shiliu"
  & $nodeExe (Join-Path $PSScriptRoot 'gen-backend-env.mjs') $BackendEnv
  if ($LASTEXITCODE -ne 0) { Fail '生成 backend/.env 失败' }
}

# ══════════════════════════════════════════════════════
Step '装依赖（contracts → backend → 前端 → admin）'
# ══════════════════════════════════════════════════════
function Invoke-NpmIn($dir, $label, [string[]]$npmArgs, [switch]$SkipIfReady, [string]$Probe) {
  if (-not (Test-Path (Join-Path $dir 'package.json'))) {
    Warn ($label + ' 没有 package.json，跳过')
    return
  }
  if ($SkipIfReady -and (Test-DepsReady $dir $Probe) -and (-not $Reinstall)) {
    Ok ($label + '：node_modules 已存在，跳过安装（要重装加 -Reinstall）')
    return
  }
  if ($Offline) {
    Fail ($label + ' 需要装依赖，但当前是离线模式且没有 node_modules。' + "`n      在联网机器上先 npm install，再把整个项目目录拷过来。")
  }
  if ($DryRun) {
    Info ("[DryRun] cd " + $label + " && npm " + ($npmArgs -join ' '))
    return
  }
  Push-Location $dir
  try {
    Write-Host ("      ·    " + $label + "：npm " + ($npmArgs -join ' ')) -ForegroundColor Gray
    & $npmCmd @npmArgs | Out-Host
    if ($LASTEXITCODE -ne 0) { Fail ($label + ' 的 npm ' + ($npmArgs -join ' ') + ' 失败') }
  } finally {
    Pop-Location
  }
}

if ($SkipNpm) {
  Info '按参数跳过依赖安装'
} else {
  # ⚠️ 顺序不能换：backend 依赖 `@shiliu/contracts`（file:../packages/contracts），
  #    而它必须先 tsc 出 dist，否则 backend 拿不到类型和词表。
  # 探针（Probe）都是 Windows 才有的文件，用来识别"从别的系统拷来的 node_modules"。
  Invoke-NpmIn $ContractsDir 'packages\contracts' @('install') -SkipIfReady -Probe 'node_modules\.bin\tsc.cmd'
  Invoke-NpmIn $ContractsDir 'packages\contracts' @('run', 'build')
  Invoke-NpmIn $BackendDir 'backend' @('install') -SkipIfReady -Probe 'node_modules\@img\sharp-win32-x64'
  Invoke-NpmIn $RepoRoot '前端根目录' @('install') -SkipIfReady -Probe 'node_modules\.bin\uni.cmd'
  Invoke-NpmIn $AdminDir 'admin' @('install') -SkipIfReady -Probe 'node_modules\.bin\vite.cmd'
  Ok '依赖就绪'
}

# ══════════════════════════════════════════════════════
Step '跑迁移 + 校验配置'
# ══════════════════════════════════════════════════════
if ($SkipNpm) {
  Info '按参数跳过'
} elseif ($DryRun) {
  Info '[DryRun] 会在 backend 里跑 npm run db:migrate 与 npm run config:check'
} else {
  Push-Location $BackendDir
  try {
    Write-Host '      ·    跑 36 个迁移（幂等，重复跑只补没跑的）…' -ForegroundColor Gray
    & $npmCmd run db:migrate | Out-Host
    if ($LASTEXITCODE -ne 0) { Fail '迁移失败。若卡在 011，多半是 pgboss schema 权限问题（见 docs/不用Docker配环境清单.md §二.3）' }

    Write-Host '      ·    校验 backend/.env…' -ForegroundColor Gray
    # ⚠️ `npm run config:check` 指向 backend/scripts/config-check.ts，
    #    但这**份交付里没有那个文件**（package.json 里挂的是一条空脚本），
    #    直接跑必然 MODULE_NOT_FOUND。所以按文件在不在分流：
    #    在就用项目自己的入口，不在就用同一个 loadConfig() 做同一件事。
    $configCheck = Join-Path $BackendDir 'scripts\config-check.ts'
    if (Test-Path $configCheck) {
      & $npmCmd run config:check | Out-Host
      if ($LASTEXITCODE -ne 0) { Fail '配置校验没通过（上面会点名是哪一项）' }
    } else {
      # ⚠️ 必须先 loadDotenv()：loadConfig() 只读 process.env，
      #    不灌 .env 进去的话它会把 19 项全报成"缺失"（看起来像 .env 写坏了，
      #    其实只是没加载）。原来的 config-check.ts 也是这个顺序。
      & $nodeExe --experimental-strip-types -e "import('./src/shared/dotenv.ts').then(async d => { d.loadDotenv(); const m = await import('./src/config.ts'); m.loadConfig(); console.log('配置校验通过（loadConfig 没报问题）') }).catch(e => { console.error(e.message); process.exit(1) })" | Out-Host
      if ($LASTEXITCODE -ne 0) { Fail '配置校验没通过（上面会点名是哪一项）' }
    }
  } finally {
    Pop-Location
  }
  Ok '迁移与配置校验通过'
}

# ══════════════════════════════════════════════════════
if ($WithDemoData) {
  Step '灌演示数据（农户 / 观测 / 照片 / 管理员）'
  # ══════════════════════════════════════════════════════
  $SeedDir = Join-Path $RepoRoot 'infra\seed'
  $SeedSql = Join-Path $SeedDir 'demo.sql'
  if ($SkipNpm) {
    Warn '按参数跳过了 npm install，演示数据没灌（seed 脚本要 pg 依赖）'
  } elseif ($DryRun) {
    Info '[DryRun] 会灌 demo.sql、设演示农户密码、建后台管理员、把照片拷进 backend\.media'
  } elseif (-not (Test-Path $SeedSql)) {
    # ⚠️ 不是故障：infra/seed 是 gitignore 的（含真实手机号与 16MB 照片）。
    #    git clone 来的树里没有，说清楚并跳过，别让整个安装失败。
    Warn ('没有 ' + $SeedSql + ' —— 演示数据不在版本库里（infra\seed 被 gitignore），这一步跳过')
  } else {
    Push-Location $BackendDir
    try {
      Write-Host '      ·    灌 demo.sql（库里已有数据会自动跳过，不会掺）…' -ForegroundColor Gray
      # ⚠️ seed-demo 自己**不读 .env**（原本靠容器注入环境变量），
      #    直接跑会打印"没有 DATABASE_URL，跳过"。用 --env-file 把 .env 喂进进程。
      & $nodeExe --env-file=.env --experimental-strip-types scripts/seed-demo.ts | Out-Host
      if ($LASTEXITCODE -ne 0) { Warn 'seed-demo 没跑通（看上面的输出）' }

      Write-Host '      ·    设演示农户密码 + 建后台管理员（都已存在则沿用）…' -ForegroundColor Gray
      # ⚠️ 管理员必须在 seed 之后建：seed-demo 见到 admin_users 非空就整段跳过。
      #    "已存在"由脚本自己识别，不会以非 0 退出，所以这里不用吞 stderr
      #    （吞了反而会被 $ErrorActionPreference=Stop 当成致命错误）。
      & $nodeExe --experimental-strip-types scripts/demo-credentials.ts | Out-Host
      if ($LASTEXITCODE -ne 0) { Warn '演示账号没配好（见上）' }
    } finally {
      Pop-Location
    }

    # 照片：库里只存 object_key，文件必须落到 MEDIA_LOCAL_ROOT
    $SeedMedia = Join-Path $SeedDir 'media'
    $MediaRoot = Join-Path $BackendDir '.media'
    if (Test-Path $SeedMedia) {
      New-Item -ItemType Directory -Force -Path $MediaRoot | Out-Null
      Copy-Item -Path (Join-Path $SeedMedia '*') -Destination $MediaRoot -Recurse -Force
      $mediaCount = (Get-ChildItem $MediaRoot -Recurse -File | Measure-Object).Count
      Ok ('照片已拷到 backend\.media（共 ' + $mediaCount + ' 个文件）')
    } else {
      Warn ('没有 ' + $SeedMedia + '，记录里的照片会显示空白')
    }
    Ok '演示账号：农户 13941591440 / Shiliu2026；后台 admin@shiliu.local / Shiliu2026'
  }
}

# ══════════════════════════════════════════════════════
Write-Host ''
Write-Host '  ── 完成 ──' -ForegroundColor White
Write-Host ''
Write-Host '  接下来：'
Write-Host '    双击 infra\setup\启动开发环境.bat     # 一次开好 PG + API + worker + H5 + 后台'
Write-Host ''
Write-Host '  或者手动分窗口：'
Write-Host '    1) 后端 API  ：cd backend  && npm run dev'
Write-Host '    2) worker    ：cd backend  && npm run dev:worker      （发布/导出靠它）'
Write-Host '    3) 农户端 H5 ：npm run dev:h5                          （http://localhost:5173）'
Write-Host '    4) 后台管理  ：cd admin    && npm run dev              （http://localhost:4398/admin/）'
Write-Host ''
if ($WithDemoData -and (-not $DryRun)) {
  Write-Host '  演示账号（-WithDemoData 灌进去的）：'
  Write-Host '    农户端：13941591440 / Shiliu2026'
  Write-Host '    后台  ：admin@shiliu.local / Shiliu2026'
  Write-Host ''
}
Write-Host '  自检：'
Write-Host '    curl http://localhost:18090/health/live'
Write-Host '    curl http://localhost:18090/api/v1/vision/health'
Write-Host ''
if (Test-Path $NodeDir) {
  Write-Host ('  注意：Node 是便携版，只在「启动开发环境.bat」里生效；' + "`n" + '        自己开命令行敲 node 用的还是系统那个版本，会报语法错误。') -ForegroundColor Yellow
}
if ($pgUsePortable) {
  Write-Host ('  注意：PostgreSQL 是便携版，关机就停。重开：' + $EnvRoot + '\pgsql\bin\pg_ctl.exe -D ' + $PgData + ' start') -ForegroundColor Yellow
}
if ($script:Warnings.Count -gt 0) {
  Write-Host ''
  Write-Host '  本次有警告：' -ForegroundColor Yellow
  foreach ($w in $script:Warnings) { Write-Host ('    - ' + $w) -ForegroundColor Yellow }
}
Write-Host ''
