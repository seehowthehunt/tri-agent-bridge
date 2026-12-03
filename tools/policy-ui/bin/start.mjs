#!/usr/bin/env node
// Launcher for Tri-Bridge Policy Manager UI.
// Binds strictly to 127.0.0.1:<random-port> with a 256-bit launch token,
// and opens in Edge standalone `--app` window mode on Windows (or default browser with `--browser`).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createPolicyUiServer } from '../server/http-server.mjs';

function parseArgs(argv) {
  const opts = {
    port: 0,
    policyFile: null,
    mode: 'app', // 'app' | 'browser' | 'headless'
    launcherProtocol: false,
    autoExit: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port') {
      opts.port = Number(argv[++i]) || 0;
    } else if (arg === '--policy') {
      opts.policyFile = argv[++i];
    } else if (arg === '--browser') {
      opts.mode = 'browser';
    } else if (arg === '--no-open' || arg === '--headless') {
      opts.mode = 'headless';
    } else if (arg === '--launcher-protocol') {
      opts.launcherProtocol = true;
      opts.autoExit = true;
    } else if (arg === '--auto-exit') {
      opts.autoExit = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`
Tri-Bridge Policy Manager UI

Usage:
  node bin/start.mjs [options]

Options:
  --policy <path>   Manage a specific projects.json path (defaults to TRI_BRIDGE_PROJECT_POLICY / CODEX_CLAUDE_BRIDGE_PROJECT_POLICY / ~/.config/GptClaudeBridge/projects.json)
  --port <num>      Bind a fixed 127.0.0.1 port (default: 0, OS ephemeral random port)
  --browser         Open in default browser tab instead of Edge --app standalone window
  --no-open         Start server without launching a browser window
  --help            Show help
`.trim());
      process.exit(0);
    }
  }
  return opts;
}

function findEdgeExecutable() {
  if (process.platform !== 'win32') return null;
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function openUiWindow(authUrl, mode) {
  if (mode === 'headless') return;
  if (process.platform === 'win32') {
    if (mode === 'app') {
      const edge = findEdgeExecutable();
      if (edge) {
        const child = spawn(
          edge,
          [
            `--app=${authUrl}`,
            '--window-size=1080,720',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-gpu',
            '--disable-gpu-compositing',
          ],
          {
            detached: true,
            stdio: 'ignore',
            windowsHide: false,
          },
        );
        child.unref();
        return;
      }
    }
    const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', authUrl], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return;
  }
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(opener, [authUrl], { detached: true, stdio: 'ignore' });
  child.unref();
}

const opts = parseArgs(process.argv.slice(2));
const instance = createPolicyUiServer({
  policyFile: opts.policyFile,
  exitOnShutdown: true,
  autoExitOnDisconnect: opts.autoExit,
});

const info = await instance.listen(opts.port);
if (opts.launcherProtocol) {
  console.log(`TBPM_READY ${info.authUrl}`);
} else {
  console.log('Tri-Bridge Policy Manager 已启动（仅监听本机 127.0.0.1）');
  console.log(`策略文件: ${instance.policyFile}`);
  console.log(`访问入口: ${info.authUrl}`);
  console.log('按 Ctrl+C 或在界面右上角点击“退出服务”即可安全关闭。');
}

openUiWindow(info.authUrl, opts.mode);
