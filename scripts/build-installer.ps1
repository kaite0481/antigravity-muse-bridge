param(
    [string]$OutputDir = '',
    [string]$Version = '',
    [switch]$SkipSelfTest
)

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($OutputDir)) {
    $OutputDir = Join-Path $RootDir 'github-release\artifacts'
} elseif (-not [System.IO.Path]::IsPathRooted($OutputDir)) {
    $OutputDir = Join-Path $RootDir $OutputDir
}

$PkgPath = Join-Path $RootDir 'package.json'
if (-not (Test-Path -LiteralPath $PkgPath)) {
    throw "package.json not found at $PkgPath"
}
$Pkg = Get-Content -LiteralPath $PkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace($Version)) {
    $Version = [string]$Pkg.version
}

$CscExe = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $CscExe)) {
    throw "64-bit .NET Framework C# compiler not found at $CscExe"
}

$CsSource = Join-Path $RootDir 'installer\MuseBridgeInstaller.cs'
$ManifestPath = Join-Path $RootDir 'installer\installer.manifest'
$LogoPng = Join-Path $RootDir 'assets\logo.png'
foreach ($req in @($CsSource, $ManifestPath, $LogoPng)) {
    if (-not (Test-Path -LiteralPath $req)) {
        throw "Required installer build input missing: $req"
    }
}

$WsPkg = Join-Path $RootDir 'node_modules\ws\package.json'
$SidebarHtml = Join-Path $RootDir 'ui\dist\sidebar.html'
if (-not (Test-Path -LiteralPath $WsPkg)) {
    throw "node_modules\ws\package.json missing. Run 'npm.cmd install' first."
}
if (-not (Test-Path -LiteralPath $SidebarHtml)) {
    throw "ui\dist\sidebar.html missing. Run 'node ui/build.mjs' first."
}

New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
$TempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("muse-installer-build-" + [Guid]::NewGuid().ToString('N'))
$StageDir = Join-Path $TempRoot 'payload'
$PayloadZip = Join-Path $TempRoot 'MuseBridgePayload.zip'
$IconPath = Join-Path $TempRoot 'app.ico'
$OutExe = Join-Path $OutputDir 'antigravity-muse-bridge-installer.exe'

function New-MultiSizeIconFromPng {
    param(
        [string]$SourcePng,
        [string]$DestIco
    )
    Add-Type -AssemblyName System.Drawing
    $sizes = @(16, 32, 48, 256)
    $pngBlobs = New-Object System.Collections.Generic.List[byte[]]
    $srcImg = [System.Drawing.Image]::FromFile($SourcePng)
    try {
        foreach ($sz in $sizes) {
            $bmp = New-Object System.Drawing.Bitmap($sz, $sz)
            $g = [System.Drawing.Graphics]::FromImage($bmp)
            try {
                $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
                $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
                $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
                $g.Clear([System.Drawing.Color]::Transparent)
                $g.DrawImage($srcImg, 0, 0, $sz, $sz)
            } finally {
                $g.Dispose()
            }
            $ms = New-Object System.IO.MemoryStream
            try {
                $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
                $pngBlobs.Add($ms.ToArray())
            } finally {
                $ms.Dispose()
                $bmp.Dispose()
            }
        }
    } finally {
        $srcImg.Dispose()
    }

    $fs = [System.IO.File]::Create($DestIco)
    $bw = New-Object System.IO.BinaryWriter($fs)
    try {
        $bw.Write([uint16]0)
        $bw.Write([uint16]1)
        $bw.Write([uint16]$sizes.Count)
        $offset = 6 + (16 * $sizes.Count)
        for ($i = 0; $i -lt $sizes.Count; $i++) {
            $sz = $sizes[$i]
            $blob = $pngBlobs[$i]
            $wByte = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
            $hByte = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
            $bw.Write($wByte)
            $bw.Write($hByte)
            $bw.Write([byte]0)
            $bw.Write([byte]0)
            $bw.Write([uint16]1)
            $bw.Write([uint16]32)
            $bw.Write([uint32]$blob.Length)
            $bw.Write([uint32]$offset)
            $offset += $blob.Length
        }
        foreach ($blob in $pngBlobs) {
            $bw.Write($blob)
        }
    } finally {
        $bw.Dispose()
        $fs.Dispose()
    }
}

