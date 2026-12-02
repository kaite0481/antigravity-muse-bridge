<#
.SYNOPSIS
Stop the Antigravity <-> Muse Bridge Daemon cleanly.
.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts\stop-daemon.ps1
#>
$ErrorActionPreference = 'SilentlyContinue'
$BridgeHome = if ($env:MUSE_BRIDGE_HOME) { $env:MUSE_BRIDGE_HOME } else { Join-Path $env:USERPROFILE '.antigravity-muse-bridge' }
$PidFile = Join-Path $BridgeHome 'daemon.pid'
$Port = 18790

$ConfigFile = Join-Path $BridgeHome 'config.json'
if (Test-Path $ConfigFile) {
    try {
        $cfg = Get-Content $ConfigFile -Raw | ConvertFrom-Json
        if ($cfg.port) { $Port = [int]$cfg.port }
    } catch {}
}

$stopped = $false

# Stop hidden wscript launcher hosting launch-daemon-hidden.vbs if present
try {
    $wscripts = Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like '*launch-daemon-hidden.vbs*' }
    foreach ($w in $wscripts) {
        Stop-Process -Id $w.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "[OK] Stopped hidden launcher wscript PID $($w.ProcessId)."
        $stopped = $true
    }
} catch {}

if (Test-Path $PidFile) {
    $rawPid = (Get-Content $PidFile -Raw).Trim()
    if ($rawPid -match '^\d+$') {
        $proc = Get-Process -Id ([int]$rawPid) -ErrorAction SilentlyContinue
        if ($proc) {
            Stop-Process -Id ([int]$rawPid) -Force -ErrorAction SilentlyContinue
            Write-Host "[OK] Stopped daemon PID $rawPid from daemon.pid."
            $stopped = $true
        }
    }
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
}

$listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($listeners) {
    foreach ($l in $listeners) {
        $ownerPid = $l.OwningProcess
        if ($ownerPid -and $ownerPid -gt 0) {
            Stop-Process -Id $ownerPid -Force -ErrorAction SilentlyContinue
            Write-Host "[OK] Stopped listener PID $ownerPid on port $Port."
            $stopped = $true
        }
    }
}

if (-not $stopped) {
    Write-Host "[INFO] No running Bridge Daemon found on port $Port."
}
