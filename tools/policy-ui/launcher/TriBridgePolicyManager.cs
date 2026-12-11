// Native Windows Dual-Mode Launcher + Lightweight System Tray for Tri-Bridge Policy Manager.
//
// Mode 1 — Visual Group Manager + On-Demand System Tray (double-click with no subcommand):
//   - Zero black console window, custom multi-size tray icon in the Windows notification area.
//   - On-demand Node.js lifecycle: starts hidden local Node.js server (127.0.0.1:0 + launch token)
//     ONLY when you open the window; closing the Edge --app window automatically terminates Node.js
//     (0 Node processes, 0 listening ports while idle in tray).
//   - Left-click tray icon (or double-clicking the .exe again) instantly focuses or reopens the window.
//   - Right-click tray menu: Open Manager / Open in Browser / Open Policy Folder / Exit.
//   - Optional flags: `--tray` / `--minimized` (start in tray), `--no-tray` (exit on window close),
//     `--browser` (use default browser).
//
// Mode 2 — Direct AI / CLI Confirm Mode (e.g. `TriBridgePolicyManager.exe group-add "E:\A" "E:\B"`):
//   - Attaches to caller's stdout/stderr when run from a terminal/AI, invokes `node bin\cli.mjs ...`,
//     pops up the mandatory native Windows TopMost confirmation dialog, and returns exact exit code
//     (0 = approved/ok, 2 = human rejected, 1 = error).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class Program
{
    private const string MutexName = "Local\\TriBridgePolicyManager_Tray_v3";
    private const string WakeEventName = "Local\\TriBridgePolicyManager_Wake_v3";
    private const int SW_RESTORE = 9;

    private static readonly HashSet<string> CliCommands = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "status", "list", "group-list", "group-add", "group-remove", "group-delete",
        "grant", "deny", "rebind", "--help", "-h", "help"
    };

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("kernel32.dll")]
    private static extern bool AttachConsole(int dwProcessId);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [STAThread]
    private static int Main(string[] args)
    {
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;
        string nodeExe = FindNodeExecutable();
        if (nodeExe == null)
        {
            MessageBox.Show(
                "未检测到 Node.js（需要 >= 18.18）。\n请先安装 Node.js 或确保 node.exe 已加入系统 PATH。",
                "Tri-Bridge Policy Manager",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
            return 1;
        }

        // Mode 2: Direct CLI / AI subcommand (mandatory native confirmation dialog)
        if (args.Length > 0 && CliCommands.Contains(args[0]))
        {
            return RunCliMode(baseDir, nodeExe, args);
        }

        // Mode 1: Visual Group Manager (Tray mode by default; `--no-tray` for classic one-shot)
        bool noTray = false;
        bool startMinimized = false;
        bool forceBrowser = false;
        var extraArgs = new List<string>();
        foreach (string a in args)
        {
            if (string.Equals(a, "--no-tray", StringComparison.OrdinalIgnoreCase))
            {
                noTray = true;
            }
            else if (string.Equals(a, "--tray", StringComparison.OrdinalIgnoreCase) ||
                     string.Equals(a, "--minimized", StringComparison.OrdinalIgnoreCase))
            {
                startMinimized = true;
            }
            else if (string.Equals(a, "--browser", StringComparison.OrdinalIgnoreCase))
            {
                forceBrowser = true;
            }
            else
            {
                extraArgs.Add(a);
            }
        }

        if (noTray)
        {
            return RunOneShotWindowMode(baseDir, nodeExe, forceBrowser, extraArgs);
        }

        return RunTrayMode(baseDir, nodeExe, startMinimized, forceBrowser, extraArgs);
    }

    private static int RunCliMode(string baseDir, string nodeExe, string[] args)
    {
        try { AttachConsole(-1); } catch { }
        string cliScript = Path.Combine(baseDir, "bin", "cli.mjs");
        if (!File.Exists(cliScript))
        {
            Console.Error.WriteLine("Missing CLI script: " + cliScript);
            return 1;
        }

        var argList = new List<string> { QuoteArg(cliScript) };
        foreach (string a in args) argList.Add(QuoteArg(a));

        var psi = new ProcessStartInfo
        {
            FileName = nodeExe,
            Arguments = string.Join(" ", argList),
            WorkingDirectory = baseDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };

        using (var proc = new Process { StartInfo = psi })
        {
            proc.OutputDataReceived += (s, e) => { if (e.Data != null) Console.WriteLine(e.Data); };
            proc.ErrorDataReceived += (s, e) => { if (e.Data != null) Console.Error.WriteLine(e.Data); };
            proc.Start();
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
            proc.WaitForExit();
            return proc.ExitCode;
        }
    }

    private static int RunTrayMode(string baseDir, string nodeExe, bool startMinimized, bool forceBrowser, List<string> extraArgs)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        bool createdNew;
        using (var mutex = new Mutex(true, MutexName, out createdNew))
        using (var wakeEvent = new EventWaitHandle(false, EventResetMode.AutoReset, WakeEventName))
        {
            if (!createdNew)
            {
                // Already running in the system tray — signal it to open/focus the window and exit silently.
                try { wakeEvent.Set(); } catch { }
                return 0;
            }

            string startScript = Path.Combine(baseDir, "bin", "start.mjs");
            if (!File.Exists(startScript))
            {
                MessageBox.Show("未找到启动脚本：\n" + startScript, "Tri-Bridge Policy Manager", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }

            using (var ctx = new TrayAppContext(baseDir, nodeExe, startScript, forceBrowser, extraArgs, wakeEvent, startMinimized))
            {
                Application.Run(ctx);
            }
            return 0;
        }
    }

    private static int RunOneShotWindowMode(string baseDir, string nodeExe, bool forceBrowser, List<string> extraArgs)
    {
        Application.EnableVisualStyles();
        string startScript = Path.Combine(baseDir, "bin", "start.mjs");
        if (!File.Exists(startScript))
        {
            MessageBox.Show("未找到启动脚本：\n" + startScript, "Tri-Bridge Policy Manager", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }

        string errMsg;
        string authUrl;
        Process nodeProc = StartLocalNodeServer(baseDir, nodeExe, startScript, extraArgs, out authUrl, out errMsg);
        if (nodeProc == null)
        {
            MessageBox.Show("本地策略服务未能正常启动。" + errMsg, "Tri-Bridge Policy Manager", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }

        try
        {
            LaunchUiBrowser(authUrl, forceBrowser);
            nodeProc.WaitForExit();
        }
        finally
        {
            KillSafe(nodeProc);
            nodeProc.Dispose();
        }
        return 0;
    }

    internal static Process StartLocalNodeServer(
        string baseDir,
        string nodeExe,
        string startScript,
        List<string> extraArgs,
        out string authUrl,
        out string errorDetail)
    {
        authUrl = null;
        errorDetail = string.Empty;

        var argList = new List<string>
        {
            QuoteArg(startScript),
            "--no-open",
            "--launcher-protocol"
        };
        foreach (string a in extraArgs) argList.Add(QuoteArg(a));

        var psi = new ProcessStartInfo
        {
            FileName = nodeExe,
            Arguments = string.Join(" ", argList),
            WorkingDirectory = baseDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };

        string capturedUrl = null;
        var ready = new ManualResetEventSlim(false);
        var errBuf = new StringBuilder();

        var nodeProc = new Process { StartInfo = psi, EnableRaisingEvents = true };
        nodeProc.OutputDataReceived += (s, e) =>
        {
            if (string.IsNullOrEmpty(e.Data)) return;
            if (e.Data.StartsWith("TBPM_READY ", StringComparison.Ordinal))
            {
                capturedUrl = e.Data.Substring("TBPM_READY ".Length).Trim();
                try { ready.Set(); } catch { }
            }
        };
        nodeProc.ErrorDataReceived += (s, e) =>
        {
            if (!string.IsNullOrEmpty(e.Data) && errBuf.Length < 4000) errBuf.AppendLine(e.Data);
        };
        nodeProc.Exited += (s, e) => { try { ready.Set(); } catch { } };

        try
        {
            nodeProc.Start();
            nodeProc.BeginOutputReadLine();
            nodeProc.BeginErrorReadLine();
        }
        catch (Exception ex)
        {
            errorDetail = "\n\n" + ex.Message;
            nodeProc.Dispose();
            ready.Dispose();
            return null;
        }

        ready.Wait(TimeSpan.FromSeconds(10));
        ready.Dispose();

        if (string.IsNullOrEmpty(capturedUrl))
        {
            KillSafe(nodeProc);
            nodeProc.Dispose();
            errorDetail = errBuf.Length > 0 ? "\n\n" + errBuf.ToString().Trim() : string.Empty;
            return null;
        }

        authUrl = capturedUrl;
        return nodeProc;
    }

    internal static void LaunchUiBrowser(string authUrl, bool forceBrowser)
    {
        string edge = forceBrowser ? null : FindEdgeExecutable();
        if (edge != null)
        {
            string profileDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "TriBridgePolicyManager",
                "edge-app-profile"
            );
            Directory.CreateDirectory(profileDir);

            string firstRunSentinel = Path.Combine(profileDir, "First Run");
            if (!File.Exists(firstRunSentinel))
            {
                try { File.WriteAllText(firstRunSentinel, string.Empty); } catch { }
            }

            // Launch Edge in isolated --app window mode; let nodeProc's /api/live SSE auto-exit when window closes.
            var p = Process.Start(new ProcessStartInfo
            {
                FileName = edge,
                Arguments = "--app=" + QuoteArg(authUrl)
                    + " --user-data-dir=" + QuoteArg(profileDir)
                    + " --window-size=1080,720"
                    + " --no-first-run --no-default-browser-check --disable-sync --disable-extensions --disable-background-mode"
                    + " --disable-features=msEdgeFRE,msEdgeOnRamp"
                    + " --disable-gpu --disable-gpu-compositing",
                UseShellExecute = false
            });
            if (p != null) p.Dispose();
        }
        else
        {
            var p = Process.Start(new ProcessStartInfo { FileName = authUrl, UseShellExecute = true });
            if (p != null) p.Dispose();
        }
    }

    internal static bool TryFocusExistingWindow()
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows((hWnd, lParam) =>
        {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len <= 0 || len > 256) return true;
            var sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            string title = sb.ToString();
            if (title.IndexOf("Tri-Bridge Policy", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                found = hWnd;
                return false;
            }
            return true;
        }, IntPtr.Zero);

        if (found == IntPtr.Zero) return false;
        if (IsIconic(found)) ShowWindow(found, SW_RESTORE);
        SetForegroundWindow(found);
        return true;
    }

    internal static void KillSafe(Process p)
    {
        try
        {
            if (p != null && !p.HasExited)
            {
                p.Kill();
                p.WaitForExit(2000);
            }
        }
        catch { }
    }

    private static string FindNodeExecutable()
    {
        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
        foreach (string dir in pathEnv.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                string candidate = Path.Combine(dir.Trim(), "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            catch { }
        }
        string[] fallbacks =
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe")
        };
        foreach (string p in fallbacks)
        {
            if (File.Exists(p)) return p;
        }
        return null;
    }

    private static string FindEdgeExecutable()
    {
        string[] candidates =
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "Edge", "Application", "msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft", "Edge", "Application", "msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "Edge", "Application", "msedge.exe")
        };
        foreach (string c in candidates)
        {
            if (File.Exists(c)) return c;
        }
        return null;
    }

    private static string QuoteArg(string value)
    {
        if (string.IsNullOrEmpty(value)) return "\"\"";
        return "\"" + value.Replace("\"", "\\\"") + "\"";
    }
}

