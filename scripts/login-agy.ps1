<#
.SYNOPSIS
Launch agy.exe interactively for one-time Antigravity OAuth sign-in (required for Goal 2).
Automatically inherits Windows System Proxy into HTTP_PROXY/HTTPS_PROXY when unset.
.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts\login-agy.ps1
#>
$ErrorActionPreference = 'Stop'
$AgyExe = Join-Path $env:USERPROFILE '.gemini\bin\agy.exe'

if (-not (Test-Path $AgyExe)) {
    $cmd = Get-Command agy -ErrorAction SilentlyContinue
    if ($cmd) {
        $AgyExe = $cmd.Source
    } else {
        throw "agy.exe not found at $AgyExe"
    }
}

function Normalize-ProxyUrl {
    param([string]$RawValue)
    if ([string]::IsNullOrWhiteSpace($RawValue)) { return $null }
    $v = $RawValue.Trim()
    if ($v -notmatch '^[a-zA-Z]+://') {
        $v = "http://$v"
    }
    return $v
}

$hasEnvProxy = (-not [string]::IsNullOrWhiteSpace($env:HTTPS_PROXY)) -or
               (-not [string]::IsNullOrWhiteSpace($env:https_proxy)) -or
               (-not [string]::IsNullOrWhiteSpace($env:HTTP_PROXY)) -or
               (-not [string]::IsNullOrWhiteSpace($env:http_proxy))

if (-not $hasEnvProxy) {
    $inetKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
    $reg = Get-ItemProperty -Path $inetKey -ErrorAction SilentlyContinue
    if ($reg -and ($reg.ProxyEnable -eq 1) -and (-not [string]::IsNullOrWhiteSpace([string]$reg.ProxyServer))) {
        $rawServer = ([string]$reg.ProxyServer).Trim()
        $httpRaw = $null
        $httpsRaw = $null

        if ($rawServer -match '=') {
            foreach ($part in ($rawServer -split ';')) {
                $kv = $part -split '=', 2
                if ($kv.Count -eq 2) {
                    $k = $kv[0].Trim().ToLowerInvariant()
                    $v = $kv[1].Trim()
                    if ($k -eq 'http') { $httpRaw = $v }
                    elseif ($k -eq 'https') { $httpsRaw = $v }
                }
            }
            if (-not $httpRaw -and $httpsRaw) { $httpRaw = $httpsRaw }
            if (-not $httpsRaw -and $httpRaw) { $httpsRaw = $httpRaw }
        } else {
            $httpRaw = $rawServer
            $httpsRaw = $rawServer
        }

        $httpUrl = Normalize-ProxyUrl $httpRaw
        $httpsUrl = Normalize-ProxyUrl $httpsRaw

        if ($httpUrl) { $env:HTTP_PROXY = $httpUrl }
        if ($httpsUrl) { $env:HTTPS_PROXY = $httpsUrl }

        if ([string]::IsNullOrWhiteSpace($env:NO_PROXY)) {
            $env:NO_PROXY = '127.0.0.1,localhost'
        } else {
            if ($env:NO_PROXY -notmatch '127\.0\.0\.1') { $env:NO_PROXY = "$env:NO_PROXY,127.0.0.1" }
            if ($env:NO_PROXY -notmatch 'localhost') { $env:NO_PROXY = "$env:NO_PROXY,localhost" }
        }

        Write-Host "[Proxy] Detected Windows System Proxy -> HTTP_PROXY=$env:HTTP_PROXY, HTTPS_PROXY=$env:HTTPS_PROXY, NO_PROXY=$env:NO_PROXY" -ForegroundColor Yellow
    }
}

Write-Host "Launching Antigravity CLI ($AgyExe)..." -ForegroundColor Cyan
Write-Host 'Complete the sign-in flow in the interactive CLI/browser, then exit (/exit or Ctrl+C).'
& $AgyExe
