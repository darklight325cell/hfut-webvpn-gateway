param(
    [string]$Version = "",
    [switch]$UseLocalNode,
    [string]$NodeVersion = "22.14.0",
    [switch]$SkipInstaller,
    [switch]$IncludePortable
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

if (-not $Version) {
    $pkg = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $Version = [string]$pkg.version
}
if (-not $Version) {
    $Version = '0.4.0'
}

Write-Host "Building HFUT WebVPN Gateway v$Version ..."

$distDir = Join-Path $root 'dist'
$appDir = Join-Path $distDir 'app'
$runtimeDir = Join-Path $appDir 'runtime'
$uiOutDir = Join-Path $appDir 'ui'
$iconPath = Join-Path $distDir 'app.ico'

if (Test-Path -LiteralPath $appDir) {
    Remove-Item -LiteralPath $appDir -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
New-Item -ItemType Directory -Force -Path $uiOutDir | Out-Null

# 1. Generate multi-resolution icon
& (Join-Path $PSScriptRoot 'make-icon.ps1') -OutPath $iconPath

# 2. Copy gateway runtime files
$files = @(
    'gateway.mjs',
    'cas-login.mjs',
    'captcha-ocr.mjs',
    'captcha-prompt.ps1',
    'ui.mjs',
    'package.json',
    'LICENSE'
)
foreach ($f in $files) {
    Copy-Item -LiteralPath (Join-Path $root $f) -Destination (Join-Path $appDir $f) -Force
}
Copy-Item -LiteralPath (Join-Path $root 'ui\index.html') -Destination (Join-Path $uiOutDir 'index.html') -Force

# 3. Bundle single node.exe
$nodeDest = Join-Path $runtimeDir 'node.exe'
if ($UseLocalNode) {
    $localNode = (Get-Command node -ErrorAction Stop).Source
    Write-Host "Using local node.exe: $localNode"
    Copy-Item -LiteralPath $localNode -Destination $nodeDest -Force
} else {
    $zipName = "node-v$NodeVersion-win-x64.zip"
    $zipUrl = "https://nodejs.org/dist/v$NodeVersion/$zipName"
    $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("hfut-node-" + [System.Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
    try {
        $zipPath = Join-Path $tmpDir $zipName
        Write-Host "Downloading $zipUrl ..."
        Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
        try {
            $entry = $archive.Entries | Where-Object { $_.FullName -like '*/node.exe' } | Select-Object -First 1
            if ($null -eq $entry) {
                throw "node.exe not found inside $zipName"
            }
            [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $nodeDest, $true)
        } finally {
            $archive.Dispose()
        }
    } finally {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 4. Compile native C# 5 tray launcher via Windows built-in .NET Framework csc.exe
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) {
    throw "csc.exe not found at $csc"
}
$exeOut = Join-Path $appDir 'HFUT-WebVPN-Gateway.exe'
$csSrc = Join-Path $root 'launcher\TrayApp.cs'

Write-Host "Compiling native tray launcher..."
& $csc /nologo /target:winexe /optimize+ /utf8output `
    "/win32icon:$iconPath" `
    "/out:$exeOut" `
    /r:System.Windows.Forms.dll `
    /r:System.Drawing.dll `
    /r:System.Web.Extensions.dll `
    $csSrc
if ($LASTEXITCODE -ne 0) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}
Write-Host "Built: $exeOut"

# 5. Optional portable zip
if ($IncludePortable) {
    $portableZip = Join-Path $distDir 'HFUT-WebVPN-Gateway-win-x64-portable.zip'
    if (Test-Path -LiteralPath $portableZip) { Remove-Item -LiteralPath $portableZip -Force }
    Compress-Archive -Path (Join-Path $appDir '*') -DestinationPath $portableZip -CompressionLevel Optimal
    Write-Host "Built portable zip: $portableZip"
}

# 6. Build Inno Setup installer
if (-not $SkipInstaller) {
    $iscc = $null
    $cmd = Get-Command iscc -ErrorAction SilentlyContinue
    if ($cmd) {
        $iscc = $cmd.Source
    } elseif (Test-Path -LiteralPath 'C:\Program Files (x86)\Inno Setup 6\ISCC.exe') {
        $iscc = 'C:\Program Files (x86)\Inno Setup 6\ISCC.exe'
    } elseif (Test-Path -LiteralPath 'C:\Program Files\Inno Setup 6\ISCC.exe') {
        $iscc = 'C:\Program Files\Inno Setup 6\ISCC.exe'
    }
    if (-not $iscc) {
        throw "Inno Setup 6 (ISCC.exe) not found. Install Inno Setup 6 or pass -SkipInstaller."
    }
    $iss = Join-Path $root 'installer\setup.iss'
    Write-Host "Building installer with $iscc ..."
    & $iscc `
        "/DAppVersion=$Version" `
        "/DSourceDir=$appDir" `
        "/DIconFile=$iconPath" `
        "/DOutputDir=$distDir" `
        $iss
    if ($LASTEXITCODE -ne 0) {
        throw "ISCC.exe failed with exit code $LASTEXITCODE"
    }
    Write-Host "Built installer in $distDir"
}

Write-Host "Done."