internal sealed class TrayAppContext : ApplicationContext
{
    private readonly string _baseDir;
    private readonly string _nodeExe;
    private readonly string _startScript;
    private readonly bool _defaultForceBrowser;
    private readonly List<string> _extraArgs;
    private readonly EventWaitHandle _wakeEvent;
    private readonly ManualResetEventSlim _exitSignal = new ManualResetEventSlim(false);
    private readonly object _sync = new object();

    private readonly NotifyIcon _trayIcon;
    private readonly ContextMenuStrip _menu;
    private readonly Form _marshalHost;
    private Process _activeNodeProc;
    private bool _opening;
    private bool _disposed;

    public TrayAppContext(
        string baseDir,
        string nodeExe,
        string startScript,
        bool defaultForceBrowser,
        List<string> extraArgs,
        EventWaitHandle wakeEvent,
        bool startMinimized)
    {
        _baseDir = baseDir;
        _nodeExe = nodeExe;
        _startScript = startScript;
        _defaultForceBrowser = defaultForceBrowser;
        _extraArgs = extraArgs;
        _wakeEvent = wakeEvent;

        // Hidden window handle used solely to marshal wake callbacks onto the WinForms UI thread.
        _marshalHost = new Form
        {
            ShowInTaskbar = false,
            WindowState = FormWindowState.Minimized,
            Opacity = 0,
            Size = new Size(0, 0)
        };
        IntPtr _ = _marshalHost.Handle;

        _menu = new ContextMenuStrip();

        var openItem = new ToolStripMenuItem("打开跨项目互联管理");
        openItem.Font = new Font(openItem.Font, FontStyle.Bold);
        openItem.Click += (s, e) => OpenManagerWindow(_defaultForceBrowser);

        var openBrowserItem = new ToolStripMenuItem("用默认浏览器打开");
        openBrowserItem.Click += (s, e) => OpenManagerWindow(true);

        var openPolicyDirItem = new ToolStripMenuItem("打开策略目录 (projects.json)");
        openPolicyDirItem.Click += (s, e) => OpenPolicyFolder();

        var exitItem = new ToolStripMenuItem("退出");
        exitItem.Click += (s, e) => ExitApplication();

        _menu.Items.Add(openItem);
        _menu.Items.Add(openBrowserItem);
        _menu.Items.Add(new ToolStripSeparator());
        _menu.Items.Add(openPolicyDirItem);
        _menu.Items.Add(new ToolStripSeparator());
        _menu.Items.Add(exitItem);

        Icon appIcon = null;
        try { appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

        _trayIcon = new NotifyIcon
        {
            Icon = appIcon ?? SystemIcons.Application,
            Text = "Tri-Bridge Policy · 跨项目互联管理",
            ContextMenuStrip = _menu,
            Visible = true
        };
        _trayIcon.MouseClick += (s, e) =>
        {
            if (e.Button == MouseButtons.Left) OpenManagerWindow(_defaultForceBrowser);
        };

        var wakeThread = new Thread(WakeListenerLoop)
        {
            IsBackground = true,
            Name = "TBPM-WakeListener"
        };
        wakeThread.Start();

        if (!startMinimized)
        {
            OpenManagerWindow(_defaultForceBrowser);
        }
    }

    private void WakeListenerLoop()
    {
        var handles = new WaitHandle[] { _wakeEvent, _exitSignal.WaitHandle };
        while (true)
        {
            int idx;
            try { idx = WaitHandle.WaitAny(handles); }
            catch { return; }
            if (idx != 0) return;

            try
            {
                if (!_disposed && _marshalHost.IsHandleCreated)
                {
                    _marshalHost.BeginInvoke((Action)(() => OpenManagerWindow(_defaultForceBrowser)));
                }
            }
            catch { }
        }
    }

    private void OpenManagerWindow(bool forceBrowser)
    {
        lock (_sync)
        {
            if (_disposed || _opening) return;

            if (_activeNodeProc != null)
            {
                bool alive = false;
                try { alive = !_activeNodeProc.HasExited; } catch { alive = false; }
                if (alive)
                {
                    if (!forceBrowser && Program.TryFocusExistingWindow())
                    {
                        return;
                    }
                    // Window already closed (Node still in 1.5s SSE disconnect grace) or user requested browser: restart cleanly.
                    Program.KillSafe(_activeNodeProc);
                    try { _activeNodeProc.Dispose(); } catch { }
                    _activeNodeProc = null;
                }
                else
                {
                    try { _activeNodeProc.Dispose(); } catch { }
                    _activeNodeProc = null;
                }
            }

            _opening = true;
        }

        // Launch Node.js + Edge off the UI thread so the tray icon stays responsive.
        ThreadPool.QueueUserWorkItem(_ =>
        {
            string authUrl;
            string errDetail;
            Process proc = Program.StartLocalNodeServer(_baseDir, _nodeExe, _startScript, _extraArgs, out authUrl, out errDetail);
            if (proc == null)
            {
                lock (_sync) { _opening = false; }
                try
                {
                    if (!_disposed && _marshalHost.IsHandleCreated)
                    {
                        _marshalHost.BeginInvoke((Action)(() =>
                            MessageBox.Show("本地策略服务未能正常启动。" + errDetail, "Tri-Bridge Policy Manager", MessageBoxButtons.OK, MessageBoxIcon.Error)));
                    }
                }
                catch { }
                return;
            }

            proc.Exited += (s, e) =>
            {
                lock (_sync)
                {
                    if (object.ReferenceEquals(_activeNodeProc, proc))
                    {
                        _activeNodeProc = null;
                    }
                }
                try { proc.Dispose(); } catch { }
            };

            lock (_sync)
            {
                if (_disposed)
                {
                    Program.KillSafe(proc);
                    try { proc.Dispose(); } catch { }
                    _opening = false;
                    return;
                }
                _activeNodeProc = proc;
                _opening = false;
            }

            try
            {
                Program.LaunchUiBrowser(authUrl, forceBrowser);
            }
            catch (Exception ex)
            {
                Program.KillSafe(proc);
                try
                {
                    if (!_disposed && _marshalHost.IsHandleCreated)
                    {
                        _marshalHost.BeginInvoke((Action)(() =>
                            MessageBox.Show("打开管理窗口失败：\n" + ex.Message, "Tri-Bridge Policy Manager", MessageBoxButtons.OK, MessageBoxIcon.Error)));
                    }
                }
                catch { }
            }
        });
    }

    private void OpenPolicyFolder()
    {
        try
        {
            string policyDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ".config",
                "GptClaudeBridge"
            );
            Directory.CreateDirectory(policyDir);
            var p = Process.Start(new ProcessStartInfo { FileName = policyDir, UseShellExecute = true });
            if (p != null) p.Dispose();
        }
        catch { }
    }

    private void ExitApplication()
    {
        lock (_sync)
        {
            if (_disposed) return;
            _disposed = true;
            if (_activeNodeProc != null)
            {
                Program.KillSafe(_activeNodeProc);
                try { _activeNodeProc.Dispose(); } catch { }
                _activeNodeProc = null;
            }
        }

        try { _exitSignal.Set(); } catch { }
        try { _trayIcon.Visible = false; } catch { }
        ExitThread();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            lock (_sync)
            {
                _disposed = true;
                if (_activeNodeProc != null)
                {
                    Program.KillSafe(_activeNodeProc);
                    try { _activeNodeProc.Dispose(); } catch { }
                    _activeNodeProc = null;
                }
            }
            try { _exitSignal.Set(); } catch { }
            try { _trayIcon.Visible = false; _trayIcon.Dispose(); } catch { }
            try { _menu.Dispose(); } catch { }
            try { _marshalHost.Dispose(); } catch { }
            try { _exitSignal.Dispose(); } catch { }
        }
        base.Dispose(disposing);
    }
}
