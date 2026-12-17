<#
.SYNOPSIS
零 AI 傻瓜全自动安装器 — Antigravity <-> Muse Bridge v2.1（Windows）。
自动检测/安装 Node.js >= 22 LTS、补齐依赖、安装 Antigravity 原生插件、配置开机静默自启、
独立启动后台守护进程、写入免粘贴 Token 自动配对文件、复制扩展路径进剪贴板，并自动打开 Edge。
.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deploy-new-pc.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deploy-new-pc.ps1 -RunTests
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deploy-new-pc.ps1 -NonInteractive -NoBrowser
#>
param(
    [switch]$RebuildUi,
    [switch]$RunTests,
    [switch]$SkipTest,
    [switch]$SkipAutostart,
    [switch]$AutoInstallNode,
    [switch]$NoAutoInstallNode,
    [switch]$NonInteractive,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
$BridgeHome = if ($env:MUSE_BRIDGE_HOME) { $env:MUSE_BRIDGE_HOME } else { Join-Path $env:USERPROFILE '.antigravity-muse-bridge' }
$TokenFile = Join-Path $BridgeHome 'token'
$Port = 18790

function Find-NodeExe {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) { return $cmd.Source }
    $candidates = @(
        'C:\Program Files\nodejs\node.exe',
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    return $null
}

function Refresh-SessionPath {
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @()
    if ($machinePath) { $parts += $machinePath }
    if ($userPath) { $parts += $userPath }
    $nodejsDir = Join-Path $env:ProgramFiles 'nodejs'
    if (Test-Path $nodejsDir) { $parts += $nodejsDir }
    $env:PATH = ($parts -join ';')
}

function Find-EdgeExe {
    $candidates = @(
        'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
        'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
        (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe')
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    $cmd = Get-Command msedge.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    return $null
}

function Copy-TextToClipboard([string]$Text) {
    if (-not $Text) { return $false }
    try {
        Set-Clipboard -Value $Text -ErrorAction Stop
        return $true
    } catch {
        try {
            $Text | clip.exe
            return $true
        } catch {
            return $false
        }
    }
}

Write-Host ''
Write-Host '====================================================================' -ForegroundColor Cyan
Write-Host '   Antigravity <-> Muse Bridge v2.1  傻瓜式全自动一键安装器' -ForegroundColor Cyan
Write-Host '====================================================================' -ForegroundColor Cyan
Write-Host "项目目录 : $RootDir"
Write-Host "数据目录 : $BridgeHome"
Write-Host ''

# [1/5] 检测并自动安装/升级 Node.js >= 22 LTS
Write-Host '[1/5] 检测运行环境 Node.js (>= 22 LTS)...' -ForegroundColor Yellow
$NodeExe = Find-NodeExe
$Major = 0
$NodeVer = ''
if ($NodeExe) {
    $NodeVer = (& $NodeExe -v).Trim()
    $Major = [int](($NodeVer -replace '^v', '').Split('.')[0])
}

if (-not $NodeExe -or $Major -lt 22) {
    $reason = if (-not $NodeExe) { '未检测到 Node.js' } else { "当前 Node.js 版本 $NodeVer 低于要求的 >= 22 LTS" }
    Write-Host "  [提示] $reason（Desktop Relay 需要 Node.js 22+ 内置 WebSocket）。" -ForegroundColor Yellow

    $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
    $shouldInstall = [bool]($winget -and (-not $NoAutoInstallNode))

    if ($shouldInstall) {
        Write-Host '  正在通过 winget 自动安装 OpenJS.NodeJS.LTS，请稍候...' -ForegroundColor Cyan
        & winget.exe install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
        Refresh-SessionPath
        $NodeExe = Find-NodeExe
        if ($NodeExe) {
            $NodeVer = (& $NodeExe -v).Trim()
            $Major = [int](($NodeVer -replace '^v', '').Split('.')[0])
        }
    }

    if (-not $NodeExe -or $Major -lt 22) {
        $hint = if (-not $winget) { '未检测到 winget，请访问 https://nodejs.org/ 安装最新 LTS 版后重新双击本脚本。' } else { '已跳过自动安装，请访问 https://nodejs.org/ 安装最新 LTS 版或去掉 -NoAutoInstallNode 后重试。' }
        throw "需要 Node.js >= 22 LTS 才能继续部署。$hint"
    }
}
Write-Host "  [OK] Node.js $NodeVer ($NodeExe)" -ForegroundColor Green

# [2/5] 校验并自动补齐守护进程依赖 (ws)
Write-Host '[2/5] 检测本地桥接守护进程依赖 (ws)...' -ForegroundColor Yellow
$WsDir = Join-Path $RootDir 'node_modules\ws'
if (-not (Test-Path $WsDir)) {
    Write-Host '  正在自动安装依赖 (npm.cmd install --omit=dev)...' -ForegroundColor Cyan
    Push-Location $RootDir
    try {
        & npm.cmd install --omit=dev
        if ($LASTEXITCODE -ne 0) { throw "npm.cmd install 失败 (退出码 $LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
}
Write-Host '  [OK] 运行时依赖 ws 已就绪。' -ForegroundColor Green

# [3/5] 校验桌面端 3 视图 MCP App 预构建成品 (ui/dist/*.html)
Write-Host '[3/5] 检测 Antigravity 原生 3 视图面板成品 (ui\dist\*.html)...' -ForegroundColor Yellow
$DistFiles = @(
    (Join-Path $RootDir 'ui\dist\sidebar.html'),
    (Join-Path $RootDir 'ui\dist\dashboard.html'),
    (Join-Path $RootDir 'ui\dist\card.html')
)
$NeedBuild = $RebuildUi.IsPresent
foreach ($f in $DistFiles) {
    if (-not (Test-Path $f)) { $NeedBuild = $true }
}
if ($NeedBuild) {
    $UiDir = Join-Path $RootDir 'ui'
    Write-Host '  正在从 ui\src\*.ts 编译单文件 MCP App 前端...' -ForegroundColor Cyan
    Push-Location $UiDir
    try {
        if (-not (Test-Path (Join-Path $UiDir 'node_modules'))) {
            & npm.cmd install
            if ($LASTEXITCODE -ne 0) { throw "ui npm.cmd install 失败 (退出码 $LASTEXITCODE)" }
        }
        & $NodeExe (Join-Path $UiDir 'build.mjs')
        if ($LASTEXITCODE -ne 0) { throw "ui\build.mjs 编译失败 (退出码 $LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
}
foreach ($f in $DistFiles) {
    $kb = [math]::Round(((Get-Item $f).Length / 1KB), 1)
    Write-Host "  [OK] $(Split-Path -Leaf $f) ($kb KiB)" -ForegroundColor Green
}

# [4/5] 安装 Antigravity v2.1 插件（自动动态绑定本机路径与严格校验）
Write-Host '[4/5] 安装 Antigravity v2.1 原生插件（MCP Apps + @muse 子代理 + Desktop Relay）...' -ForegroundColor Yellow
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install-plugin.ps1')
if ($LASTEXITCODE -ne 0) { throw "install-plugin.ps1 执行失败 ($LASTEXITCODE)" }

# [5/5] 停止旧服务、配置开机静默自启并拉起新版后台守护进程
Write-Host '[5/5] 重启新版桥接守护进程并配置开机自启...' -ForegroundColor Yellow
$StopScript = Join-Path $PSScriptRoot 'stop-daemon.ps1'
if (Test-Path $StopScript) {
    Write-Host '  正在清理旧版后台进程以确保新代码立即生效...' -ForegroundColor Gray
    & powershell -NoProfile -ExecutionPolicy Bypass -File $StopScript | Out-Null
    Start-Sleep -Milliseconds 400
}
if ($SkipAutostart) {
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'start-daemon.ps1')
} else {
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install-autostart.ps1')
}
if ($LASTEXITCODE -ne 0) { throw "守护进程启动失败 ($LASTEXITCODE)" }

# 读取自定义端口（如有）并做极速健康就绪校验
$ConfigFile = Join-Path $BridgeHome 'config.json'
if (Test-Path $ConfigFile) {
    try {
        $cfg = Get-Content $ConfigFile -Raw | ConvertFrom-Json
        if ($cfg.port) { $Port = [int]$cfg.port }
    } catch {}
}
$healthOk = $false
try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/v1/health" -TimeoutSec 3 -ErrorAction Stop
    if ($h.ok) { $healthOk = $true }
} catch {}
if (-not $healthOk) {
    Write-Host "  [WARN] 暂未探测到 127.0.0.1:$Port 健康响应，请稍后运行 管理工具箱.bat -> [3] 环境体检 排查。" -ForegroundColor Yellow
} else {
    Write-Host "  [OK] 本地服务已极速就绪：http://127.0.0.1:$Port/" -ForegroundColor Green
}

# 可选开发向全量自动化测试（默认跳过以实现秒级部署；传 -RunTests 时执行）
if ($RunTests -and -not $SkipTest) {
    Write-Host ''
    Write-Host '[可选] 正在运行全量自动化测试套件 (-RunTests)...' -ForegroundColor Cyan
    Push-Location $RootDir
    try {
        & $NodeExe --test tests\daemon.test.mjs tests\extension-logic.test.mjs tests\agy-integration.test.mjs
        if ($LASTEXITCODE -ne 0) {
            Write-Host '  [WARN] 部分测试未通过，可运行 管理工具箱.bat -> [3] 查看详细诊断。' -ForegroundColor Yellow
        } else {
            Write-Host '  [OK] 全量自动化测试全部通过！' -ForegroundColor Green
        }
    } finally {
        Pop-Location
    }
}

$Token = if (Test-Path $TokenFile) { (Get-Content $TokenFile -Raw).Trim() } else { '' }
$ExtDir = Join-Path $RootDir 'extension'
$LocalPairPath = Join-Path $ExtDir 'local-pair.json'
if ($Token) {
    $utf8NoBomLocal = New-Object System.Text.UTF8Encoding($false)
    $pairJson = ([ordered]@{
        daemonUrl = "http://127.0.0.1:$Port"
        token     = $Token
    } | ConvertTo-Json -Compress)
    [System.IO.File]::WriteAllText($LocalPairPath, "$pairJson`n", $utf8NoBomLocal)
    Write-Host '  [OK] 已写入本机自动配对文件 extension\local-pair.json（加载扩展后免粘贴 Token 自动连接）' -ForegroundColor Green
}

$CopiedExtPath = Copy-TextToClipboard $ExtDir

Write-Host ''
Write-Host '====================================================================' -ForegroundColor Green
Write-Host '  部署全部完成！只需最后 2 步鼠标操作（已免粘贴 Token）' -ForegroundColor Green
Write-Host '====================================================================' -ForegroundColor Green
if ($CopiedExtPath) {
    Write-Host '  [已自动复制] 扩展目录路径已写入剪贴板 -> 点「加载解压缩的扩展」后直接 Ctrl+V 回车！' -ForegroundColor Green
}
Write-Host "  扩展目录   : $ExtDir" -ForegroundColor White
if ($Token) {
    Write-Host "  备用 Token : $Token" -ForegroundColor Yellow
}
Write-Host ''
Write-Host '  第 1 步：1 秒加载 Edge 扩展（免填 Token）' -ForegroundColor Cyan
Write-Host '    1) 在 Edge 的 edge://extensions 开启右上角「开发人员模式」'
Write-Host '    2) 点击「加载解压缩的扩展」-> 直接 Ctrl+V 粘贴路径并回车（首次加载即自动配对，图标显示绿色 ON）' -ForegroundColor White
Write-Host ''
Write-Host '  第 2 步：进入 Muse 专用旁聊 AGY-Bridge' -ForegroundColor Cyan
Write-Host '    1) 在 https://muse.ai/ 左侧「旁聊」点 + 新建或进入：AGY-Bridge（折叠侧栏也稳定在线）'
Write-Host '    2) 建议在 edge://settings/system/managePerformance 将 muse.ai 设为永不休眠'
Write-Host '    3) 日常添加工作区、体检、启停服务直接双击「管理工具箱.bat」即可！'
Write-Host ''

if (-not $NonInteractive -and -not $NoBrowser) {
    $edgeExe = Find-EdgeExe
    $targetUrls = @('edge://extensions', 'https://muse.ai/', "http://127.0.0.1:$Port/")
    if ($edgeExe) {
        Start-Process -FilePath $edgeExe -ArgumentList $targetUrls
        Write-Host '  [OK] 已自动在 Microsoft Edge 中打开扩展页、Muse 与本地控制台！' -ForegroundColor Green
    } else {
        Start-Process 'https://muse.ai/'
        Write-Host '  [INFO] 未定位到 msedge.exe，已用默认浏览器打开 https://muse.ai/，请手动在 Edge 打开 edge://extensions。' -ForegroundColor Yellow
    }
}