# 榴园记 · 开发环境前置自检（幂等，可反复跑）
#
# 为什么单独一个文件：换台电脑最常见的问题不是"服务起不来"，而是
# "起来了但用不了" —— 地图不出图、点发布永远失败、前端报缺依赖。
# 根源都是 .gitignore 里的**本机文件没跟过来**，而原来的脚本只打一句警告就过去了。
# 这里一次性补齐，缺什么补什么；补不了的（缺依赖、缺 backend\.env）明确报错并给下一步。
#
# 退出码：0 = 可以启动；1 = 有必须先解决的问题
param([switch]$Quiet)

$ErrorActionPreference = 'Continue'

$here = $PSScriptRoot
$repo = Split-Path -Parent (Split-Path -Parent $here)
$envRoot = Join-Path $env:LOCALAPPDATA 'shiliu-env'

function Ok($m)   { if (-not $Quiet) { Write-Host ('  ok    ' + $m) -ForegroundColor Green } }
function Fix($m)  { Write-Host ('  fixed ' + $m) -ForegroundColor Cyan }
function Warn2($m){ Write-Host ('  warn  ' + $m) -ForegroundColor Yellow }
function Bad($m)  { Write-Host ('  FAIL  ' + $m) -ForegroundColor Red }

$fatal = 0

Write-Host ''
Write-Host '  [preflight] 本机文件自检' -ForegroundColor White

# ---- 1. 便携 Node ----
# 不前置它，子窗口会用系统 v22，后端一启动就 ERR_UNKNOWN_FILE_EXTENSION
$portableNode = Join-Path $envRoot 'node\node.exe'
if (Test-Path $portableNode) {
  $env:PATH = (Join-Path $envRoot 'node') + ';' + $env:PATH
  Ok ('node ' + (& $portableNode -v) + '（便携版）')
} else {
  Warn2 '没有便携版 Node，用系统的。后端报 ERR_UNKNOWN_FILE_EXTENSION 就先跑 一键装环境.bat'
}

# ---- 2. 依赖 ----
# 缺依赖时开出来的窗口满屏 ENOENT，比直接报错更难懂
foreach ($d in @($repo, (Join-Path $repo 'backend'), (Join-Path $repo 'admin'))) {
  $nm = Join-Path $d 'node_modules'
  if (-not (Test-Path $nm)) {
    Bad ('缺依赖：' + $nm)
    Bad '先跑 一键装环境.bat（或在该目录 npm ci）'
    $fatal = 1
  }
}
if ($fatal -eq 0) { Ok '依赖齐全（root / backend / admin）' }

# ---- 3. backend\.env ----
# 里面是数据库连接串和 JWT/加密密钥，**不能自动生成**：临时密钥会让已入库的
# 加密手机号解不开、所有登录态失效。缺了就让人去跑安装脚本。
$backendEnv = Join-Path $repo 'backend\.env'
if (Test-Path $backendEnv) {
  Ok 'backend\.env 存在'
} else {
  Bad '缺 backend\.env'
  Bad '先跑 一键装环境.bat —— 它按本机数据库生成，且会一并建角色/跑迁移'
  $fatal = 1
}

# ---- 4. 根 .env（前端地图 key）----
# 高德 key 只从根 .env 的 VITE_AMAP_* 来；缺了不会崩，但地图永远是"还没配 key"。
# 注意：定位不受影响（uni.getLocation 不用 key），别把两件事混成一件。
$rootEnv = Join-Path $repo '.env'
$rootEnvExample = Join-Path $repo '.env.example'
if (-not (Test-Path $rootEnv)) {
  if (Test-Path $rootEnvExample) {
    Copy-Item $rootEnvExample $rootEnv -Force
  } else {
    [System.IO.File]::WriteAllText($rootEnv, '')
  }
  $script:envCreated = $true
  Fix '已从 .env.example 生成根 .env'
} else {
  Ok '根 .env 存在'
}

