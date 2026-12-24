param(
    [int]$Port = 9229,
    [switch]$NoRestart
)

$ErrorActionPreference = 'Stop'
if ($Port -lt 1024 -or $Port -gt 65535) {
    throw "Invalid port: $Port (must be 1024..65535)"
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'), '-Port', $Port)
    if ($NoRestart) { $argList += '-NoRestart' }
    $proc = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $argList -Wait -PassThru
    exit $proc.ExitCode
}

$regPath = 'HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
New-Item -Path $regPath -Force | Out-Null
New-ItemProperty -Path $regPath -Name 'Muse.Root.exe' -Value "--remote-debugging-port=$Port" -PropertyType String -Force | Out-Null

$cdpOk = $false
if (-not $NoRestart) {
    Stop-Process -Name 'Muse.Root' -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    Start-Process -FilePath 'explorer.exe' -ArgumentList 'shell:AppsFolder\Facebook.Muse_8xx8rvfyw5nnt!App'
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt 12000) {
        try {
            $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$Port/json/version")
            $req.Method = 'GET'
            $req.Proxy = $null
            $req.Timeout = 1500
            $resp = $req.GetResponse()
            $resp.Dispose()
            $cdpOk = $true
            break
        } catch {
            Start-Sleep -Milliseconds 500
        }
    }
}

$out = [ordered]@{
    ok = $true
    policyPath = $regPath
    valueName = 'Muse.Root.exe'
    valueData = "--remote-debugging-port=$Port"
    restarted = (-not $NoRestart)
    cdpOnline = $cdpOk
}
Write-Output ($out | ConvertTo-Json -Compress)
