<#
.SYNOPSIS
Enable Windows logon autostart (current-user Startup folder, no UAC needed) and launch
the Antigravity <-> Muse Bridge Daemon cleanly via Windows Shell (survives Antigravity restarts).
.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1
#>
$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
$VbsLauncher = Join-Path $PSScriptRoot 'launch-daemon-hidden.vbs'
$BridgeHome = if ($env:MUSE_BRIDGE_HOME) { $env:MUSE_BRIDGE_HOME } else { Join-Path $env:USERPROFILE '.antigravity-muse-bridge' }
$StartupDir = [Environment]::GetFolderPath('Startup')
$ShortcutPath = Join-Path $StartupDir 'AntigravityMuseBridge.lnk'
$Port = 18790

if (-not (Test-Path $VbsLauncher)) {
    throw "Missing hidden launcher: $VbsLauncher"
}

$ConfigFile = Join-Path $BridgeHome 'config.json'
if (Test-Path $ConfigFile) {
    try {
        $cfg = Get-Content $ConfigFile -Raw | ConvertFrom-Json
        if ($cfg.port) { $Port = [int]$cfg.port }
    } catch {}
}

# 1. Create/update current-user Startup folder shortcut (standard Windows per-user logon autostart)
$wsh = New-Object -ComObject WScript.Shell
$lnk = $wsh.CreateShortcut($ShortcutPath)
$lnk.TargetPath = "$env:SystemRoot\System32\wscript.exe"
$lnk.Arguments = "//B //Nologo `"$VbsLauncher`""
$lnk.WorkingDirectory = $RootDir
$lnk.WindowStyle = 7
$lnk.Description = 'Antigravity <-> Muse Bridge Daemon'
$lnk.Save()

# 2. If already healthy on port, report OK; otherwise launch via Shell.Application (detached under explorer.exe)
$HealthUrl = "http://127.0.0.1:$Port/api/v1/health"
$alreadyUp = $false
try {
    $res = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2 -ErrorAction Stop
    if ($res.ok) { $alreadyUp = $true }
} catch {}

if (-not $alreadyUp) {
    $shellApp = New-Object -ComObject Shell.Application
    $shellApp.ShellExecute("$env:SystemRoot\System32\wscript.exe", "//B //Nologo `"$VbsLauncher`"", $RootDir, 'open', 0)

    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $res = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2 -ErrorAction Stop
            if ($res.ok) { $ready = $true; break }
        } catch {}
    }

    if (-not $ready) {
        throw "Daemon did not become healthy at $HealthUrl within 15s."
    }
}

$listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
$daemonPid = if ($listener) { $listener.OwningProcess } else { 'unknown' }
if ($listener) {
    if (-not (Test-Path $BridgeHome)) { New-Item -ItemType Directory -Path $BridgeHome -Force | Out-Null }
    Set-Content -Path (Join-Path $BridgeHome 'daemon.pid') -Value $daemonPid -Encoding ASCII
}

Write-Host "[OK] Enabled logon autostart: $ShortcutPath" -ForegroundColor Green
Write-Host "[OK] Bridge Daemon running independently (PID: $daemonPid) at http://127.0.0.1:$Port/" -ForegroundColor Green
