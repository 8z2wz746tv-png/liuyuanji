# 一键打包（Windows / PowerShell 5.1+）
#
# 这就是 infra/pack.sh 的 Windows 版：一条命令把后端 + 前端 + 数据库基础镜像
# 全部构建、导出、组装成一个能拷到没网机器上直接跑的 tar.gz。
#
# 用法（在项目根目录或双击 一键打包.bat）：
#   .\打包\一键打包.ps1            # 全套
#   .\打包\一键打包.ps1 backend    # 只打后端
#   .\打包\一键打包.ps1 web        # 只打前端
#
# 前置：Docker Desktop（Linux 容器模式）、Node.js 20+、项目源码完整。
# 产物：发布包\x64\shiliu-<形态>-x64-<时间>.tar.gz
param(
  [ValidateSet('all', 'backend', 'web')]
  [string]$Mode = 'all'
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

function Step($m) { Write-Host ""; Write-Host "══ $m ══" -ForegroundColor Cyan }
function Ok($m) { Write-Host "  [OK] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "  [!] $m" -ForegroundColor Yellow }
function Die($m) { Write-Host "  [X] $m" -ForegroundColor Red; exit 1 }

function Run([string]$exe, [string[]]$argv, [string]$what) {
  & $exe @argv
  if ($LASTEXITCODE -ne 0) { Die "$what 失败（退出码 $LASTEXITCODE）" }
}

function EnvValue([string]$file, [string]$key) {
  if (-not (Test-Path -LiteralPath $file)) { return '' }
  $line = Get-Content -LiteralPath $file -Encoding UTF8 | Where-Object { $_ -match "^$key=" } | Select-Object -First 1
  if (-not $line) { return '' }
  return ($line -split '=', 2)[1].Trim()
}

# ── 0. 确认这是项目根 ──
if (-not (Test-Path 'package.json') -or -not (Test-Path 'infra\pack.sh') -or -not (Test-Path 'backend')) {
  Die "这里不是项目根目录（缺 package.json / infra / backend）。把脚本放回项目里再跑。"
}

Step "检查环境"
Run docker @('info') 'docker info（Docker Desktop 没启动？）'
$compose = docker compose version 2>&1
if ($LASTEXITCODE -ne 0) { Die "docker compose 不可用：$compose" }
Ok "Docker 可用"
$nodeV = node -v 2>$null
if ($LASTEXITCODE -ne 0) { Die "没装 Node.js（构建 contracts 与导出演示种子都需要）。装 Node 20+ 再来。" }
Ok "Node $nodeV"
if (-not (Get-Command tar.exe -ErrorAction SilentlyContinue)) { Die "系统没有 tar.exe（Windows 10 1803+ 自带）" }
$drive = (Get-Item $Root).PSDrive
$freeGB = [math]::Round((Get-PSDrive $drive.Name).Free / 1GB, 1)
if ($freeGB -lt 15) { Die "磁盘只剩 $freeGB GB，构建镜像至少留 15 GB（上次磁盘满把镜像写坏过）" }
Ok "磁盘可用 $freeGB GB"

# ── 1. 读配置 ──
Step "读取配置"
$amapKey = $env:VITE_AMAP_KEY; if (-not $amapKey) { $amapKey = EnvValue '.env' 'VITE_AMAP_KEY' }
$amapSec = $env:VITE_AMAP_SECURITY; if (-not $amapSec) { $amapSec = EnvValue '.env' 'VITE_AMAP_SECURITY' }
$kbKey = $env:KB_SIGNING_KEY
if (-not $kbKey) { $kbKey = EnvValue 'backend\.env' 'KB_SIGNING_KEY' }
if (-not $kbKey -and (Test-Path 'infra\kb-signing-key.txt')) { $kbKey = (Get-Content 'infra\kb-signing-key.txt' -Raw).Trim() }
if (-not $amapKey) { Warn "没找到 VITE_AMAP_KEY —— 包里的地图会不可用" } else { Ok "高德 key 已读到（$($amapKey.Length) 位）" }
if (-not $kbKey) { Warn "没找到 KB_SIGNING_KEY —— 现场点发布会失败" } else { Ok "签名密钥已读到（$($kbKey.Length) 位）" }

$nodeImage = $env:NODE_IMAGE; if (-not $nodeImage) { $nodeImage = 'node:24-alpine' }
$backendNodeImage = $env:BACKEND_NODE_IMAGE; if (-not $backendNodeImage) { $backendNodeImage = 'node:24-slim' }
$nginxImage = $env:NGINX_IMAGE; if (-not $nginxImage) { $nginxImage = 'nginx:1.27-alpine' }
$pgImage = $env:PG_IMAGE; if (-not $pgImage) { $pgImage = 'postgres:17.6-alpine' }
$platform = 'linux/amd64'
Ok "目标平台 $platform（现场是 x86 Windows）"

# ── 2. contracts 先构建 ──
Step "构建共享契约（packages/contracts）"
if (-not (Test-Path 'packages\contracts\dist')) {
  Push-Location 'packages\contracts'
  try {
    Run npm @('ci', '--no-audit', '--no-fund') 'npm ci（contracts）'
    Run npm @('run', 'build') 'npm run build（contracts）'
  } finally { Pop-Location }
  Ok "contracts/dist 已生成"
} else { Ok "contracts/dist 已存在" }

# ── 3. 模型权重 ──
Step "检查模型权重"
New-Item -ItemType Directory -Force -Path 'backend\models' | Out-Null
foreach ($f in @('phenology_yolo11n.onnx', 'disease_cls_yolo11n.onnx')) {
  $dst = Join-Path 'backend\models' $f
  if (-not (Test-Path $dst)) {
    $src = Join-Path 'src\static\models' $f
    if (-not (Test-Path $src)) { Die "缺 $f：backend\models 和 src\static\models 都没有" }
    Copy-Item $src $dst
    Ok "$f 从 src\static\models 复制"
  } else { Ok "$f 已在" }
}

# ── 4. 演示种子 ──
Step "导出演示数据种子"
Push-Location 'backend'
try {
  & node --experimental-strip-types scripts/gen-demo-seed.ts
  if ($LASTEXITCODE -ne 0) { Warn "种子没导出成功（包仍可打，但第一次启动库里是空的）" }
} finally { Pop-Location }

# ── 5. 输出目录 ──
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$archTag = if ($platform -like '*amd64*') { 'x64' } elseif ($platform -like '*arm64*') { 'arm64' } else { $platform -replace '/', '-' }
$out = Join-Path $Root "发布包\$archTag"
New-Item -ItemType Directory -Force -Path $out | Out-Null
$stage = Join-Path $out 'shiliu-deploy'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'infra\docker'), (Join-Path $stage 'infra\initdb-deploy') | Out-Null

# ── 6. 构建镜像 ──
Step "构建镜像（这一步要几分钟）"
$webArgs = @('build', '--platform', $platform, '--build-arg', "NODE_IMAGE=$nodeImage", '--build-arg', "NGINX_IMAGE=$nginxImage", '--build-arg', "VITE_AMAP_KEY=$amapKey", '--build-arg', "VITE_AMAP_SECURITY=$amapSec", '-f', 'infra\docker\web.Dockerfile', '-t', 'shiliu-web:latest', '.')
$apiArgs = @('build', '--platform', $platform, '--build-arg', "NODE_IMAGE=$backendNodeImage", '--build-arg', "NGINX_IMAGE=$nginxImage", '-f', 'infra\docker\backend.Dockerfile', '-t', 'shiliu-backend:latest', '.')

if ($Mode -in @('all', 'backend')) {
  Run docker $apiArgs '构建后端镜像'
  Run docker @('save', 'shiliu-backend:latest', '-o', (Join-Path $stage 'shiliu-backend.tar')) '导出后端镜像'
  Ok "shiliu-backend.tar"
}
if ($Mode -in @('all', 'web')) {
  Run docker $webArgs '构建前端镜像'
  Run docker @('save', 'shiliu-web:latest', '-o', (Join-Path $stage 'shiliu-web.tar')) '导出前端镜像'
  Ok "shiliu-web.tar"
}

# ── 7. 数据库基础镜像 ──
if ($Mode -in @('all', 'backend')) {
  Step "导出数据库基础镜像"
  $has = docker image ls -q $pgImage
  if (-not $has) { Run docker @('pull', $pgImage) '拉取 postgres 基础镜像' }
  Run docker @('save', $pgImage, '-o', (Join-Path $stage 'shiliu-images-postgres.tar')) '导出 postgres 镜像'
  Ok "shiliu-images-postgres.tar"
}

# ── 8. 组装部署目录 ──
Step "组装部署目录"
switch ($Mode) {
  'backend' { Copy-Item 'infra\compose.backend.yaml' (Join-Path $stage 'infra\') }
  'web' { Copy-Item 'infra\compose.web.yaml' (Join-Path $stage 'infra\') }
  default {
    Copy-Item 'infra\compose.backend.yaml', 'infra\compose.web.yaml', 'infra\compose.all.yaml' (Join-Path $stage 'infra\')
  }
}
Copy-Item 'infra\gen-env.mjs', 'infra\gen-secrets.sh' (Join-Path $stage 'infra\')
Copy-Item 'infra\initdb-deploy\01-roles.sh' (Join-Path $stage 'infra\initdb-deploy\')
Copy-Item 'infra\docker\*.sh' (Join-Path $stage 'infra\docker\')
Copy-Item 'infra\启动.bat' (Join-Path $stage '启动.bat')
Copy-Item 'infra\启动.sh' (Join-Path $stage '启动.sh')
Copy-Item 'infra\说明.md' (Join-Path $stage '说明.md')
Copy-Item 'docs\部署指南.md' (Join-Path $stage '部署指南.md')
if ($kbKey) {
  $kbFile = Join-Path $stage 'infra\kb-signing-key.txt'
  [IO.File]::WriteAllText($kbFile, $kbKey + "`n", (New-Object System.Text.UTF8Encoding($false)))
  Ok "签名密钥已随包（infra\kb-signing-key.txt）"
} else { Warn "没有签名密钥可随包" }

# ── 9. 打成 tar.gz ──
Step "打包"
$name = switch ($Mode) { 'backend' { "shiliu-后端-$archTag-$stamp" } 'web' { "shiliu-前端-$archTag-$stamp" } default { "shiliu-全套-$archTag-$stamp" } }
$tarball = Join-Path $out "$name.tar.gz"
Move-Item $stage (Join-Path $out $name) -Force
Run tar @('-C', $out, '-czf', $tarball, $name) '打 tar.gz'
$hash = (Get-FileHash $tarball -Algorithm SHA256).Hash.ToLower()
$sizeMB = [math]::Round((Get-Item $tarball).Length / 1MB)
Write-Host ""
Write-Host "══ 完成 ══" -ForegroundColor Green
Write-Host "  目录：$out\$name"
Write-Host "  打包：$tarball  ($sizeMB MB)"
Write-Host "  sha256：$hash"
Write-Host ""
Write-Host "  拷到现场那台机器上，解开："
Write-Host "    tar -xzf $name.tar.gz && cd $name"
Write-Host "    启动.bat all"
