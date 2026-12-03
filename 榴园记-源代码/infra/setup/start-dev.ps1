# 榴园记 · 起 / 重启 / 停 开发环境（Windows）
#
# ⚠️ 为什么启动逻辑不在 .bat 里：cmd 的括号计数、代码页、choice 的退出码
#    都能让脚本"一闪就没"，而且它在这台机器上**没法自动化验证**（沙箱禁 cmd.exe）。
#    PowerShell 版每一条分支都能实跑，出错时还给得出是哪一步。
#    启动开发环境.bat 只是 5 行壳子，不再承载逻辑。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File start-dev.ps1
#   powershell ... -File start-dev.ps1 restart    # 先清老进程再起
#   powershell ... -File start-dev.ps1 stop       # 全停（含便携 PG）
#
# 开四个窗口：API(18090) / worker(无端口) / 农户端 H5(5173) / 后台(4398)

param(
  [Parameter(Position = 0)]
  [string]$Action = 'start',
  # -NoPause 给自动化/测试用：跳过"按回车关闭"的等待，免得脚本挂在那儿。
  [switch]$NoPause
)

# ⚠️ 必须是 Continue，不能是 Stop。PowerShell 会把**原生程序写到 stderr 的文字**
#    转成 ErrorRecord，而 pg_ctl 正常工作时也会往 stderr 写东西
#    （例如 "another server might be running; trying to start server anyway"）。
#    Stop 会把这些无害提示当致命错误，脚本当场终止 —— 双击时看到的就是"黑窗口
#    闪一下就没了"。这里全部靠 $LASTEXITCODE / Test-Path 判断成败。
$ErrorActionPreference = 'Continue'

# ⚠️ PowerShell 5.1 的 Start-Process 会自己拼一份环境变量字典，而 Windows 的环境
#    变量名不区分大小写、字典区分 —— 同时存在 http_proxy 和 HTTP_PROXY 时它直接抛
#    "参数错误。重复的键"。这台机器（以及很多装了代理的机器）正好都有两份。
#    清掉小写那份不会改变行为：Windows 本来就只认一个，值完全相同。
$dupProxy = @('http_proxy', 'https_proxy', 'no_proxy', 'all_proxy')
$removedDup = @()
foreach ($n in $dupProxy) {
  if (Test-Path ("env:" + $n)) {
    Remove-Item ("env:" + $n) -ErrorAction SilentlyContinue
    $removedDup += $n
  }
}
if ($removedDup.Count -gt 0) {
  Write-Host ('  (cleared duplicate lowercase proxy vars: ' + ($removedDup -join ', ') + ')') -ForegroundColor DarkGray
}

$here    = $PSScriptRoot
$repo    = Split-Path -Parent (Split-Path -Parent $here)
$envRoot = Join-Path $env:LOCALAPPDATA 'shiliu-env'
$backend = Join-Path $repo 'backend'
$admin   = Join-Path $repo 'admin'
$apiPort = 18090
$h5Port  = 5173
$admPort = 4398

function Say($msg, $color = 'Gray') { Write-Host $msg -ForegroundColor $color }
function Ok($msg)   { Write-Host ('  ' + $msg) -ForegroundColor Green }
function Warn2($msg){ Write-Host ('  ' + $msg) -ForegroundColor Yellow }
function Bad($msg)  { Write-Host ('  ' + $msg) -ForegroundColor Red }

# 双击运行时窗口会在脚本结束后立刻关闭，失败原因看不到。所以每个出口都停一下。
function Wait-Close([switch]$Long) {
  if ($NoPause) { return }
  $prompt = '  Press Enter to close this window'
  if ($Long) { $prompt = $prompt + '. The app windows stay open' }
  Read-Host $prompt | Out-Null
}

function Test-PortListening([int]$port) {
  $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
  return [bool]$c
}

# 轮询等端口起来。固定 Start-Sleep 6 在快机器上白等、在慢机器上不够 ——
# 而且它**证明不了任何事**：睡完照样不知道 h5 是起来了还是编译失败了。
function Wait-Port([int]$port, [int]$timeoutSec = 45) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  while ((Get-Date) -lt $deadline) {
    if (Test-PortListening $port) { return $true }
    Start-Sleep -Milliseconds 400
  }
  return $false
}

Write-Host ''
Say '  Liuyuanji / Shiliu - dev stack' 'White'
Write-Host ''

# 演示账号。收尾要显示，走"复用已在跑的栈"那条分支时也要显示 ——
# 否则第二次启动就看不到账号了。
# ⚠️ 密码的权威来源是 `backend/scripts/seed-demo.ts` / `demo-credentials.ts`。
#    文档里出现过 `shiliu2026`（全小写）的旧写法，别照抄；改密码两边一起改。
function Show-Accounts {
  Say '  ── 演示账号 ───────────────────────────────────────' 'White'
  Say '    农户端（App / H5）' 'White'
  Say '      手机号  13941591440'
  Say '      密码    Shiliu2026'
  Say '    后台管理（admin 窗口）' 'White'
  Say '      邮箱    admin@shiliu.local'
  Say '      密码    Shiliu2026'
  Say '    登不上说明库里没有演示数据 → infra\setup\README.md 第八节' 'DarkGray'
  Write-Host ''
}

