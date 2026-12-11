#!/usr/bin/env node
// Zero-dependency build script that compiles launcher/TriBridgePolicyManager.cs into
// TriBridgePolicyManager.exe (~16 KB native WinForms GUI + lightweight System Tray launcher)
// using Windows' built-in .NET Framework 4.x C# compiler (csc.exe), and renders a crisp
// multi-size (16/32/48/256px) transparent-rounded-squircle app icon matching ui/icon.svg.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveKernelWindowsDirectory } from '../lib/acl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

if (process.platform !== 'win32') {
  console.error('build-exe.mjs only runs on Windows.');
  process.exit(1);
}

const winDir = resolveKernelWindowsDirectory() || 'C:\\Windows';
const cscPath = path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
if (!fs.existsSync(cscPath)) {
  console.error(`C# compiler not found at: ${cscPath}`);
  process.exit(1);
}

const csFile = path.join(rootDir, 'launcher', 'TriBridgePolicyManager.cs');
const icoFile = path.join(rootDir, 'launcher', 'app.ico');
const uiFaviconFile = path.join(rootDir, 'ui', 'favicon.ico');
const outExe = path.join(rootDir, 'TriBridgePolicyManager.exe');

// Render a 512x512 supersampled tri-node luminous bridge icon (matching ui/icon.svg)
// and pack 16x16, 32x32, 48x48, and 256x256 PNG frames into a crisp multi-size .ico.
const psExe = path.join(winDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const iconScript = `
Add-Type -AssemblyName System.Drawing

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $d = $r * 2
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

$S = 512
$master = New-Object System.Drawing.Bitmap($S, $S, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($master)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.Clear([System.Drawing.Color]::Transparent)

# Squircle base gradient (#1E293B -> #090D16)
$bgPath = New-RoundedRectPath 20 20 472 472 112
$bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
  (New-Object System.Drawing.PointF(48, 32)),
  (New-Object System.Drawing.PointF(464, 480)),
  [System.Drawing.Color]::FromArgb(255, 30, 41, 59),
  [System.Drawing.Color]::FromArgb(255, 9, 13, 22)
)
$g.FillPath($bgBrush, $bgPath)

# Luminous outer rim (#38BDF8 -> #34D399)
$rimPath = New-RoundedRectPath 26 26 460 460 106
$rimBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
  (New-Object System.Drawing.PointF(40, 40)),
  (New-Object System.Drawing.PointF(472, 472)),
  [System.Drawing.Color]::FromArgb(150, 56, 189, 248),
  [System.Drawing.Color]::FromArgb(145, 52, 211, 153)
)
$rimPen = New-Object System.Drawing.Pen($rimBrush, 12)
$g.DrawPath($rimPen, $rimPath)

# Subtle central security shield
$shieldPath = New-Object System.Drawing.Drawing2D.GraphicsPath
$shieldPath.AddLine(256, 124, 364, 168)
$shieldPath.AddLine(364, 168, 364, 256)
$shieldPath.AddBezier(364, 256, 364, 324, 318, 374, 256, 400)
$shieldPath.AddBezier(256, 400, 194, 374, 148, 324, 148, 256)
$shieldPath.AddLine(148, 256, 148, 168)
$shieldPath.CloseFigure()
$shieldBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
  (New-Object System.Drawing.PointF(256, 124)),
  (New-Object System.Drawing.PointF(256, 400)),
  [System.Drawing.Color]::FromArgb(46, 56, 189, 248),
  [System.Drawing.Color]::FromArgb(18, 129, 140, 248)
)
$g.FillPath($shieldBrush, $shieldPath)
$shieldPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(85, 100, 116, 139), 6)
$g.DrawPath($shieldPen, $shieldPath)

# Three glowing triangle bridge lines
function Draw-GradEdge([float]$x1, [float]$y1, [float]$x2, [float]$y2, $c1, $c2) {
  $eb = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.PointF($x1, $y1)),
    (New-Object System.Drawing.PointF($x2, $y2)),
    $c1, $c2
  )
  $ep = New-Object System.Drawing.Pen($eb, 30)
  $ep.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $ep.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawLine($ep, $x1, $y1, $x2, $y2)
  $ep.Dispose(); $eb.Dispose()
}

$cyan = [System.Drawing.Color]::FromArgb(255, 56, 189, 248)
$violet = [System.Drawing.Color]::FromArgb(255, 167, 139, 250)
$emerald = [System.Drawing.Color]::FromArgb(255, 52, 211, 153)
Draw-GradEdge 256 148 148 344 $cyan $violet
Draw-GradEdge 256 148 364 344 $cyan $emerald
Draw-GradEdge 148 344 364 344 $violet $emerald

# Center hub dot
$hubFill = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 15, 23, 42))
$hubPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(245, 226, 232, 240), 9)
$g.FillEllipse($hubFill, 234, 254, 44, 44)
$g.DrawEllipse($hubPen, 234, 254, 44, 44)

# Three crisp nodes
function Draw-Node([float]$cx, [float]$cy, $ringColor, $coreColor) {
  $outerR = 54
  $coreR = 19
  $fill = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 15, 23, 42))
  $pen = New-Object System.Drawing.Pen($ringColor, 22)
  $core = New-Object System.Drawing.SolidBrush($coreColor)
  $g.FillEllipse($fill, $cx - $outerR, $cy - $outerR, $outerR * 2, $outerR * 2)
  $g.DrawEllipse($pen, $cx - $outerR, $cy - $outerR, $outerR * 2, $outerR * 2)
  $g.FillEllipse($core, $cx - $coreR, $cy - $coreR, $coreR * 2, $coreR * 2)
  $fill.Dispose(); $pen.Dispose(); $core.Dispose()
}

Draw-Node 256 148 $cyan ([System.Drawing.Color]::FromArgb(255, 224, 242, 254))
Draw-Node 148 344 $violet ([System.Drawing.Color]::FromArgb(255, 243, 232, 255))
Draw-Node 364 344 $emerald ([System.Drawing.Color]::FromArgb(255, 209, 250, 229))

# Downsample to 16, 32, 48, 256 PNG frames and pack into a multi-size ICO
$sizes = @(16, 32, 48, 256)
$frames = @()
foreach ($sz in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap($sz, $sz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $sg = [System.Drawing.Graphics]::FromImage($bmp)
  $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $sg.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $sg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $sg.Clear([System.Drawing.Color]::Transparent)
  $sg.DrawImage($master, 0, 0, $sz, $sz)
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $frames += ,@($sz, $ms.ToArray())
  $ms.Dispose(); $sg.Dispose(); $bmp.Dispose()
}

$icoBytes = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($icoBytes)
$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]$frames.Count)
$offset = 6 + (16 * $frames.Count)
foreach ($f in $frames) {
  $sz = [int]$f[0]
  $bytes = [byte[]]$f[1]
  $bw.Write([Byte]($(if ($sz -ge 256) { 0 } else { $sz })))
  $bw.Write([Byte]($(if ($sz -ge 256) { 0 } else { $sz })))
  $bw.Write([Byte]0)
  $bw.Write([Byte]0)
  $bw.Write([UInt16]1)
  $bw.Write([UInt16]32)
  $bw.Write([UInt32]$bytes.Length)
  $bw.Write([UInt32]$offset)
  $offset += $bytes.Length
}
foreach ($f in $frames) {
  $bw.Write([byte[]]$f[1])
}
$bw.Flush()
$all = $icoBytes.ToArray()
[System.IO.File]::WriteAllBytes($env:TBPM_ICO_OUT, $all)
[System.IO.File]::WriteAllBytes($env:TBPM_UI_FAVICON_OUT, $all)

$bw.Dispose(); $icoBytes.Dispose()
$g.Dispose(); $master.Dispose()
`.trim();

execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', iconScript], {
  env: { ...process.env, TBPM_ICO_OUT: icoFile, TBPM_UI_FAVICON_OUT: uiFaviconFile },
  windowsHide: true,
  stdio: 'inherit',
});

execFileSync(
  cscPath,
  [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    `/win32icon:${icoFile}`,
    `/out:${outExe}`,
    '/r:System.Windows.Forms.dll',
    '/r:System.Drawing.dll',
    csFile,
  ],
  {
    windowsHide: true,
    stdio: 'inherit',
  },
);

const stat = fs.statSync(outExe);
console.log(`Built ${outExe} (${(stat.size / 1024).toFixed(1)} KB)`);
