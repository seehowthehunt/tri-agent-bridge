// Native Windows Dual-Mode Launcher for Tri-Bridge Policy Manager (~12 KB, zero resident tray).
//
// Mode 1 — Visual Group Manager (double-click with no subcommand):
//   - Zero black console window, zero resident system tray.
//   - Starts hidden local Node.js server (127.0.0.1:0 + launch token), opens dedicated Edge --app
//     window, and automatically terminates Node.js the instant you close the window.
//
// Mode 2 — Direct AI / CLI Confirm Mode (e.g. `TriBridgePolicyManager.exe group-add "E:\A" "E:\B"`):
//   - Attaches to caller's stdout/stderr when run from a terminal/AI, invokes `node bin\cli.mjs ...`,
//     pops up the mandatory native Windows TopMost confirmation dialog, and returns exact exit code
//     (0 = approved/ok, 2 = human rejected, 1 = error).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class Program
{
    private const string MutexName = "Local\\TriBridgePolicyManager_UiWindow_v2";
    private static readonly HashSet<string> CliCommands = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "status", "list", "group-list", "group-add", "group-remove", "group-delete",
        "grant", "deny", "rebind", "--help", "-h", "help"
    };

    [DllImport("kernel32.dll")]
    private static extern bool AttachConsole(int dwProcessId);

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

        // Mode 1: Visual Group Manager Window (zero tray, auto-exit on window close)
        return RunWindowMode(baseDir, nodeExe, args);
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

    private static int RunWindowMode(string baseDir, string nodeExe, string[] args)
    {
        Application.EnableVisualStyles();

        bool createdNew;
        using (var mutex = new Mutex(true, MutexName, out createdNew))
        {
            if (!createdNew)
            {
                MessageBox.Show(
                    "三端跨项目互联管理窗口已在运行中，请在任务栏切换至该窗口。",
                    "Tri-Bridge Policy Manager",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information
                );
                return 0;
            }

            string startScript = Path.Combine(baseDir, "bin", "start.mjs");
            if (!File.Exists(startScript))
            {
                MessageBox.Show("未找到启动脚本：\n" + startScript, "Tri-Bridge Policy Manager", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }

            var argList = new List<string>
            {
                QuoteArg(startScript),
                "--no-open",
                "--launcher-protocol"
            };
            bool forceBrowser = false;
            foreach (string a in args)
            {
                if (string.Equals(a, "--browser", StringComparison.OrdinalIgnoreCase))
                {
                    forceBrowser = true;
                }
                else
                {
                    argList.Add(QuoteArg(a));
                }
            }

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

            string authUrl = null;
            var ready = new ManualResetEventSlim(false);
            var errBuf = new StringBuilder();

            using (var nodeProc = new Process { StartInfo = psi, EnableRaisingEvents = true })
            {
                nodeProc.OutputDataReceived += (s, e) =>
                {
                    if (string.IsNullOrEmpty(e.Data)) return;
                    if (e.Data.StartsWith("TBPM_READY ", StringComparison.Ordinal))
                    {
                        authUrl = e.Data.Substring("TBPM_READY ".Length).Trim();
                        ready.Set();
                    }
                };
                nodeProc.ErrorDataReceived += (s, e) =>
                {
                    if (!string.IsNullOrEmpty(e.Data) && errBuf.Length < 4000) errBuf.AppendLine(e.Data);
                };
                nodeProc.Exited += (s, e) => ready.Set();

                try
                {
                    nodeProc.Start();
                    nodeProc.BeginOutputReadLine();
                    nodeProc.BeginErrorReadLine();
                }
                catch (Exception ex)
                {
                    MessageBox.Show("启动本地服务失败：\n" + ex.Message, "Tri-Bridge Policy Manager", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }

                ready.Wait(TimeSpan.FromSeconds(10));
                if (string.IsNullOrEmpty(authUrl))
                {
                    KillSafe(nodeProc);
                    string detail = errBuf.Length > 0 ? "\n\n" + errBuf.ToString().Trim() : "";
                    MessageBox.Show("本地策略服务未能正常启动。" + detail, "Tri-Bridge Policy Manager", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }

                try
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

                        // Suppress Microsoft Edge First Run Experience (FRE) welcome wizard on fresh profile
                        string firstRunSentinel = Path.Combine(profileDir, "First Run");
                        if (!File.Exists(firstRunSentinel))
                        {
                            try { File.WriteAllText(firstRunSentinel, string.Empty); } catch { }
                        }

                        // Launch Edge in isolated --app window mode.
                        // IMPORTANT: On first launch or with Startup Boost, the initial msedge.exe launcher
                        // process often hands off to a child browser process and exits within ~200ms.
                        // Never kill nodeProc on edgeProc.HasExited — let nodeProc's /api/live SSE lifecycle
                        // exit cleanly ~1.5s after the UI window actually closes (or after startup grace).
                        using (var edgeProc = Process.Start(new ProcessStartInfo
                        {
                            FileName = edge,
                            Arguments = "--app=" + QuoteArg(authUrl)
                                + " --user-data-dir=" + QuoteArg(profileDir)
                                + " --window-size=1080,720"
                                + " --no-first-run --no-default-browser-check --disable-sync --disable-extensions --disable-background-mode"
                                + " --disable-features=msEdgeFRE,msEdgeOnRamp"
                                + " --disable-gpu --disable-gpu-compositing",
                            UseShellExecute = false
                        }))
                        {
                            nodeProc.WaitForExit();
                        }
                    }
                    else
                    {
                        // Browser fallback if Edge is unavailable: open default browser; nodeProc auto-exits when tab closes
                        Process.Start(new ProcessStartInfo { FileName = authUrl, UseShellExecute = true });
                        nodeProc.WaitForExit();
                    }
                }
                finally
                {
                    KillSafe(nodeProc);
                }
            }
            return 0;
        }
    }

    private static void KillSafe(Process p)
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
