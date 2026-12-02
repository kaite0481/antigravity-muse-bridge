<#
.SYNOPSIS
Start the Antigravity <-> Muse Bridge Daemon cleanly in the background.
.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts\start-daemon.ps1
#>

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
$BridgeHome = if ($env:MUSE_BRIDGE_HOME) { $env:MUSE_BRIDGE_HOME } else { Join-Path $env:USERPROFILE '.antigravity-muse-bridge' }
$LogsDir = Join-Path $BridgeHome 'logs'
$PidFile = Join-Path $BridgeHome 'daemon.pid'
$TokenFile = Join-Path $BridgeHome 'token'
$NodeExe = 'C:\Program Files\nodejs\node.exe'
$Port = 18790

if (-not (Test-Path $NodeExe)) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $NodeExe = $cmd.Source } else { throw 'Node.js not found.' }
}

if (-not (Test-Path $BridgeHome)) { New-Item -ItemType Directory -Path $BridgeHome -Force | Out-Null }
if (-not (Test-Path $LogsDir)) { New-Item -ItemType Directory -Path $LogsDir -Force | Out-Null }

$ConfigFile = Join-Path $BridgeHome 'config.json'
if (Test-Path $ConfigFile) {
    try {
        $cfg = Get-Content $ConfigFile -Raw | ConvertFrom-Json
        if ($cfg.port) { $Port = [int]$cfg.port }
    } catch {}
}

$HealthUrl = "http://127.0.0.1:$Port/api/v1/health"

try {
    $existing = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2 -ErrorAction Stop
    if ($existing.ok) {
        Write-Host "[OK] Bridge Daemon is already running at http://127.0.0.1:$Port/" -ForegroundColor Green
        if (Test-Path $TokenFile) {
            $tok = (Get-Content $TokenFile -Raw).Trim()
            Write-Host "Dashboard URL : http://127.0.0.1:$Port/"
            Write-Host "Bearer Token  : $tok"
        }
        exit 0
    }
} catch {}

$VbsLauncher = Join-Path $PSScriptRoot 'launch-daemon-hidden.vbs'
$launchedViaShell = $false

if (Test-Path $VbsLauncher) {
    try {
        # Launch via Shell.Application (explorer.exe) so daemon survives terminal/Antigravity restarts
        $shellApp = New-Object -ComObject Shell.Application
        $shellApp.ShellExecute("$env:SystemRoot\System32\wscript.exe", "//B //Nologo `"$VbsLauncher`"", $RootDir, 'open', 0)
        Write-Host "Started Bridge Daemon independently via Windows Shell..."
        $launchedViaShell = $true
    } catch {
        Write-Host "[WARN] Shell.Application unavailable in this session; falling back to direct Start-Process." -ForegroundColor Yellow
    }
}

if (-not $launchedViaShell) {
    $ServerScript = Join-Path $RootDir 'daemon\server.mjs'
    if (-not (Test-Path $ServerScript)) { throw "Missing daemon entrypoint: $ServerScript" }
    $OutLog = Join-Path $LogsDir 'daemon-out.log'
    $ErrLog = Join-Path $LogsDir 'daemon-err.log'
    $proc = Start-Process -FilePath $NodeExe -ArgumentList @($ServerScript) -WorkingDirectory $RootDir -WindowStyle Hidden -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog -PassThru
    Set-Content -Path $PidFile -Value $proc.Id -Encoding ASCII
    Write-Host "Started Bridge Daemon (PID $($proc.Id))..."
}

$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    try {
        $res = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2 -ErrorAction Stop
        if ($res.ok) { $ready = $true; break }
    } catch {}
}

if (-not $ready) {
    throw "Daemon did not become healthy at $HealthUrl within 15 seconds. Check logs in $LogsDir"
}

Write-Host "[OK] Bridge Daemon is healthy!" -ForegroundColor Green
$listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($listener -and $listener.OwningProcess) {
    Set-Content -Path $PidFile -Value $listener.OwningProcess -Encoding ASCII
}
Write-Host "Dashboard URL : http://127.0.0.1:$Port/"
if (Test-Path $TokenFile) {
    $tok = (Get-Content $TokenFile -Raw).Trim()
    Write-Host "Bearer Token  : $tok"
}
