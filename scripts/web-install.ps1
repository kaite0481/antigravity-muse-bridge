<#
.SYNOPSIS
1-line online installer for Antigravity <-> Muse Bridge (Windows PowerShell 5.1+).
Usage:
  irm https://raw.githubusercontent.com/kaite0481/antigravity-muse-bridge/main/scripts/web-install.ps1 | iex
#>
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Owner = 'kaite0481'
$Repo = 'antigravity-muse-bridge'
$InstallDir = if ($env:MUSE_BRIDGE_INSTALL_DIR -and $env:MUSE_BRIDGE_INSTALL_DIR.Trim()) {
    $env:MUSE_BRIDGE_INSTALL_DIR.Trim()
} else {
    Join-Path $env:USERPROFILE 'AntigravityMuseBridge'
}

Write-Host ''
Write-Host '====================================================================' -ForegroundColor Cyan
Write-Host '  Antigravity <-> Muse Bridge  1-Line Online Installer (Windows)' -ForegroundColor Cyan
Write-Host '====================================================================' -ForegroundColor Cyan
Write-Host "Install Dir : $InstallDir"

$ApiUrl = "https://api.github.com/repos/$Owner/$Repo/releases/latest"
$FallbackZipUrl = "https://github.com/$Owner/$Repo/archive/refs/heads/main.zip"
$DownloadUrl = $FallbackZipUrl
$AssetLabel = 'main.zip (source fallback)'

try {
    $rel = Invoke-RestMethod -Uri $ApiUrl -Headers @{ 'User-Agent' = 'antigravity-muse-bridge-web-installer' } -TimeoutSec 20
    if ($rel -and $rel.assets) {
        $portable = $rel.assets | Where-Object { $_.name -match '^antigravity-muse-bridge-.*-win-portable\.zip$' } | Select-Object -First 1
        if ($portable -and $portable.browser_download_url) {
            $DownloadUrl = $portable.browser_download_url
            $AssetLabel = $portable.name
        }
    }
} catch {
    Write-Host "[INFO] Could not query releases/latest ($($_.Exception.Message)); falling back to main.zip." -ForegroundColor Yellow
}

$TempRoot = Join-Path $env:TEMP ("agy-muse-install-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$ZipPath = Join-Path $TempRoot 'bridge.zip'
$ExtractDir = Join-Path $TempRoot 'extracted'

try {
    New-Item -ItemType Directory -Path $ExtractDir -Force | Out-Null
    Write-Host "[1/3] Downloading $AssetLabel..." -ForegroundColor Yellow
    Invoke-WebRequest -Uri $DownloadUrl -OutFile $ZipPath -UseBasicParsing -TimeoutSec 120

    Write-Host '[2/3] Extracting package...' -ForegroundColor Yellow
    Expand-Archive -Path $ZipPath -DestinationPath $ExtractDir -Force

    $SourceRoot = $null
    if (Test-Path (Join-Path $ExtractDir 'scripts\deploy-new-pc.ps1')) {
        $SourceRoot = $ExtractDir
    } else {
        $sub = Get-ChildItem -Path $ExtractDir -Directory | Where-Object {
            Test-Path (Join-Path $_.FullName 'scripts\deploy-new-pc.ps1')
        } | Select-Object -First 1
        if ($sub) { $SourceRoot = $sub.FullName }
    }
    if (-not $SourceRoot) {
        throw 'Extracted archive does not contain scripts\deploy-new-pc.ps1.'
    }

    $ExistingStop = Join-Path $InstallDir 'scripts\stop-daemon.ps1'
    if (Test-Path $ExistingStop) {
        Write-Host '  Stopping previous bridge daemon before updating files...' -ForegroundColor Gray
        & powershell -NoProfile -ExecutionPolicy Bypass -File $ExistingStop | Out-Null
        Start-Sleep -Milliseconds 400
    }

    if (-not (Test-Path $InstallDir)) {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }
    Copy-Item -Path (Join-Path $SourceRoot '*') -Destination $InstallDir -Recurse -Force

    Write-Host '[3/3] Running turnkey installer (deploy-new-pc.ps1)...' -ForegroundColor Yellow
    $DeployScript = Join-Path $InstallDir 'scripts\deploy-new-pc.ps1'
    & powershell -NoProfile -ExecutionPolicy Bypass -File $DeployScript
    if ($LASTEXITCODE -ne 0) {
        throw "deploy-new-pc.ps1 exited with code $LASTEXITCODE"
    }
} finally {
    if (Test-Path $TempRoot) {
        Remove-Item -Path $TempRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}