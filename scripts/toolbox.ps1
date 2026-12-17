<#
.SYNOPSIS
Antigravity <-> Muse Bridge v2.1 一站式傻瓜中文管理工具箱（无需命令行、无需 AI）。
提供数字键 1~9 交互菜单，覆盖一键部署、复制 Token 并开 Edge、环境体检、启停服务、
图形化添加工作区白名单、登录授权 agy.exe、打开 Dashboard、卸载自启与跑全量测试。
.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\toolbox.ps1
#>
$ErrorActionPreference = 'Continue'
$RootDir = Split-Path -Parent $PSScriptRoot
$BridgeHome = if ($env:MUSE_BRIDGE_HOME) { $env:MUSE_BRIDGE_HOME } else { Join-Path $env:USERPROFILE '.antigravity-muse-bridge' }
$ConfigFile = Join-Path $BridgeHome 'config.json'
$TokenFile = Join-Path $BridgeHome 'token'
$PluginManifest = Join-Path $env:USERPROFILE '.gemini\config\plugins\muse-bridge\plugin.json'
$ExtDir = Join-Path $RootDir 'extension'

function Get-BridgePort {
    $port = 18790
    if (Test-Path $ConfigFile) {
        try {
            $cfg = Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($cfg.port) { $port = [int]$cfg.port }
        } catch {}
    }
    return $port
}

function Test-DaemonOnline([int]$Port) {
    try {
        $res = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/v1/health" -TimeoutSec 2 -ErrorAction Stop
        return [bool]$res.ok
    } catch {
        return $false
    }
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

function Select-FolderDialog([string]$InitialPath) {
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
        $dlg.Description = '请选择要加入 Antigravity 允许工作区白名单的文件夹'
        $dlg.ShowNewFolderButton = $true
        if ($InitialPath -and (Test-Path $InitialPath)) {
            $dlg.SelectedPath = $InitialPath
        }
        $owner = New-Object System.Windows.Forms.Form
        $owner.TopMost = $true
        $result = $dlg.ShowDialog($owner)
        $owner.Dispose()
        if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {
            return $dlg.SelectedPath
        }
    } catch {}
    return $null
}

