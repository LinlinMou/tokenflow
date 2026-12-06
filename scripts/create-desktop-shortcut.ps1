#Requires -Version 5.1
<#
.SYNOPSIS
    Create (or refresh) the TokenFlow desktop shortcut.
.DESCRIPTION
    Generates a small brand icon and places "TokenFlow.lnk" on the current
    user's desktop. The shortcut runs launch.vbs, which starts the service only
    when it is not already running and then opens the dashboard.
#>

$ErrorActionPreference = 'Stop'

try {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
} catch {
    # ignore
}

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$Launcher = Join-Path $ProjectRoot 'launch.vbs'
$Desktop = [Environment]::GetFolderPath('Desktop')
$Assets = Join-Path $ProjectRoot 'assets'
$IconPath = Join-Path $Assets 'tokenflow.ico'

if (-not $Desktop) {
    throw 'Could not locate the current user desktop folder.'
}
if (-not (Test-Path -LiteralPath $Launcher -PathType Leaf)) {
    throw "Launcher not found: $Launcher"
}
if (-not (Test-Path -LiteralPath $Assets -PathType Container)) {
    New-Item -ItemType Directory -Path $Assets | Out-Null
}

# ---------------------------------------------------------------------------
# Draw a 256x256 PNG and wrap it in an ICO container (PNG-compressed icon).
# ---------------------------------------------------------------------------
Add-Type -AssemblyName System.Drawing

$size = 256
$bitmap = New-Object System.Drawing.Bitmap($size, $size)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$graphics.Clear([System.Drawing.Color]::Transparent)

$background = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 25, 26, 21))
$accent = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 200, 244, 63))

$shape = New-Object System.Drawing.Drawing2D.GraphicsPath
$radius = 50
$shape.AddArc(0, 0, $radius, $radius, 180, 90)
$shape.AddArc($size - $radius, 0, $radius, $radius, 270, 90)
$shape.AddArc($size - $radius, $size - $radius, $radius, $radius, 0, 90)
$shape.AddArc(0, $size - $radius, $radius, $radius, 90, 90)
$shape.CloseFigure()
$graphics.FillPath($background, $shape)

$graphics.FillRectangle($accent, 54, 78, 148, 22)
$graphics.FillRectangle($accent, 54, 113, 110, 22)
$graphics.FillRectangle($accent, 54, 148, 76, 22)
$graphics.FillEllipse($accent, 176, 148, 22, 22)

$tempPng = Join-Path ([System.IO.Path]::GetTempPath()) ('tokenflow-icon-' + [guid]::NewGuid().ToString('N') + '.png')
$bitmap.Save($tempPng, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = [System.IO.File]::ReadAllBytes($tempPng)
Remove-Item -LiteralPath $tempPng -Force -ErrorAction SilentlyContinue
$graphics.Dispose()
$bitmap.Dispose()
$background.Dispose()
$accent.Dispose()
$shape.Dispose()

$iconStream = New-Object System.IO.MemoryStream
$writer = New-Object System.IO.BinaryWriter($iconStream)
$writer.Write([UInt16]0)             # reserved
$writer.Write([UInt16]1)             # type: icon
$writer.Write([UInt16]1)             # image count
$writer.Write([Byte]0)               # width 256
$writer.Write([Byte]0)               # height 256
$writer.Write([Byte]0)               # palette
$writer.Write([Byte]0)               # reserved
$writer.Write([UInt16]1)             # color planes
$writer.Write([UInt16]32)            # bits per pixel
$writer.Write([UInt32]$pngBytes.Length)
$writer.Write([UInt32]22)            # offset
$writer.Write($pngBytes)
$writer.Flush()
[System.IO.File]::WriteAllBytes($IconPath, $iconStream.ToArray())
$writer.Dispose()
$iconStream.Dispose()

# ---------------------------------------------------------------------------
# Create the desktop shortcut.
# ---------------------------------------------------------------------------
$shortcutPath = Join-Path $Desktop 'TokenFlow.lnk'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $wscript
$shortcut.Arguments = '//B //Nologo "' + $Launcher + '"'
$shortcut.WorkingDirectory = $ProjectRoot
$shortcut.Description = 'Start TokenFlow proxy and dashboard'
$shortcut.IconLocation = $IconPath + ',0'
$shortcut.WindowStyle = 7
$shortcut.Save()

if (-not (Test-Path -LiteralPath $shortcutPath -PathType Leaf)) {
    throw "Shortcut was not created: $shortcutPath"
}

Write-Host ''
Write-Host '  TokenFlow desktop shortcut created' -ForegroundColor Green
Write-Host ('  Shortcut  {0}' -f $shortcutPath)
Write-Host ('  Icon      {0}' -f $IconPath)
Write-Host ('  Launcher  {0}' -f $Launcher)
Write-Host ''
