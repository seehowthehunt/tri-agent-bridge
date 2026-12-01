// Native Windows folder picker using isolated PowerShell STA process.
// Uses modern Vista IFileOpenDialog (FOS_PICKFOLDERS) when available, with graceful fallback to WinForms FolderBrowserDialog.
// Passes initial path strictly via environment variable to eliminate command-injection surface.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveKernelWindowsDirectory } from './acl.mjs';

const POWERSHELL_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()

$initial = $env:TBPM_PICKER_INITIAL
$title = $env:TBPM_PICKER_TITLE
if ([string]::IsNullOrWhiteSpace($title)) { $title = 'Select Project Directory' }

$selected = $null

try {
  $code = @"
using System;
using System.Runtime.InteropServices;

public static class VistaFolderPicker {
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    private class FileOpenDialog {}

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileOpenDialog {
        [PreserveSig] int Show(IntPtr parent);
        void SetFileTypes();
        void SetFileTypeIndex(uint iFileType);
        void GetFileTypeIndex(out uint piFileType);
        void Advise();
        void Unadvise();
        void SetOptions(uint fos);
        void GetOptions(out uint pfos);
        void SetDefaultFolder(IShellItem psi);
        void SetFolder(IShellItem psi);
        void GetFolder(out IShellItem ppsi);
        void GetCurrentSelection(out IShellItem ppsi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        void GetResult(out IShellItem ppsi);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem {
        void BindToHandler();
        void GetParent();
        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    private static extern void SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);

    public static string Pick(string title, string initialDir) {
        var dialog = (IFileOpenDialog)new FileOpenDialog();
        uint options;
        dialog.GetOptions(out options);
        // FOS_PICKFOLDERS (0x20) | FOS_FORCEFILESYSTEM (0x40) | FOS_PATHMUSTEXIST (0x800)
        dialog.SetOptions(options | 0x20u | 0x40u | 0x800u);
        if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);
        if (!string.IsNullOrEmpty(initialDir)) {
            try {
                Guid iid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
                IShellItem item;
                SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref iid, out item);
                dialog.SetFolder(item);
            } catch {}
        }
        int hr = dialog.Show(IntPtr.Zero);
        if (hr != 0) return null;
        IShellItem result;
        dialog.GetResult(out result);
        string path;
        result.GetDisplayName(0x80058000u, out path);
        return path;
    }
}
"@
  Add-Type -TypeDefinition $code -Language CSharp -ErrorAction Stop
  $selected = [VistaFolderPicker]::Pick($title, $initial)
} catch {
  $form = New-Object System.Windows.Forms.Form
  $form.TopMost = $true
  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
  $dlg.Description = $title
  $dlg.ShowNewFolderButton = $false
  if (-not [string]::IsNullOrWhiteSpace($initial) -and (Test-Path -LiteralPath $initial)) {
    $dlg.SelectedPath = $initial
  }
  if ($dlg.ShowDialog($form) -eq [System.Windows.Forms.DialogResult]::OK) {
    $selected = $dlg.SelectedPath
  }
  $dlg.Dispose()
  $form.Dispose()
}

if (-not [string]::IsNullOrWhiteSpace($selected)) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  [Console]::WriteLine($selected)
}
`.trim();

export function pickNativeFolder({ initialPath = '', title = '选择项目目录' } = {}) {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Native Windows folder picker is only available on Windows'));
  }

  let safeInitial = '';
  if (typeof initialPath === 'string' && initialPath.trim() && path.isAbsolute(initialPath)) {
    try {
      const resolved = fs.realpathSync.native(initialPath);
      if (fs.statSync(resolved).isDirectory()) safeInitial = resolved;
    } catch {
      safeInitial = '';
    }
  }

  const winDir = resolveKernelWindowsDirectory();
  const psExe = winDir
    ? path.join(winDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';

  return new Promise((resolve, reject) => {
    const child = spawn(
      psExe,
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', POWERSHELL_SCRIPT],
      {
        env: {
          ...process.env,
          TBPM_PICKER_INITIAL: safeInitial,
          TBPM_PICKER_TITLE: String(title || '选择项目目录').slice(0, 120),
        },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error('Folder picker timed out'));
    }, 180_000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr.trim() || `Folder picker exited with code ${code}`));
        return;
      }
      const picked = stdout.trim();
      resolve(picked ? { cancelled: false, path: picked } : { cancelled: true, path: null });
    });
  });
}