try {
    New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

    Write-Host "[1/4] Generating multi-size ICO from assets\logo.png..." -ForegroundColor Cyan
    New-MultiSizeIconFromPng -SourcePng $LogoPng -DestIco $IconPath

    Write-Host "[2/4] Staging clean payload (version $Version)..." -ForegroundColor Cyan
    $CopyDirs = @('daemon', 'dashboard', 'executor', 'extension', 'mcp', 'plugin', 'scripts', 'shared', 'assets')
    foreach ($d in $CopyDirs) {
        $src = Join-Path $RootDir $d
        if (Test-Path -LiteralPath $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $StageDir $d) -Recurse -Force
        }
    }

    $UiDistSrc = Join-Path $RootDir 'ui\dist'
    $UiDistDst = Join-Path $StageDir 'ui\dist'
    New-Item -ItemType Directory -Path $UiDistDst -Force | Out-Null
    Copy-Item -Path (Join-Path $UiDistSrc '*') -Destination $UiDistDst -Recurse -Force

    $WsDstParent = Join-Path $StageDir 'node_modules'
    New-Item -ItemType Directory -Path $WsDstParent -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $RootDir 'node_modules\ws') -Destination (Join-Path $WsDstParent 'ws') -Recurse -Force

    $CopyFiles = @('package.json', 'package-lock.json', 'LICENSE', 'README.md', 'CHANGELOG.md', 'DELIVERABLES_MANIFEST.md', 'AI_DEPLOY_PROMPT.md')
    foreach ($f in $CopyFiles) {
        $src = Join-Path $RootDir $f
        if (Test-Path -LiteralPath $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $StageDir $f) -Force
        }
    }
    foreach ($bat in (Get-ChildItem -LiteralPath $RootDir -Filter '*.bat' -File)) {
        Copy-Item -LiteralPath $bat.FullName -Destination (Join-Path $StageDir $bat.Name) -Force
    }

    # Strictly scrub secrets, runtime files, and nested archives from staging
    $ScrubExact = @(
        (Join-Path $StageDir 'extension\local-pair.json'),
        (Join-Path $StageDir 'token')
    )
    foreach ($p in $ScrubExact) {
        if (Test-Path -LiteralPath $p) {
            Remove-Item -LiteralPath $p -Force
        }
    }
    Get-ChildItem -LiteralPath $StageDir -Recurse -Force -File | Where-Object {
        $_.Name -eq 'local-pair.json' -or
        $_.Name -eq 'token' -or
        $_.Name -eq '.env' -or
        $_.Name -like '.env.*' -or
        $_.Extension -in @('.log', '.pid', '.exe', '.zip')
    } | Remove-Item -Force

    if (Test-Path -LiteralPath (Join-Path $StageDir 'extension\local-pair.json')) {
        throw "Security check failed: extension\local-pair.json remained in staging!"
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::CreateFromDirectory($StageDir, $PayloadZip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
    $zipSize = [Math]::Round((Get-Item -LiteralPath $PayloadZip).Length / 1KB, 1)
    Write-Host "      Payload ZIP ready: $zipSize KiB"

    Write-Host "[3/4] Compiling standalone x64 WinExe via csc.exe..." -ForegroundColor Cyan
    if (Test-Path -LiteralPath $OutExe) {
        Remove-Item -LiteralPath $OutExe -Force
    }
    $cscArgs = @(
        '/nologo',
        '/target:winexe',
        '/platform:x64',
        '/optimize+',
        '/utf8output',
        "/win32icon:$IconPath",
        "/win32manifest:$ManifestPath",
        "/resource:$PayloadZip,MuseBridgePayload.zip",
        "/resource:$LogoPng,MuseBridgeLogo.png",
        '/r:System.dll',
        '/r:System.Core.dll',
        '/r:System.Drawing.dll',
        '/r:System.Windows.Forms.dll',
        '/r:System.IO.Compression.dll',
        '/r:System.IO.Compression.FileSystem.dll',
        '/r:System.Management.dll',
        '/r:System.Web.Extensions.dll',
        "/out:$OutExe",
        $CsSource
    )
    & $CscExe @cscArgs
    if ($LASTEXITCODE -ne 0) {
        throw "csc.exe compilation failed with exit code $LASTEXITCODE"
    }
    $exeBytes = (Get-Item -LiteralPath $OutExe).Length
    $exeSha = (Get-FileHash -LiteralPath $OutExe -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host ("[OK] Built {0} ({1} KiB, sha256={2})" -f $OutExe, [Math]::Round($exeBytes / 1KB, 1), $exeSha) -ForegroundColor Green

    if (-not $SkipSelfTest) {
        Write-Host "[4/4] Running installer self-tests (--version, --status, --self-test-gui)..." -ForegroundColor Cyan
        $vLog = Join-Path $TempRoot 'ver.log'
        $sLog = Join-Path $TempRoot 'status.log'
        $gLog = Join-Path $TempRoot 'gui.log'

        $p1 = Start-Process -FilePath $OutExe -ArgumentList @('--version', '--log-file', $vLog) -Wait -PassThru -NoNewWindow
        if ($p1.ExitCode -ne 0) { throw "--version failed with exit code $($p1.ExitCode)" }
        $verOut = (Get-Content -LiteralPath $vLog -Raw -Encoding UTF8).Trim()
        Write-Host "      --version       : $verOut"

        $p2 = Start-Process -FilePath $OutExe -ArgumentList @('--status', '--log-file', $sLog) -Wait -PassThru -NoNewWindow
        if ($p2.ExitCode -ne 0) { throw "--status failed with exit code $($p2.ExitCode)" }
        $statusOut = (Get-Content -LiteralPath $sLog -Raw -Encoding UTF8).Trim()
        Write-Host "      --status        : $statusOut"

        $p3 = Start-Process -FilePath $OutExe -ArgumentList @('--self-test-gui', '--log-file', $gLog) -Wait -PassThru -NoNewWindow
        if ($p3.ExitCode -ne 0) {
            $gErr = if (Test-Path -LiteralPath $gLog) { Get-Content -LiteralPath $gLog -Raw -Encoding UTF8 } else { '' }
            throw "--self-test-gui failed with exit code $($p3.ExitCode): $gErr"
        }
        $guiOut = (Get-Content -LiteralPath $gLog -Raw -Encoding UTF8).Trim()
        Write-Host "      --self-test-gui : $guiOut"
    }
} finally {
    if (Test-Path -LiteralPath $TempRoot) {
        Remove-Item -LiteralPath $TempRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
