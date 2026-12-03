// Native Windows TopMost GUI confirmation dialog for AI/CLI policy changes.
//
// SECURITY INVARIANT:
// - There is NO silent/auto-approve flag. Every CLI policy write requires an explicit human click
//   on the "允许并生效" button inside a native WinForms TopMost dialog.
// - Default Accept/Cancel focus is strictly on "拒绝" so accidental Enter/Esc/X NEVER approves.
// - Checks current Win32 thread desktop via GetThreadDesktop + GetUserObjectInformationW: if running
//   inside an isolated hidden desktop (e.g. Antigravity's `exebox-*`), fails fast in <100ms instead
//   of hanging invisibly until timeout.
// - Explicitly restores visibility/TopMost via ShowWindow + SetWindowPos so Windows' SW_HIDE
//   inheritance from `windowsHide: true` never hides the confirmation dialog on interactive desktops.
// - All display payload is passed via UTF-8 Base64 environment variable (zero command injection).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { resolveKernelWindowsDirectory } from './acl.mjs';

const POWERSHELL_CONFIRM_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$nativeCode = @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class TbpmWin32 {
    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetThreadDesktop(uint dwThreadId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    public static string GetCurrentDesktopName() {
        IntPtr hDesk = GetThreadDesktop(GetCurrentThreadId());
        if (hDesk == IntPtr.Zero) return "";
        uint needed = 0;
        var sb = new StringBuilder(256);
        if (GetUserObjectInformationW(hDesk, 2, sb, (uint)(sb.Capacity * 2), out needed)) {
            return sb.ToString();
        }
        return "";
    }

    public static void ForceShowTopMost(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return;
        ShowWindow(hWnd, 5); // SW_SHOW
        SetWindowPos(hWnd, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040); // HWND_TOPMOST | NOSIZE | NOMOVE | SHOWWINDOW
        SetForegroundWindow(hWnd);
    }
}
"@
Add-Type -TypeDefinition $nativeCode -Language CSharp

# Fail fast if invoked from an isolated/hidden Win32 desktop (e.g. exebox-* sandbox)
$desktopName = [TbpmWin32]::GetCurrentDesktopName()
if (-not [string]::IsNullOrWhiteSpace($desktopName) -and -not $desktopName.Equals('Default', [System.StringComparison]::OrdinalIgnoreCase)) {
  [Console]::WriteLine('HIDDEN_DESKTOP:' + $desktopName)
  exit 0
}

$b64 = $env:TBPM_CONFIRM_PAYLOAD_B64
if ([string]::IsNullOrWhiteSpace($b64)) {
  [Console]::WriteLine('REJECTED')
  exit 0
}
$jsonText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
$payload = $jsonText | ConvertFrom-Json

# Consume any inherited STARTUPINFO.wShowWindow = SW_HIDE so the real confirmation dialog always shows visibly
$primer = New-Object System.Windows.Forms.Form
$primer.ShowInTaskbar = $false
$primer.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$primer.Size = New-Object System.Drawing.Size(1, 1)
$primer.Opacity = 0
$primer.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$primer.Location = New-Object System.Drawing.Point(-32000, -32000)
$primer.Show()
$primer.Close()
$primer.Dispose()

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Tri-Bridge 跨项目互联授权确认'
$form.Size = New-Object System.Drawing.Size(620, 440)
$form.MinimumSize = New-Object System.Drawing.Size(560, 380)
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(24, 24, 27)
$form.ForeColor = [System.Drawing.Color]::FromArgb(244, 244, 245)
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9.5)

$titleLbl = New-Object System.Windows.Forms.Label
$titleLbl.Text = [string]$payload.title
$titleLbl.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 13, [System.Drawing.FontStyle]::Bold)
$titleLbl.ForeColor = [System.Drawing.Color]::FromArgb(250, 250, 250)
$titleLbl.Location = New-Object System.Drawing.Point(20, 16)
$titleLbl.Size = New-Object System.Drawing.Size(565, 30)
$form.Controls.Add($titleLbl)

$subLbl = New-Object System.Windows.Forms.Label
$subLbl.Text = [string]$payload.subtitle
$subLbl.ForeColor = [System.Drawing.Color]::FromArgb(161, 161, 170)
$subLbl.Location = New-Object System.Drawing.Point(20, 48)
$subLbl.Size = New-Object System.Drawing.Size(565, 22)
$form.Controls.Add($subLbl)