function Invoke-AddAllowedWorkspace {
    Write-Host ''
    Write-Host '=== 一键添加允许的工作区目录 (allowedWorkspaces) ===' -ForegroundColor Cyan
    if (-not (Test-Path $BridgeHome)) {
        New-Item -ItemType Directory -Path $BridgeHome -Force | Out-Null
    }

    $defaultDownloads = Join-Path $env:USERPROFILE 'Downloads'
    $cfgObj = $null
    if (Test-Path $ConfigFile) {
        try {
            $cfgObj = Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
        } catch {}
    }

    $currentList = @()
    if ($cfgObj -and $cfgObj.reverse -and $cfgObj.reverse.allowedWorkspaces) {
        $currentList = @($cfgObj.reverse.allowedWorkspaces)
    } else {
        $currentList = @($defaultDownloads)
    }

    Write-Host '当前已允许的工作区白名单：' -ForegroundColor Yellow
    for ($i = 0; $i -lt $currentList.Count; $i++) {
        Write-Host ("  [{0}] {1}" -f ($i + 1), $currentList[$i])
    }
    Write-Host ''
    Write-Host '请直接输入或粘贴目录完整路径（例如 D:\Projects），或直接按【回车】弹出文件夹选择窗口（输入 0 取消）：' -ForegroundColor Gray
    $rawInput = Read-Host '目录路径'
    if ($rawInput -eq '0') { return }

    $chosen = ''
    if ([string]::IsNullOrWhiteSpace($rawInput)) {
        Write-Host '正在打开系统文件夹选择框...' -ForegroundColor Cyan
        $chosen = Select-FolderDialog $defaultDownloads
        if (-not $chosen) {
            Write-Host '[已取消] 未选择任何目录。' -ForegroundColor Yellow
            return
        }
    } else {
        $chosen = $rawInput.Trim().Trim('"').Trim("'")
    }

    if (-not (Test-Path -LiteralPath $chosen -PathType Container)) {
        Write-Host "[错误] 目录不存在或不是文件夹：$chosen" -ForegroundColor Red
        return
    }
    $resolved = (Resolve-Path -LiteralPath $chosen).Path

    $existsAlready = $false
    foreach ($item in $currentList) {
        if ($item.ToLowerInvariant() -eq $resolved.ToLowerInvariant()) {
            $existsAlready = $true
            break
        }
    }

    if ($existsAlready) {
        Write-Host "[提示] 该目录已在白名单中：$resolved" -ForegroundColor Green
        return
    }

    $nextList = @($currentList) + @($resolved)
    $port = Get-BridgePort
    $pushedLive = $false

    if ((Test-DaemonOnline $port) -and (Test-Path $TokenFile)) {
        try {
            $tok = (Get-Content $TokenFile -Raw).Trim()
            $bodyJson = (@{ reverse = @{ allowedWorkspaces = $nextList } } | ConvertTo-Json -Depth 6)
            $resp = Invoke-RestMethod -Method Put `
                -Uri "http://127.0.0.1:$port/api/v1/config" `
                -Headers @{ Authorization = "Bearer $tok" } `
                -ContentType 'application/json; charset=utf-8' `
                -Body ([System.Text.Encoding]::UTF8.GetBytes($bodyJson)) `
                -TimeoutSec 5
            if ($resp.ok) { $pushedLive = $true }
        } catch {
            Write-Host "  [WARN] 在线热推送失败，将直接写入本地配置文件：$($_.Exception.Message)" -ForegroundColor Yellow
        }
    }

    if (-not $pushedLive) {
        if (-not $cfgObj) {
            $cfgObj = [pscustomobject]@{
                reverse = [pscustomobject]@{
                    defaultCwd = $defaultDownloads
                    allowedWorkspaces = $nextList
                }
            }
        } else {
            if (-not $cfgObj.reverse) {
                $cfgObj | Add-Member -MemberType NoteProperty -Name reverse -Value ([pscustomobject]@{})
            }
            $cfgObj.reverse | Add-Member -MemberType NoteProperty -Name allowedWorkspaces -Value $nextList -Force
        }
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($ConfigFile, ($cfgObj | ConvertTo-Json -Depth 10), $utf8NoBom)
    }

    if ($pushedLive) {
        Write-Host "[OK] 已添加并实时生效（无需重启服务）：$resolved" -ForegroundColor Green
    } else {
        Write-Host "[OK] 已写入配置 $ConfigFile（下次启动服务自动生效）：$resolved" -ForegroundColor Green
    }
}

function Pause-BackToMenu {
    Write-Host ''
    Read-Host '按回车键返回主菜单...' | Out-Null
}

while ($true) {
    Clear-Host
    $port = Get-BridgePort
    $online = Test-DaemonOnline $port
    $pluginReady = Test-Path $PluginManifest

    Write-Host '====================================================================' -ForegroundColor Cyan
    Write-Host '      Antigravity <-> Muse Bridge v2.1  一站式管理工具箱' -ForegroundColor Cyan
    Write-Host '====================================================================' -ForegroundColor Cyan
    Write-Host -NoNewline '  后台服务 : '
    if ($online) {
        Write-Host "● 运行中 (http://127.0.0.1:$port/)" -ForegroundColor Green
    } else {
        Write-Host "○ 未启动 (端口 $port)" -ForegroundColor Yellow
    }
    Write-Host -NoNewline '  桌面插件 : '
    if ($pluginReady) {
        Write-Host '✔ 已安装 (%USERPROFILE%\.gemini\config\plugins\muse-bridge)' -ForegroundColor Green
    } else {
        Write-Host '✘ 未安装（请先执行 [1] 一键部署）' -ForegroundColor Yellow
    }
    Write-Host "  扩展目录 : $ExtDir" -ForegroundColor Gray
    Write-Host '--------------------------------------------------------------------' -ForegroundColor DarkGray
    Write-Host '  [1] 一键部署 / 修复环境（自动装 Node 22、插件、自启与免密配对）'
    Write-Host '  [2] 刷新免密配对、复制扩展路径并打开 Edge'
    Write-Host '  [3] 环境体检（运行 doctor 查看 10 项全链路状态）'
    Write-Host '  [4] 启动 / 重启后台服务'
    Write-Host '  [5] 停止后台服务'
    Write-Host '  [6] 一键添加允许的工作区目录（支持弹窗选文件夹，免手改 JSON）'
    Write-Host '  [7] 登录授权 agy.exe（自动继承系统代理，供关闭桌面版离线兜底）'
    Write-Host "  [8] 打开本地控制台 Dashboard (http://127.0.0.1:$port/)"
    Write-Host '  [9] 维护与测试（卸载开机自启 / 重装插件 / 运行全量自动化测试）'
    Write-Host '  [0] 退出工具箱'
    Write-Host '====================================================================' -ForegroundColor Cyan
    $choice = (Read-Host '请输入数字 [0-9] 并回车').Trim()

    switch ($choice) {
        '1' {
            Write-Host ''
            try {
                & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'deploy-new-pc.ps1')
            } catch {
                Write-Host "[失败] $($_.Exception.Message)" -ForegroundColor Red
            }
            Pause-BackToMenu
        }
        '2' {
            Write-Host ''
            $portNow = Get-BridgePort
            if (Test-Path $TokenFile) {
                $tok = (Get-Content $TokenFile -Raw).Trim()
                $localPairPath = Join-Path $ExtDir 'local-pair.json'
                $utf8NoBomLocal = New-Object System.Text.UTF8Encoding($false)
                $pairJson = ([ordered]@{
                    daemonUrl = "http://127.0.0.1:$portNow"
                    token     = $tok
                } | ConvertTo-Json -Compress)
                [System.IO.File]::WriteAllText($localPairPath, "$pairJson`n", $utf8NoBomLocal)
                Write-Host '[OK] 已刷新免粘贴配对文件 extension\local-pair.json！' -ForegroundColor Green
                Write-Host "备用 Token : $tok" -ForegroundColor Yellow
            } else {
                Write-Host '[提示] 尚未生成 Token，请先执行 [1] 一键部署 或 [4] 启动后台服务。' -ForegroundColor Yellow
            }
            $okCopyDir = Copy-TextToClipboard $ExtDir
            if ($okCopyDir) {
                Write-Host '[OK] 扩展目录路径已复制到剪贴板，点「加载解压缩的扩展」后直接 Ctrl+V 回车即可！' -ForegroundColor Green
            }
            Write-Host "扩展文件夹 : $ExtDir" -ForegroundColor Cyan
            $edgeExe = Find-EdgeExe
            if ($edgeExe) {
                Start-Process -FilePath $edgeExe -ArgumentList @('edge://extensions', 'https://muse.ai/')
                Write-Host '[OK] 已在 Edge 中打开 edge://extensions 与 https://muse.ai/。' -ForegroundColor Green
            } else {
                Start-Process 'https://muse.ai/'
                Write-Host '[INFO] 未找到 msedge.exe，已用默认浏览器打开 https://muse.ai/。' -ForegroundColor Yellow
            }
            Pause-BackToMenu
        }
        '3' {
            Write-Host ''
            & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'doctor.ps1')
            Pause-BackToMenu
        }
        '4' {
            Write-Host ''
            if (Test-DaemonOnline $port) {
                Write-Host '检测到后台服务已在运行，正在重启...' -ForegroundColor Cyan
                & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'stop-daemon.ps1')
                Start-Sleep -Milliseconds 600
            }
            try {
                & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'start-daemon.ps1')
            } catch {
                Write-Host "[失败] $($_.Exception.Message)" -ForegroundColor Red
            }
            Pause-BackToMenu
        }
        '5' {
            Write-Host ''
            & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'stop-daemon.ps1')
            Pause-BackToMenu
        }
        '6' {
            Invoke-AddAllowedWorkspace
            Pause-BackToMenu
        }
        '7' {
            Write-Host ''
            try {
                & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'login-agy.ps1')
            } catch {
                Write-Host "[失败] $($_.Exception.Message)" -ForegroundColor Red
            }
            Pause-BackToMenu
        }
        '8' {
            Write-Host ''
            if (-not (Test-DaemonOnline $port)) {
                Write-Host '[提示] 后台服务尚未启动，正在先自动启动守护进程...' -ForegroundColor Yellow
                try {
                    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'start-daemon.ps1')
                } catch {
                    Write-Host "[失败] $($_.Exception.Message)" -ForegroundColor Red
                    Pause-BackToMenu
                    break
                }
            }
            Start-Process "http://127.0.0.1:$port/"
            Write-Host "[OK] 已打开本地控制台：http://127.0.0.1:$port/" -ForegroundColor Green
            Pause-BackToMenu
        }
        '9' {
            Write-Host ''
            Write-Host '=== 维护与开发工具 ===' -ForegroundColor Cyan
            Write-Host '  [a] 卸载 Windows 开机自启（保留配置，仅取消开机自启）'
            Write-Host '  [b] 运行全量自动化单元测试 (npm.cmd test)'
            Write-Host '  [c] 仅重新安装/刷新 Antigravity v2.1 插件'
            Write-Host '  [0] 返回主菜单'
            $sub = (Read-Host '请选择 [a/b/c/0]').Trim().ToLowerInvariant()
            if ($sub -eq 'a') {
                & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'uninstall-autostart.ps1')
                Pause-BackToMenu
            } elseif ($sub -eq 'b') {
                Push-Location $RootDir
                try {
                    & npm.cmd test
                } finally {
                    Pop-Location
                }
                Pause-BackToMenu
            } elseif ($sub -eq 'c') {
                try {
                    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install-plugin.ps1')
                } catch {
                    Write-Host "[失败] $($_.Exception.Message)" -ForegroundColor Red
                }
                Pause-BackToMenu
            }
        }
        '0' {
            Write-Host '已退出管理工具箱，再见！' -ForegroundColor Cyan
            exit 0
        }
        'q' { exit 0 }
        'Q' { exit 0 }
        default {
            Write-Host '无效选项，请输入 0~9。' -ForegroundColor Yellow
            Start-Sleep -Milliseconds 800
        }
    }
}
