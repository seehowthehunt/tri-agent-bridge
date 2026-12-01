#!/usr/bin/env node
// Zero-dependency build script that compiles launcher/TriBridgePolicyManager.cs into
// TriBridgePolicyManager.exe (~15 KB native WinForms GUI + System Tray launcher)
// using Windows' built-in .NET Framework 4.x C# compiler (csc.exe).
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
const outExe = path.join(rootDir, 'TriBridgePolicyManager.exe');

// Generate a crisp 32x32 blue TB badge .ico file using built-in Windows PowerShell + System.Drawing
const psExe = path.join(winDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const iconScript = `
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap(48, 48)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$rect = New-Object System.Drawing.Rectangle(0, 0, 48, 48)
$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, [System.Drawing.Color]::FromArgb(37, 99, 235), [System.Drawing.Color]::FromArgb(14, 165, 233), 45.0)
$g.FillRectangle($brush, 2, 2, 44, 44)
$pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(186, 230, 253), 2.0)
$g.DrawRectangle($pen, 2, 2, 43, 43)
$font = New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$sf = New-Object System.Drawing.StringFormat
$sf.Alignment = [System.Drawing.StringAlignment]::Center
$sf.LineAlignment = [System.Drawing.StringAlignment]::Center
$g.DrawString('TB', $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF(0, 2, 48, 46)), $sf)
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$png = $ms.ToArray()
$fs = [System.IO.File]::Open($env:TBPM_ICO_OUT, [System.IO.FileMode]::Create)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]1)
$bw.Write([Byte]48)
$bw.Write([Byte]48)
$bw.Write([Byte]0)
$bw.Write([Byte]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]32)
$bw.Write([UInt32]$png.Length)
$bw.Write([UInt32]22)
$bw.Write($png)
$bw.Close()
$fs.Close()
$g.Dispose()
$bmp.Dispose()
`.trim();

execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', iconScript], {
  env: { ...process.env, TBPM_ICO_OUT: icoFile },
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