# 回填高德 key：manifest.json 的 App 段里已经是明文（等于仓库里本来就有），
# 直接拿来给 H5 用。⚠️ 那把是 App 平台申请的，H5 要「Web端(JS API)」类型，
# 否则页面会报平台不匹配 —— 这时去控制台加 Web 平台用同一把，或换新 key 填进 .env。
$envText = [System.IO.File]::ReadAllText($rootEnv)
$needKey = ($envText -notmatch '(?m)^VITE_AMAP_KEY=\S')
if ($needKey) {
  $mfPath = Join-Path $repo 'src\manifest.json'
  if (Test-Path $mfPath) {
    $mfText = [System.IO.File]::ReadAllText($mfPath)
    $mk = [regex]::Match($mfText, '"key"\s*:\s*"([0-9a-zA-Z]{16,})"')
    $sk = [regex]::Match($mfText, '"securityJsCode"\s*:\s*"([0-9a-zA-Z]{8,})"')
    if ($mk.Success -and $sk.Success) {
      $lines = $envText -split "`r?`n"
      $out = @()
      foreach ($l in $lines) {
        if ($l -match '^VITE_AMAP_KEY=') { $out += ('VITE_AMAP_KEY=' + $mk.Groups[1].Value) }
        elseif ($l -match '^VITE_AMAP_SECURITY=') { $out += ('VITE_AMAP_SECURITY=' + $sk.Groups[1].Value) }
        else { $out += $l }
      }
      [System.IO.File]::WriteAllText($rootEnv, ($out -join "`r`n"))
      Fix '地图 key 已回填进根 .env（取自 manifest.json 的 App 段）'
    } else {
      Warn2 '根 .env 里没有高德 key，manifest 里也没找到 —— 地图会显示"还没配 key"'
    }
  }
} else {
  Ok '根 .env 里已有地图 key'
}

# ---- 5. 知识库签名私钥 ----
# .scratch 是纯本机目录，换电脑必丢。缺了的表现是"发布一直失败"，
# 而失败原因写在发布记录里，不在启动日志里，事后很难查。
# 自动生成一对新的，并同步端上公钥（kb-key.mjs rotate 会一起改 contracts 源码与 dist）。
$kbKey = Join-Path $repo '.scratch\kb-dev-key.b64'
if (-not (Test-Path $kbKey)) {
  Warn2 '没有签名私钥，自动生成一对新的（会同时更新端上公钥）'
  & node (Join-Path $here 'kb-key.mjs') rotate
  if (Test-Path $kbKey) {
    Fix '已生成签名密钥对'
  } else {
    Bad '密钥生成失败 —— 发布不可用，其它功能正常'
  }
} else {
  Ok '签名私钥存在'
}

# 每次都对一遍三处：私钥、contracts 源码、contracts 构建产物
if (Test-Path $kbKey) {
  & node (Join-Path $here 'kb-key.mjs') check
}

# ---- 6. vite 预构建缓存 ----
# contracts 是 node_modules 里的链接包，vite 会把它**预构建**成
# node_modules\.vite\deps\@shiliu_contracts.js 之后长期复用，**不认源码改动**。
# 改了 contracts 又没重启 dev，就会拿旧预构建：新加的导出在缓存里没有，
# 引用它的模块直接 import 失败 —— 界面表现是"点按钮没反应/页面加载失败"，
# 控制台只有一句 "does not provide an export named ..."，很难往缓存上想。
# 判据：缓存目录的时间 早于 contracts\dist 里最新那个文件 → 删掉，让 vite 重建。
$contractsDist = Join-Path $repo 'packages\contracts\dist'
$viteDirs = @(
  (Join-Path $repo 'node_modules\.vite'),
  (Join-Path $repo 'admin\node_modules\.vite')
)
if (Test-Path $contractsDist) {
  $newest = Get-ChildItem $contractsDist -Recurse -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  $cleaned = $false
  foreach ($v in $viteDirs) {
    if (-not (Test-Path $v)) { continue }
    if ($newest -and $newest.LastWriteTime -gt (Get-Item $v).LastWriteTime) {
      Remove-Item $v -Recurse -Force -ErrorAction SilentlyContinue
      $cleaned = $true
    }
  }
  if ($cleaned) {
    Fix '契约产物比 vite 预构建新 —— 已清缓存（首次启动会重新预构建，多等十几秒）'
  } else {
    Ok 'vite 预构建缓存不过期'
  }
}

# ---- 7. 便携 PostgreSQL ----
$pgCtl = Join-Path $envRoot 'pgsql\bin\pg_ctl.exe'
if (Test-Path $pgCtl) {
  Ok '便携版 PostgreSQL 存在'
} else {
  Warn2 '没有便携版 PostgreSQL，假定用系统那份（端口 5432）'
}

Write-Host ''
exit $fatal