$detailBox = New-Object System.Windows.Forms.TextBox
$detailBox.Multiline = $true
$detailBox.ReadOnly = $true
$detailBox.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
$detailBox.WordWrap = $true
$detailBox.BackColor = [System.Drawing.Color]::FromArgb(32, 32, 36)
$detailBox.ForeColor = [System.Drawing.Color]::FromArgb(228, 228, 231)
$detailBox.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
$detailBox.Font = New-Object System.Drawing.Font('Consolas', 9.5)
$detailBox.Location = New-Object System.Drawing.Point(20, 78)
$detailBox.Size = New-Object System.Drawing.Size(565, 245)
$detailBox.Text = [string]$payload.details
$form.Controls.Add($detailBox)

$noteLbl = New-Object System.Windows.Forms.Label
$noteLbl.Text = '安全提示：批准后将自动备份旧版 projects.json 并原子写入；拒绝或关闭窗口不会修改任何文件。'
$noteLbl.ForeColor = [System.Drawing.Color]::FromArgb(251, 191, 36)
$noteLbl.Location = New-Object System.Drawing.Point(20, 330)
$noteLbl.Size = New-Object System.Drawing.Size(565, 22)
$form.Controls.Add($noteLbl)

$btnReject = New-Object System.Windows.Forms.Button
$btnReject.Text = '拒绝'
$btnReject.Size = New-Object System.Drawing.Size(110, 36)
$btnReject.Location = New-Object System.Drawing.Point(345, 360)
$btnReject.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$btnReject.BackColor = [System.Drawing.Color]::FromArgb(63, 63, 70)
$btnReject.ForeColor = [System.Drawing.Color]::White
$btnReject.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
$form.Controls.Add($btnReject)

$btnApprove = New-Object System.Windows.Forms.Button
$btnApprove.Text = '允许并生效'
$btnApprove.Size = New-Object System.Drawing.Size(120, 36)
$btnApprove.Location = New-Object System.Drawing.Point(465, 360)
$btnApprove.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$btnApprove.BackColor = [System.Drawing.Color]::FromArgb(244, 244, 245)
$btnApprove.ForeColor = [System.Drawing.Color]::FromArgb(24, 24, 27)
$btnApprove.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9.5, [System.Drawing.FontStyle]::Bold)
$btnApprove.DialogResult = [System.Windows.Forms.DialogResult]::OK
$form.Controls.Add($btnApprove)

# Safe default: CancelButton AND initial focus are on Reject so accidental Enter/Esc NEVER approves
$form.CancelButton = $btnReject
$form.Add_Shown({
  [TbpmWin32]::ForceShowTopMost($form.Handle)
  $form.Activate()
  $btnReject.Focus()
})

$result = $form.ShowDialog()
$form.Dispose()

if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::WriteLine('APPROVED')
} else {
  [Console]::WriteLine('REJECTED')
}
`.trim();

export function showNativeConfirmDialog({ title, subtitle = '', details = '' }) {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Native Windows confirmation dialog is only available on Windows'));
  }

  const payload = {
    title: String(title || '确认修改跨项目互联配置').slice(0, 140),
    subtitle: String(subtitle || '').slice(0, 200),
    details: String(details || '').slice(0, 16000),
  };
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');

  const winDir = resolveKernelWindowsDirectory();
  const psExe = winDir
    ? path.join(winDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';

  return new Promise((resolve, reject) => {
    const child = spawn(
      psExe,
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', POWERSHELL_CONFIRM_SCRIPT],
      {
        env: {
          ...process.env,
          TBPM_CONFIRM_PAYLOAD_B64: b64,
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
      resolve({ approved: false, reason: 'timeout' });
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
        reject(new Error(stderr.trim() || `Confirmation dialog exited with code ${code}`));
        return;
      }
      const line = stdout.trim().split(/\r?\n/).at(-1)?.trim() || '';
      if (line.startsWith('HIDDEN_DESKTOP:')) {
        resolve({
          approved: false,
          reason: 'hidden_desktop',
          desktop: line.slice('HIDDEN_DESKTOP:'.length).trim(),
        });
        return;
      }
      resolve({ approved: line === 'APPROVED', reason: line === 'APPROVED' ? 'approved' : 'rejected' });
    });
  });
}
