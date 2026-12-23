param(
    [string]$OutPath = "dist\app.ico"
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$outDir = Split-Path -Parent $OutPath
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
}

function New-IconPngBytes([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.Clear([System.Drawing.Color]::Transparent)

    $pad = [Math]::Max(1, [int]([Math]::Round($size * 0.06)))
    $rectSize = $size - ($pad * 2)
    $radius = [Math]::Max(2, [int]([Math]::Round($size * 0.22)))

    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $radius * 2
    $x = $pad
    $y = $pad
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $rectSize - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $rectSize - $d, $y + $rectSize - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $rectSize - $d, $d, $d, 90, 90)
    $path.CloseFigure()

    $x2 = [int]($x + $rectSize)
    $y2 = [int]($y + $rectSize)
    $p1 = New-Object System.Drawing.Point($x, $y)
    $p2 = New-Object System.Drawing.Point($x2, $y2)
    $c1 = [System.Drawing.Color]::FromArgb(255, 22, 104, 220)
    $c2 = [System.Drawing.Color]::FromArgb(255, 11, 74, 168)
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($p1, $p2, $c1, $c2)
    $g.FillPath($bgBrush, $path)

    # Crisp geometric H lettermark
    $white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
    $barW = [Math]::Max(2, [float]($size * 0.135))
    $leftX = [float]($size * 0.255)
    $rightX = [float]($size * 0.610)
    $topY = [float]($size * 0.245)
    $barH = [float]($size * 0.510)
    $midY = [float]($size * 0.438)
    $midH = [Math]::Max(2, [float]($size * 0.125))

    $g.FillRectangle($white, $leftX, $topY, $barW, $barH)
    $g.FillRectangle($white, $rightX, $topY, $barW, $barH)
    $g.FillRectangle($white, $leftX, $midY, ($rightX - $leftX + $barW), $midH)

    # Small cyan gateway status dot on top-right corner for larger sizes
    if ($size -ge 32) {
        $dotSize = [float]($size * 0.17)
        $dotX = [float]($size * 0.72)
        $dotY = [float]($size * 0.11)
        $ringX = [float]($dotX - 1)
        $ringY = [float]($dotY - 1)
        $ringSize = [float]($dotSize + 2)
        $ringBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 22, 104, 220))
        $dotBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 52, 211, 153))
        $g.FillEllipse($ringBrush, $ringX, $ringY, $ringSize, $ringSize)
        $g.FillEllipse($dotBrush, $dotX, $dotY, $dotSize, $dotSize)
        $ringBrush.Dispose()
        $dotBrush.Dispose()
    }

    $white.Dispose()
    $bgBrush.Dispose()
    $path.Dispose()
    $g.Dispose()

    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    $bytes = $ms.ToArray()
    $ms.Dispose()
    return ,$bytes
}

$sizes = @(16, 32, 48, 256)
$entries = @()
foreach ($s in $sizes) {
    $entries += ,@($s, (New-IconPngBytes $s))
}

$fs = [System.IO.File]::Open($OutPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
$bw = New-Object System.IO.BinaryWriter($fs)
try {
    # ICONDIR header
    $bw.Write([UInt16]0)             # reserved
    $bw.Write([UInt16]1)             # type = ICO
    $bw.Write([UInt16]$entries.Count)

    $offset = 6 + (16 * $entries.Count)
    foreach ($entry in $entries) {
        $s = [int]$entry[0]
        $png = [byte[]]$entry[1]
        $dim = if ($s -ge 256) { [byte]0 } else { [byte]$s }
        $bw.Write($dim)              # width
        $bw.Write($dim)              # height
        $bw.Write([byte]0)           # color count
        $bw.Write([byte]0)           # reserved
        $bw.Write([UInt16]1)         # planes
        $bw.Write([UInt16]32)        # bit count
        $bw.Write([UInt32]$png.Length)
        $bw.Write([UInt32]$offset)
        $offset += $png.Length
    }
    foreach ($entry in $entries) {
        $bw.Write([byte[]]$entry[1])
    }
} finally {
    $bw.Close()
    $fs.Close()
}
Write-Host "Generated icon: $OutPath"
