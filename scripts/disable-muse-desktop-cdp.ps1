param(
    [switch]$NoRestart
)

$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'))
    if ($NoRestart) { $argList += '-NoRestart' }
    $proc = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $argList -Wait -PassThru
    exit $proc.ExitCode
}

$regPath = 'HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
if (Test-Path -LiteralPath $regPath) {
    Remove-ItemProperty -Path $regPath -Name 'Muse.Root.exe' -ErrorAction SilentlyContinue
}

if (-not $NoRestart) {
    Stop-Process -Name 'Muse.Root' -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    Start-Process -FilePath 'explorer.exe' -ArgumentList 'shell:AppsFolder\Facebook.Muse_8xx8rvfyw5nnt!App'
}

$out = [ordered]@{
    ok = $true
    policyPath = $regPath
    removedValue = 'Muse.Root.exe'
    restarted = (-not $NoRestart)
}
Write-Output ($out | ConvertTo-Json -Compress)
