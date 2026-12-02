<#
.SYNOPSIS
Disable Windows logon autostart and stop the Antigravity <-> Muse Bridge Daemon.
.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart.ps1
#>
$ErrorActionPreference = 'SilentlyContinue'
$StartupDir = [Environment]::GetFolderPath('Startup')
$ShortcutPath = Join-Path $StartupDir 'AntigravityMuseBridge.lnk'
$StopScript = Join-Path $PSScriptRoot 'stop-daemon.ps1'

if (Test-Path $ShortcutPath) {
    Remove-Item $ShortcutPath -Force -ErrorAction SilentlyContinue
    Write-Host "[OK] Removed logon autostart shortcut: $ShortcutPath"
} else {
    Write-Host "[INFO] Autostart shortcut not found."
}

if (Test-Path $StopScript) {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $StopScript
}
