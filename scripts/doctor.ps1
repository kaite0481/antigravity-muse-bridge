<#
.SYNOPSIS
Run full environment, v2.0 Desktop Native UI/Plugin, and bridge diagnostics.
.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts\doctor.ps1
#>
$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
$NodeExe = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path $NodeExe)) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $NodeExe = $cmd.Source } else { throw 'Node.js not found.' }
}

Write-Host '=== Edge, Extension & v2.0 UI/Plugin Readiness ==='
$edgeProcs = Get-Process -Name msedge -ErrorAction SilentlyContinue
if ($edgeProcs) {
    Write-Host "[PASS] Microsoft Edge is running ($($edgeProcs.Count) processes)." -ForegroundColor Green
} else {
    Write-Host '[WARN] Microsoft Edge is not running. Open Edge and sign in to https://muse.ai.' -ForegroundColor Yellow
}

$ExtDir = Join-Path $RootDir 'extension'
$ManifestPath = Join-Path $ExtDir 'manifest.json'
if (Test-Path $ManifestPath) {
    Write-Host "[PASS] Extension folder ready: $ExtDir" -ForegroundColor Green
} else {
    Write-Host "[FAIL] Missing extension\manifest.json at $ManifestPath" -ForegroundColor Red
}

$UiViews = @('sidebar.html', 'dashboard.html', 'card.html')
$MissingUi = @()
foreach ($v in $UiViews) {
    $p = Join-Path $RootDir "ui\dist\$v"
    if (-not (Test-Path $p)) { $MissingUi += $v }
}
if ($MissingUi.Count -eq 0) {
    Write-Host '[PASS] MCP App 3-view bundles built (ui\dist\sidebar.html, dashboard.html, card.html).' -ForegroundColor Green
} else {
    Write-Host "[WARN] Missing MCP App bundles in ui\dist\: $($MissingUi -join ', '). Run: npm.cmd run build:ui" -ForegroundColor Yellow
}

$PluginDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\muse-bridge'
$V2PluginChecks = @('agents\muse.md', 'sidecars\desktop_relay\sidecar.json')
$MissingPlugin = @()
foreach ($rel in $V2PluginChecks) {
    if (-not (Test-Path (Join-Path $PluginDir $rel))) { $MissingPlugin += $rel }
}
if ($MissingPlugin.Count -eq 0) {
    Write-Host "[PASS] v2.0 Plugin Subagent & Desktop Relay installed in $PluginDir." -ForegroundColor Green
} else {
    Write-Host "[WARN] Missing v2.0 plugin files ($($MissingPlugin -join ', ')). Run: powershell -ExecutionPolicy Bypass -File scripts\install-plugin.ps1" -ForegroundColor Yellow
}

Write-Host ''
& $NodeExe (Join-Path $PSScriptRoot 'muse-ctl.mjs') doctor
exit $LASTEXITCODE