# ---- 1. 便携 Node 前置到 PATH ----
# 不做这一步，子窗口会用系统的 v22，后端一启动就报 ERR_UNKNOWN_FILE_EXTENSION。
$portableNode = Join-Path $envRoot 'node\node.exe'
if (Test-Path $portableNode) {
  $env:PATH = (Join-Path $envRoot 'node') + ';' + $env:PATH
  Ok ('node: ' + (& $portableNode -v))
} else {
  Warn2 ('没找到便携版 Node：' + (Join-Path $envRoot 'node'))
  Warn2 '会用系统 node。若后端报 ERR_UNKNOWN_FILE_EXTENSION，先跑 一键装环境.bat'
}

# ---- 2. stop 模式：只清不启 ----
if ($Action -ieq 'stop') {
  Say '  [stop] shutting down api / worker / H5 / admin + portable PostgreSQL ...'
  & (Join-Path $here 'stop-dev.ps1') -WithPg
  Write-Host ''
  Wait-Close
  return
}

# ---- 3. 前置自检 + 本机文件自举（preflight.ps1）----
# 换台电脑最容易踩的三样：根 .env（地图 key）、.scratch 里的签名私钥、依赖没装。
# 前两样在 .gitignore 里、必然跟不过来，由 preflight 自动补齐；
# 第三样必须人来跑安装脚本 —— 都在里面判断，缺什么说清楚。
& (Join-Path $here 'preflight.ps1')
if ($LASTEXITCODE -ne 0) {
  Bad '前置自检没过，按上面的提示处理完再跑一次'
  Wait-Close
  exit 1
}

# ---- 4. 便携 PostgreSQL：没起就起 ----
$pgCtl = Join-Path $envRoot 'pgsql\bin\pg_ctl.exe'
$pgData = Join-Path $envRoot 'pgdata'
if ((Test-Path $pgCtl) -and (Test-Path $pgData)) {
  $null = & $pgCtl -D $pgData status 2>&1
  if ($LASTEXITCODE -eq 0) {
    Ok 'pg: already running'
  } else {
    Say '  [pg] starting portable PostgreSQL ...'
    # ⚠️ 两个坑都不能踩：
    #   ① 不能写 `& $pgCtl ... | Out-String`：pg_ctl 会 fork 出 postgres，子进程
    #      继承管道句柄且长期存活，管道永远等不到 EOF，脚本卡十几分钟（库其实早起来了）。
    #   ② 也不要用 Start-Process：见上面那段关于重复代理键的说明。
    #    直接调用、不加管道，输出就打到控制台；成败问 status，比退出码可靠
    #    （pg_ctl 遇到 "another server might be running" 时照样往下走）。
    & $pgCtl -D $pgData -l (Join-Path $envRoot 'pg.log') -w start
    Start-Sleep -Milliseconds 300
    & $pgCtl -D $pgData status
    if ($LASTEXITCODE -eq 0) {
      Ok 'pg: started'
    } else {
      Warn2 ('pg 启动失败，看日志：' + (Join-Path $envRoot 'pg.log'))
    }
  }
} else {
  Warn2 '没有便携版 PostgreSQL，假定用系统的那份'
}

# ---- 5. 已在运行？restart 直接清，否则问一句 ----
$running = Test-PortListening $apiPort

if (($Action -ieq 'restart') -or $running) {
  $shouldStop = $false
  if ($Action -ieq 'restart') {
    $shouldStop = $true
    Say '  [stop] restart asked - clearing old dev processes ...'
  } else {
    Warn2 ('接口已在 18090 监听（开发环境正在跑）。')
    Say  '         y + Enter  = 停掉重起（改了 backend\.env / 装了依赖 / 重建了 contracts 时才需要）'
    Say  '         直接 Enter = 不动它，只打开浏览器'
    $ans = Read-Host '         Restart? [y/N]'
    if ($ans -imatch '^y') { $shouldStop = $true }
  }

  if ($shouldStop) {
    & (Join-Path $here 'stop-dev.ps1') -Quiet
    if ($LASTEXITCODE -ne 0) {
      Bad '端口还没空出来，先用 stop-dev.ps1 看清是谁占着'
      Wait-Close
      exit 1
    }
  } else {
    Ok 'keep the running stack. opening the farmer app.'
    Show-Accounts
    try { Start-Process 'http://localhost:5173/' }
    catch { Warn2 '打不开浏览器，请手动访问 http://localhost:5173' }
    Start-Sleep -Seconds 2
    return
  }
}

