<#
.SYNOPSIS
Install the complete v2.0 muse-bridge plugin into %USERPROFILE%\.gemini\config\plugins\muse-bridge\
and automatically bind Node.js and project paths to the current machine (UTF-8 without BOM).
.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts\install-plugin.ps1
powershell -ExecutionPolicy Bypass -File scripts\install-plugin.ps1 -SkipValidate
#>
param(
    [switch]$SkipValidate
)

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
$SrcDir = Join-Path $RootDir 'plugin'
$DestDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\muse-bridge'
$AgyExe = Join-Path $env:USERPROFILE '.gemini\bin\agy.exe'

# Auto-detect node.exe on current PC
$NodeExe = $null
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if ($nodeCmd -and $nodeCmd.Source) {
    $NodeExe = $nodeCmd.Source
} elseif (Test-Path 'C:\Program Files\nodejs\node.exe') {
    $NodeExe = 'C:\Program Files\nodejs\node.exe'
} elseif (Test-Path (Join-Path $env:ProgramFiles 'nodejs\node.exe')) {
    $NodeExe = Join-Path $env:ProgramFiles 'nodejs\node.exe'
} else {
    throw 'Node.js (node.exe) not found. Please install Node.js >= 22 LTS first (e.g. winget install OpenJS.NodeJS.LTS).'
}

if (-not (Test-Path $SrcDir)) {
    throw "Source plugin directory not found: $SrcDir"
}

if (-not (Test-Path $DestDir)) {
    New-Item -ItemType Directory -Path $DestDir -Force | Out-Null
}

# Copy recursively preserving exact file bytes (UTF-8 without BOM)
Copy-Item -Path (Join-Path $SrcDir '*') -Destination $DestDir -Recurse -Force

# Dynamically bind current PC's node.exe and mcp-stdio.mjs paths (UTF-8 WITHOUT BOM!)
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$McpStdioPath = Join-Path $RootDir 'mcp\mcp-stdio.mjs'
$McpConfigDest = Join-Path $DestDir 'mcp_config.json'
$mcpObj = [ordered]@{
    mcpServers = [ordered]@{
        'muse-bridge' = [ordered]@{
            command = $NodeExe
            args = @($McpStdioPath)
            env = [ordered]@{
                MUSE_BRIDGE_URL = 'http://127.0.0.1:18790'
            }
        }
    }
}
[System.IO.File]::WriteAllText($McpConfigDest, ($mcpObj | ConvertTo-Json -Depth 6), $utf8NoBom)

$SidecarDest = Join-Path $DestDir 'sidecars\desktop_relay\sidecar.json'
$sidecarObj = [ordered]@{
    command = $NodeExe
    args = @('relay.mjs')
    restart_policy = 'always'
    display_name = 'Muse Desktop Relay'
    description = 'Connects Antigravity Desktop ConversationService to the local Muse Bridge Daemon so remote Muse tasks create visible conversations in Antigravity Desktop.'
}
[System.IO.File]::WriteAllText($SidecarDest, ($sidecarObj | ConvertTo-Json -Depth 4), $utf8NoBom)

$Expected = @(
    (Join-Path $DestDir 'plugin.json'),
    (Join-Path $DestDir 'mcp_config.json'),
    (Join-Path $DestDir 'assets\logo.svg'),
    (Join-Path $DestDir 'agents\muse.md'),
    (Join-Path $DestDir 'rules\AGENTS.md'),
    (Join-Path $DestDir 'skills\muse-loop\SKILL.md'),
    (Join-Path $DestDir 'sidecars\desktop_relay\sidecar.json'),
    (Join-Path $DestDir 'sidecars\desktop_relay\relay.mjs'),
    (Join-Path $DestDir 'sidecars\desktop_relay\transcript-reader.mjs')
)

$missing = @()
foreach ($f in $Expected) {
    if (-not (Test-Path $f)) { $missing += $f }
}

if ($missing.Count -gt 0) {
    throw "Plugin verification failed; missing: $($missing -join ', ')"
}

Write-Host "[OK] Installed v2.0 muse-bridge plugin to $DestDir ($($Expected.Count) files verified)" -ForegroundColor Green
Write-Host "     Node.js  : $NodeExe"
Write-Host "     MCP Entry: $McpStdioPath"

if (-not $SkipValidate) {
    if (Test-Path $AgyExe) {
        Write-Host ''
        Write-Host "Running strict plugin validation via $AgyExe..." -ForegroundColor Cyan
        & $AgyExe plugin validate $DestDir --strict
        if ($LASTEXITCODE -ne 0) {
            throw "agy.exe plugin validate --strict failed with exit code $LASTEXITCODE"
        }
        Write-Host '[OK] agy.exe plugin validate --strict passed.' -ForegroundColor Green
    } else {
        Write-Host "[WARN] agy.exe not found at $AgyExe; skipped strict validation (Antigravity Desktop will still load the plugin directly)." -ForegroundColor Yellow
    }
}