# ---- 6. 起四个窗口 ----
# 窗口标题（title 命令）必须保留：stop-dev.ps1 靠 shiliu-* 这个标题认进程。
function Start-DevWindow([string]$title, [string]$workDir, [string]$cmd) {
  # ⚠️ -ArgumentList 是数组时 PowerShell 只是用空格拼起来，**不会**给含空格的
  #    元素自动加引号，cmd 会把 "title" 和 "shiliu-api" 当成两段。这里手写引号。
  #    窗口标题必须保留：stop-dev.ps1 靠 shiliu-* 这个标题认进程。
  $args_ = '/k "title ' + $title + ' && ' + $cmd + '"'
  try {
    Start-Process -FilePath 'cmd.exe' -ArgumentList $args_ `
                  -WorkingDirectory $workDir -WindowStyle Normal -ErrorAction Stop
    Ok ('[' + $title + '] started in ' + $workDir)
    return $true
  } catch {
    # 全局是 Continue，这里显式 Stop 才能进 catch —— 起不来必须让人看见。
    Bad ('[' + $title + '] FAILED to start: ' + $_.Exception.Message)
    return $false
  }
}

Say '  [api] http://localhost:18090'
# API 不能拿到签名私钥（backend/src/main.ts 会告警），所以先起它，再设变量。
$null = Start-DevWindow 'shiliu-api' $backend 'npm run dev'
Start-Sleep -Milliseconds 800

# ---- 签名私钥：只给 worker ----
# 为什么不放 backend\.env：那个文件 api 和 worker 都会读，放进去 api 就也能看到私钥。
# 唯一来源：.scratch\kb-dev-key.b64（已 gitignore）。
$kbKey = Join-Path $repo '.scratch\kb-dev-key.b64'
if (Test-Path $kbKey) {
  $env:KB_SIGNING_KEY = (Get-Content $kbKey -Raw).Trim()
  Ok ('签名私钥已注入 worker 环境（' + $env:KB_SIGNING_KEY.Length + ' 字符）')
  & node (Join-Path $here 'kb-key.mjs') check
} else {
  Warn2 '没找到 .scratch\kb-dev-key.b64 —— 发布会被 worker 拒绝，其它任务正常'
  Warn2 '要发布就跑 轮换密钥.bat（见 README 第十节）'
}

Say '  [worker] queue consumer'
$null = Start-DevWindow 'shiliu-worker' $backend 'npm run dev:worker'

Say '  [h5] http://localhost:5173'
$null = Start-DevWindow 'shiliu-h5' $repo 'npm run dev:h5'

if (Test-PortListening $admPort) {
  Ok 'admin already listening on 4398 - not starting a second copy'
} else {
  Say '  [admin] http://localhost:4398/admin/'
  $null = Start-DevWindow 'shiliu-admin' $admin 'npm run dev'
}

# ---- 7. 收尾：逐个探活，别再"起完就说 Four windows opened" ----
# 原来只探了 api：h5 / admin 编译失败或端口被占时，脚本照样宣布成功，
# 用户看到的是一片空白或者干脆是别人的项目。三个端口都必须给出明确结论。
Write-Host ''
$checks = @(
  @{ name = 'api';   port = $apiPort; win = 'shiliu-api' },
  @{ name = 'h5';    port = $h5Port;  win = 'shiliu-h5' },
  @{ name = 'admin'; port = $admPort; win = 'shiliu-admin' }
)
$bad = @()
foreach ($c in $checks) {
  if (Wait-Port $c.port 45) {
    Ok ($c.name + ' 已就绪（端口 ' + $c.port + '）')
  } else {
    $bad += $c.name
    Warn2 ($c.name + ' 没起来：' + $c.port + ' 没有监听 → 看标题是「' + $c.win + '」的那个窗口')
  }
}

Say '  worker 无端口，只能看窗口「shiliu-worker」有没有报错' 'Gray'

Write-Host ''
if ($bad.Count -eq 0) {
  Say '  Four windows up.' 'White'
} else {
  Bad ('  有服务没起来：' + ($bad -join ' / ') + ' —— 先看对应窗口的报错，别急着开浏览器')
}

Say ('    farmer H5     http://localhost:' + $h5Port + '/') 'White'
Say ('    admin console http://localhost:' + $admPort + '/admin/')
Say ('    health        http://localhost:' + $apiPort + '/health/live')
Say ('                  http://localhost:' + $apiPort + '/api/v1/vision/health')
Write-Host ''
# ⚠️ 这条是踩过的坑：农户端是 SPA，5173 后面接任何路径（比如 /admin/）
#    Vite 都会把 index.html 当 200 返回 —— 页面"能开"，但相对路径的静态资源
#    全指到 /admin/static/... 上，返回的还是 HTML，图标于是静默消失。
Say ('  ⚠️ 农户端只有根地址：http://localhost:' + $h5Port + '/  别在后面拼 /admin 之类的路径') 'Yellow'
Say ('     后台在 ' + $admPort + '，两个是**不同的应用**，别弄混')
Write-Host ''

# ---- 演示账号 ----
# 账号来自 `backend/scripts/seed-demo.ts` 灌进去的种子数据（infra/setup/README 第八节）
Show-Accounts
Say '  restart / stop later: run the same .bat with "restart" or "stop".'
Write-Host ''

# 全家都好才自动开浏览器：半坏的情况下开出来是一片空白，反而干扰判断
if ($bad.Count -eq 0) {
  try { Start-Process ('http://localhost:' + $h5Port + '/') }
  catch { Warn2 ('打不开浏览器，请手动访问 http://localhost:' + $h5Port + '/') }
}
Wait-Close -Long
