#!/usr/bin/env node
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { discoverClaudeSessions } from '../server/claude-transport.mjs';
import { inspectCodexStatus } from '../server/codex-transport.mjs';
import { pingAntigravityInbox } from '../server/antigravity-transport.mjs';
import { inspectGrokStatus } from '../server/grok-transport.mjs';
import { ensurePrivateStateDir, getStateDir, withFileLock, writeFileAtomic, writeJsonAtomic } from '../server/file-utils.mjs';
import { defaultGptClaudePolicyPath, resolvePolicyPath } from '../server/project-gate.mjs';
import { createProjectScope } from '../server/project-policy.mjs';

export const BRIDGE_MESSAGING_ALLOW_RULES = Object.freeze([
  'mcp__tri-agent-bridge__send_to_claude',
  'mcp__tri-agent-bridge__send_to_codex',
  'mcp__tri-agent-bridge__send_to_antigravity',
  'mcp__tri-agent-bridge__send_to_grok',
  'mcp__tri-agent-bridge__bridge_complete',
  'mcp__tri-agent-bridge__list_claude_sessions',
  'mcp__tri-agent-bridge__list_codex_chats',
  'mcp__tri-agent-bridge__list_antigravity_chats',
  'mcp__tri-agent-bridge__list_grok_chats',
  'mcp__tri-agent-bridge__bridge_status',
]);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');

function toForwardSlashes(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

function backupFile(targetPath) {
  if (!fs.existsSync(targetPath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bak = `${targetPath}.${stamp}.bak`;
  fs.copyFileSync(targetPath, bak);
  return bak;
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function defaultPolicyEnv(homeDir) {
  const defaultPolicy = defaultGptClaudePolicyPath(homeDir);
  return fs.existsSync(defaultPolicy) ? { CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: defaultPolicy } : {};
}

/**
 * Stage the portable runtime into pluginDir (backing up prior files if present).
 * Called automatically by installAntigravity, installCodex, and installClaude so standalone
 * --target codex / --target claude never point to a nonexistent directory.
 */
export function stageRuntime({
  homeDir = os.homedir(),
  pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'tri-agent-bridge'),
  dryRun = false,
} = {}) {
  let backupDir = null;
  if (!dryRun) {
    if (fs.existsSync(pluginDir)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      // Place backups OUTSIDE plugins/ so Antigravity never auto-discovers backups as duplicate plugins
      const backupsRoot = path.join(path.dirname(path.dirname(pluginDir)), 'plugin-backups');
      backupDir = path.join(backupsRoot, `${path.basename(pluginDir)}.backup-${stamp}`);
      copyDirRecursive(pluginDir, backupDir);
    }
    const items = ['plugin.json', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'hooks.json', 'hooks', 'rules', 'skills', 'server'];
    fs.mkdirSync(pluginDir, { recursive: true });
    for (const item of items) {
      const src = path.join(REPO_ROOT, item);
      const dst = path.join(pluginDir, item);
      if (!fs.existsSync(src)) continue;
      if (fs.statSync(src).isDirectory()) copyDirRecursive(src, dst);
      else fs.copyFileSync(src, dst);
    }
  }
  return { pluginDir, backupDir };
}

export function installAntigravity({
  homeDir = os.homedir(),
  nodeExe = process.execPath,
  stateDir = getStateDir(),
  dryRun = false,
} = {}) {
  const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'tri-agent-bridge');
  const sidecarDir = path.join(homeDir, '.gemini', 'config', 'sidecars', 'tri-agent-bridge-inbox');
  const sidecarPath = path.join(sidecarDir, 'sidecar.json');
  const policyEnv = defaultPolicyEnv(homeDir);

  const mcpScript = toForwardSlashes(path.join(pluginDir, 'server', 'mcp.mjs'));
  const sidecarScript = path.join(pluginDir, 'server', 'sidecar-inbox.mjs');

  const mcpConfig = {
    mcpServers: {
      'tri-agent-bridge': {
        command: nodeExe,
        args: [mcpScript, '--host', 'antigravity'],
        env: {
          TRI_BRIDGE_STATE_DIR: stateDir,
          ...policyEnv,
        },
      },
    },
  };

  const sidecarJson = {
    display_name: 'Tri-Agent Bridge Inbox',
    description:
      'Zero-polling authenticated Named Pipe inbox allowing Codex Desktop and Claude Desktop to send 1-to-1 messages directly into Antigravity Desktop conversations via official agentapi.',
    command: nodeExe,
    args: [sidecarScript],
    restart_policy: 'always',
  };

  // Q2: Always use the absolute path inside pluginDir (never relative `./hooks/...`)
  const hookScriptAbs = path.resolve(pluginDir, 'hooks', 'attest-call.mjs');
  const hookCommand =
    process.platform === 'win32'
      ? `call "${nodeExe}" "${hookScriptAbs}" --state-dir "${stateDir}"`
      : `"${nodeExe}" "${hookScriptAbs}" --state-dir "${stateDir}"`;

  const hooksJson = {
    'tri-agent-bridge-attest': {
      enabled: true,
      PreToolUse: [
        {
          matcher:
            '^(call_mcp_tool|send_to_(claude|codex|antigravity|grok)|list_(claude_sessions|codex_chats|antigravity_chats|grok_chats)|(check|wait)_grok_inbox|read_(claude_session|codex_chat|antigravity_chat)|bridge_(status|doctor|policy|handoff|card_probe|prepare_tracked_send|complete|wait_reply)|request_card|check_session_ticket|mcp__tri-agent-bridge.*)$',
          hooks: [
            {
              type: 'command',
              command: hookCommand,
              timeout: 5,
            },
          ],
        },
      ],
    },
  };

  let pluginBackup = null;
  let sidecarBackup = null;

  if (!dryRun) {
    const staged = stageRuntime({ homeDir, pluginDir, dryRun: false });
    pluginBackup = staged.backupDir;
    writeJsonAtomic(path.join(pluginDir, 'mcp_config.json'), mcpConfig);
    writeJsonAtomic(path.join(pluginDir, 'hooks.json'), hooksJson);

    fs.mkdirSync(sidecarDir, { recursive: true });
    if (fs.existsSync(sidecarPath)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const sidecarBackups = path.join(homeDir, '.gemini', 'config', 'sidecar-backups');
      fs.mkdirSync(sidecarBackups, { recursive: true });
      sidecarBackup = path.join(sidecarBackups, `tri-agent-bridge-inbox.sidecar.${stamp}.bak`);
      fs.copyFileSync(sidecarPath, sidecarBackup);
    }
    writeJsonAtomic(sidecarPath, sidecarJson);
  }

  return {
    action: dryRun ? 'dry-run' : 'installed',
    pluginDir,
    pluginBackup,
    sidecarConfigPath: sidecarPath,
    sidecarBackup,
    note: 'Open Antigravity Automations/Sidecars dashboard and enable "Tri-Agent Bridge Inbox" once.',
  };
}

/**
 * Strip both [mcp_servers.tri-agent-bridge] and any [mcp_servers.tri-agent-bridge.*] subtables
 * cleanly before appending the updated section, avoiding TOML inline env vs subtable conflicts.
 */
export function upsertCodexTomlBlock(existingText, newBlock) {
  const lines = String(existingText || '').split(/\r?\n/);
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    const headerMatch = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (headerMatch) {
      const table = headerMatch[1].trim();
      if (table === 'mcp_servers.tri-agent-bridge' || table.startsWith('mcp_servers.tri-agent-bridge.')) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }
  const base = kept.join('\n').trimEnd();
  return `${base}${base ? '\n\n' : ''}${newBlock}\n`;
}

export function installCodex(options = {}) {
  const hasExplicitHome = Object.hasOwn(options, 'homeDir') && options.homeDir !== undefined;
  const homeDir = hasExplicitHome ? options.homeDir : os.homedir();
  const nodeExe = options.nodeExe || process.execPath;
  const stateDir = options.stateDir || getStateDir();
  const installRoot = options.installRoot || path.join(homeDir, '.gemini', 'config', 'plugins', 'tri-agent-bridge');
  const dryRun = Boolean(options.dryRun);
  // R3 fix: when caller explicitly passes homeDir (e.g., tests or custom prefix), never leak process.env.CODEX_HOME
  const codexHome = options.codexHome || (hasExplicitHome ? path.join(homeDir, '.codex') : process.env.CODEX_HOME || path.join(homeDir, '.codex'));
  const configToml = path.join(codexHome, 'config.toml');
  const mcpScript = toForwardSlashes(path.join(installRoot, 'server', 'mcp.mjs'));
  const nodeForward = toForwardSlashes(nodeExe);
  const stateForward = toForwardSlashes(stateDir);
  const policyEnv = defaultPolicyEnv(homeDir);

  const envLines = [
    `TRI_BRIDGE_STATE_DIR = "${stateForward}"`,
    ...(policyEnv.CODEX_CLAUDE_BRIDGE_PROJECT_POLICY
      ? [`CODEX_CLAUDE_BRIDGE_PROJECT_POLICY = "${toForwardSlashes(policyEnv.CODEX_CLAUDE_BRIDGE_PROJECT_POLICY)}"`]
      : []),
  ];

  const block = [
    '[mcp_servers.tri-agent-bridge]',
    `command = "${nodeForward}"`,
    `args = ["${mcpScript}", "--host", "codex"]`,
    'env_vars = ["CODEX_APP_TOOLS_PIPE_PATH", "CODEX_THREAD_ID", "CODEX_HOME", "USERPROFILE", "HOME", "PATH"]',
    '',
    '[mcp_servers.tri-agent-bridge.env]',
    ...envLines,
  ].join('\n');

  let backupPath = null;
  let stagedRuntime = null;
  if (!dryRun) {
    if (!fs.existsSync(path.join(installRoot, 'server', 'mcp.mjs'))) {
      stagedRuntime = stageRuntime({ homeDir, pluginDir: installRoot, dryRun: false });
    }
    fs.mkdirSync(codexHome, { recursive: true });
    // Atomic locked re-read + merge + write
    withFileLock(`${configToml}.lock`, () => {
      const fresh = fs.existsSync(configToml) ? fs.readFileSync(configToml, 'utf8') : '';
      backupPath = backupFile(configToml);
      const updated = upsertCodexTomlBlock(fresh, block);
      writeFileAtomic(configToml, updated);
    });
  }

  return {
    action: dryRun ? 'dry-run' : 'merged-atomic',
    configToml,
    backupPath,
    stagedRuntime,
    block,
  };
}

export function installClaude({
  homeDir = os.homedir(),
  nodeExe = process.execPath,
  stateDir = getStateDir(),
  installRoot = path.join(homeDir, '.gemini', 'config', 'plugins', 'tri-agent-bridge'),
  dryRun = false,
} = {}) {
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  const mcpScript = toForwardSlashes(path.join(installRoot, 'server', 'mcp.mjs'));
  const policyEnv = defaultPolicyEnv(homeDir);

  let backupPath = null;
  let stagedRuntime = null;
  if (!dryRun) {
    if (!fs.existsSync(path.join(installRoot, 'server', 'mcp.mjs'))) {
      stagedRuntime = stageRuntime({ homeDir, pluginDir: installRoot, dryRun: false });
    }
    // Locked re-read immediately before atomic write so Claude's own concurrent edits are preserved
    withFileLock(`${claudeJsonPath}.lock`, () => {
      let fresh = {};
      if (fs.existsSync(claudeJsonPath)) {
        const raw = fs.readFileSync(claudeJsonPath, 'utf8').trim();
        if (raw) fresh = JSON.parse(raw);
      }
      backupPath = backupFile(claudeJsonPath);
      const merged = {
        ...fresh,
        mcpServers: {
          ...(fresh.mcpServers && typeof fresh.mcpServers === 'object' ? fresh.mcpServers : {}),
          'tri-agent-bridge': {
            type: 'stdio',
            command: nodeExe,
            args: [mcpScript, '--host', 'claude'],
            env: {
              TRI_BRIDGE_STATE_DIR: stateDir,
              ...policyEnv,
            },
          },
        },
      };
      writeJsonAtomic(claudeJsonPath, merged);
    });
  }

  return {
    action: dryRun ? 'dry-run' : 'merged-atomic',
    claudeJsonPath,
    backupPath,
    stagedRuntime,
    note: 'Direct node.exe launch preserved (no cmd /c wrapper) with explicit --host claude.',
  };
}

function formatGrokHookNodeCommand(nodeExe, scriptAbs, extraArgs = []) {
  const base = path.win32.basename(String(nodeExe || '')).toLowerCase();
  const useBareNode =
    process.platform === 'win32' && /\s/.test(String(nodeExe || '')) && (base === 'node.exe' || base === 'node');
  const nodeToken = useBareNode ? 'node' : `"${nodeExe}"`;
  const tail = extraArgs.length ? ` ${extraArgs.join(' ')}` : '';
  return `${nodeToken} "${scriptAbs}"${tail}`;
}

function isTriBridgeGrokHookEntry(entry, scriptMarker) {
  if (!entry || typeof entry !== 'object' || typeof entry.command !== 'string') return false;
  return entry.command.toLowerCase().includes(scriptMarker.toLowerCase());
}

/**
 * Merge tri-agent-bridge hooks into Cursor/Grok Build `~/.cursor/hooks.json` without ever
 * removing or overwriting unrelated hooks (such as `.agent-guard`).
 */
export function mergeGrokHooksConfig(existing, { attestScriptAbs, stopScriptAbs, nodeExe, stateDir }) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const existingHooks =
    base.hooks && typeof base.hooks === 'object' && !Array.isArray(base.hooks) ? base.hooks : {};

  const stateFlag = `--state-dir "${stateDir}"`;
  const managed = {
    sessionStart: {
      marker: 'attest-grok.mjs',
      entry: {
        command: formatGrokHookNodeCommand(nodeExe, attestScriptAbs, [stateFlag, '--event', 'sessionStart']),
        timeout: 5,
      },
    },
    sessionEnd: {
      marker: 'attest-grok.mjs',
      entry: {
        command: formatGrokHookNodeCommand(nodeExe, attestScriptAbs, [stateFlag, '--event', 'sessionEnd']),
        timeout: 5,
      },
    },
    beforeMCPExecution: {
      marker: 'attest-grok.mjs',
      entry: {
        command: formatGrokHookNodeCommand(nodeExe, attestScriptAbs, [stateFlag, '--event', 'beforeMCPExecution']),
        timeout: 5,
      },
    },
    stop: {
      marker: 'deliver-grok-stop.mjs',
      entry: {
        command: formatGrokHookNodeCommand(nodeExe, stopScriptAbs, [stateFlag]),
        timeout: 10,
        loop_limit: 5,
      },
    },
  };

  const nextHooks = { ...existingHooks };
  for (const [eventName, spec] of Object.entries(managed)) {
    const prevList = Array.isArray(existingHooks[eventName]) ? existingHooks[eventName] : [];
    const preserved = prevList.filter((item) => !isTriBridgeGrokHookEntry(item, spec.marker));
    nextHooks[eventName] = [...preserved, spec.entry];
  }

  return {
    ...base,
    version: typeof base.version === 'number' ? base.version : 1,
    hooks: nextHooks,
  };
}

export function installGrok({
  homeDir = os.homedir(),
  nodeExe = process.execPath,
  stateDir = getStateDir(),
  installRoot = path.join(homeDir, '.gemini', 'config', 'plugins', 'tri-agent-bridge'),
  dryRun = false,
} = {}) {
  const cursorDir = path.join(homeDir, '.cursor');
  const mcpJsonPath = path.join(cursorDir, 'mcp.json');
  const hooksJsonPath = path.join(cursorDir, 'hooks.json');
  const skillDstDir = path.join(cursorDir, 'skills', 'tri-agent-bridge');
  const skillDstPath = path.join(skillDstDir, 'SKILL.md');
  const mcpScript = toForwardSlashes(path.join(installRoot, 'server', 'mcp.mjs'));
  const attestScriptAbs = path.resolve(installRoot, 'hooks', 'attest-grok.mjs');
  const stopScriptAbs = path.resolve(installRoot, 'hooks', 'deliver-grok-stop.mjs');
  const policyEnv = defaultPolicyEnv(homeDir);

  let mcpBackupPath = null;
  let hooksBackupPath = null;
  let stagedRuntime = null;

  if (!dryRun) {
    if (
      !fs.existsSync(path.join(installRoot, 'server', 'mcp.mjs')) ||
      !fs.existsSync(attestScriptAbs) ||
      !fs.existsSync(stopScriptAbs)
    ) {
      stagedRuntime = stageRuntime({ homeDir, pluginDir: installRoot, dryRun: false });
    }
    fs.mkdirSync(cursorDir, { recursive: true });

    withFileLock(`${mcpJsonPath}.lock`, () => {
      let fresh = {};
      if (fs.existsSync(mcpJsonPath)) {
        const raw = fs.readFileSync(mcpJsonPath, 'utf8').trim();
        if (raw) fresh = JSON.parse(raw);
      }
      mcpBackupPath = backupFile(mcpJsonPath);
      const merged = {
        ...fresh,
        mcpServers: {
          ...(fresh.mcpServers && typeof fresh.mcpServers === 'object' ? fresh.mcpServers : {}),
          'tri-agent-bridge': {
            command: nodeExe,
            args: [mcpScript, '--host', 'grok'],
            env: {
              TRI_BRIDGE_STATE_DIR: stateDir,
              ...policyEnv,
            },
          },
        },
      };
      writeJsonAtomic(mcpJsonPath, merged);
    });

    withFileLock(`${hooksJsonPath}.lock`, () => {
      let fresh = {};
      if (fs.existsSync(hooksJsonPath)) {
        const raw = fs.readFileSync(hooksJsonPath, 'utf8').trim();
        if (raw) fresh = JSON.parse(raw);
      }
      hooksBackupPath = backupFile(hooksJsonPath);
      const mergedHooks = mergeGrokHooksConfig(fresh, {
        attestScriptAbs,
        stopScriptAbs,
        nodeExe,
        stateDir,
      });
      writeJsonAtomic(hooksJsonPath, mergedHooks);
    });

    const skillSrcPath = path.join(REPO_ROOT, 'skills', 'tri-agent-bridge', 'SKILL.md');
    if (fs.existsSync(skillSrcPath)) {
      fs.mkdirSync(skillDstDir, { recursive: true });
      writeFileAtomic(skillDstPath, fs.readFileSync(skillSrcPath, 'utf8'));
    }
  }

  return {
    action: dryRun ? 'dry-run' : 'merged-atomic',
    mcpJsonPath,
    mcpBackupPath,
    hooksJsonPath,
    hooksBackupPath,
    skillPath: skillDstPath,
    stagedRuntime,
    note: 'Restart Grok Build Desktop so ~/.cursor/mcp.json and ~/.cursor/hooks.json (preserving existing hooks like .agent-guard) take effect.',
  };
}

export function buildCcSwitchConfig({
  homeDir = os.homedir(),
  nodeExe = process.execPath,
  stateDir = getStateDir(),
  installRoot = path.join(homeDir, '.gemini', 'config', 'plugins', 'tri-agent-bridge'),
} = {}) {
  const mcpScript = path.join(installRoot, 'server', 'mcp.mjs');
  const policyEnv = defaultPolicyEnv(homeDir);
  const serverConfig = {
    command: nodeExe,
    args: [mcpScript],
    env: {
      TRI_BRIDGE_STATE_DIR: stateDir,
      ...policyEnv,
    },
    env_vars: [
      'CODEX_APP_TOOLS_PIPE_PATH',
      'CODEX_THREAD_ID',
      'USERPROFILE',
      'LOCALAPPDATA',
      'HOME',
      'PATH',
      'CODEX_HOME',
    ],
    type: 'stdio',
  };
  const importObject = { mcpServers: { 'tri-agent-bridge': serverConfig } };
  const base64Config = Buffer.from(JSON.stringify(importObject), 'utf8').toString('base64');
  const deepLink = `ccswitch://v1/import?resource=mcp&apps=claude,codex&config=${encodeURIComponent(base64Config)}`;
  return { serverConfig, importObject, deepLink };
}

function isCcSwitchRunning() {
  if (process.platform !== 'win32') return false;
  const res = spawnSync('tasklist', ['/FI', 'IMAGENAME eq cc-switch.exe', '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  return res.status === 0 && /cc-switch\.exe/i.test(res.stdout || '');
}

export async function registerCcSwitchDb({
  homeDir = os.homedir(),
  nodeExe = process.execPath,
  stateDir = getStateDir(),
  dbPath = path.join(homeDir, '.cc-switch', 'cc-switch.db'),
  enableClaude = true,
  enableCodex = true,
  enableAgy = false,
  dryRun = false,
} = {}) {
  const resolvedDb = path.resolve(dbPath);
  if (!fs.existsSync(resolvedDb)) throw new Error(`CC Switch database not found at "${resolvedDb}".`);
  if (!dryRun && isCcSwitchRunning()) {
    throw new Error('CC Switch is running. Quit CC Switch from the system tray before modifying cc-switch.db.');
  }

  const { DatabaseSync } = await import('node:sqlite');
  const { serverConfig } = buildCcSwitchConfig({ homeDir, nodeExe, stateDir });
  const backupPath = dryRun ? null : backupFile(resolvedDb);
  const db = new DatabaseSync(resolvedDb);

  try {
    const cols = db.prepare('PRAGMA table_info(mcp_servers)').all().map((r) => r.name);
    if (!cols.includes('id') || !cols.includes('server_config')) {
      throw new Error('Unexpected CC Switch schema: mcp_servers missing id/server_config.');
    }
    const flagCols = [
      ['enabled_claude', enableClaude ? 1 : 0],
      ['enabled_codex', enableCodex ? 1 : 0],
      ['enabled_agy', enableAgy ? 1 : 0],
    ].filter(([c]) => cols.includes(c));

    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get('tri-agent-bridge');
      let status = dryRun ? 'would_insert' : 'inserted';
      if (existing) {
        let existingCfg = null;
        try {
          existingCfg = JSON.parse(existing.server_config);
        } catch {
          existingCfg = null;
        }
        const sameCfg = existingCfg && isDeepStrictEqual(existingCfg, serverConfig);
        const sameFlags = flagCols.every(([c, v]) => Number(existing[c]) === v);
        if (sameCfg && sameFlags) {
          status = 'already_registered';
        } else {
          status = dryRun ? 'would_update' : 'updated';
          if (!dryRun) {
            const setPairs = ['server_config = ?', ...flagCols.map(([c]) => `${c} = ?`)];
            db.prepare(`UPDATE mcp_servers SET ${setPairs.join(', ')} WHERE id = ?`).run(
              JSON.stringify(serverConfig, null, 2),
              ...flagCols.map(([, v]) => v),
              'tri-agent-bridge',
            );
          }
        }
      } else if (!dryRun) {
        const insertCols = [
          'id',
          ...(cols.includes('name') ? ['name'] : []),
          'server_config',
          ...(cols.includes('description') ? ['description'] : []),
          ...flagCols.map(([c]) => c),
        ];
        const insertVals = [
          'tri-agent-bridge',
          ...(cols.includes('name') ? ['Tri-Agent Bridge'] : []),
          JSON.stringify(serverConfig, null, 2),
          ...(cols.includes('description')
            ? ['Three-way desktop-to-desktop P2P bridge (Antigravity / Codex / Claude)']
            : []),
          ...flagCols.map(([, v]) => v),
        ];
        db.prepare(`INSERT INTO mcp_servers (${insertCols.join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})`).run(
          ...insertVals,
        );
      }
      db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
      return { action: dryRun ? 'dry-run' : 'registered', status, dbPath: resolvedDb, backupPath, flags: Object.fromEntries(flagCols) };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

const GITHUB_REPO = 'seehowthehunt/tri-agent-bridge';
const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases`;
const GITHUB_LATEST_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;

function readCurrentBridgeVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // ignore
  }
  return '1.2.0';
}

function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export async function checkGithubUpdate({
  currentVersion = readCurrentBridgeVersion(),
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, current_version: currentVersion, release_url: GITHUB_RELEASES_URL, error: 'Fetch API unavailable.' };
  }
  try {
    const resp = await fetchImpl(GITHUB_LATEST_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `tri-agent-bridge/${currentVersion}`,
      },
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!resp.ok) {
      // Fallback for shared/VPN IPs hitting unauthenticated api.github.com 60/hr rate limit
      const webResp = await fetchImpl(`${GITHUB_RELEASES_URL}/latest`, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': `tri-agent-bridge/${currentVersion}` },
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      const loc = webResp?.headers?.get?.('location') || webResp?.url || '';
      const tagMatch = /\/releases\/tag\/([^/?#]+)/i.exec(loc);
      if (tagMatch) {
        const rawTag = decodeURIComponent(tagMatch[1]).trim();
        const latestVersion = rawTag.replace(/^v/i, '');
        const safeUrl = loc.startsWith(`https://github.com/${GITHUB_REPO}/`) ? loc : `${GITHUB_RELEASES_URL}/tag/${encodeURIComponent(rawTag)}`;
        const hasUpdate = Boolean(latestVersion) && compareSemver(latestVersion, currentVersion) > 0;
        return {
          ok: true,
          current_version: currentVersion,
          latest_version: latestVersion || currentVersion,
          tag_name: rawTag || `v${currentVersion}`,
          has_update: hasUpdate,
          release_url: safeUrl,
          published_at: null,
          assets: [],
          how_to_update: hasUpdate
            ? 'Run `git pull` in your tri-agent-bridge checkout (or download the latest release zip), verify tests, then re-run `node scripts/install.mjs --target all`.'
            : 'Already up to date.',
        };
      }
      return {
        ok: false,
        current_version: currentVersion,
        release_url: GITHUB_RELEASES_URL,
        error: `GitHub API returned HTTP ${resp.status}`,
      };
    }
    const data = await resp.json();
    const rawTag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
    const latestVersion = rawTag.replace(/^v/i, '');
    const rawUrl = typeof data?.html_url === 'string' ? data.html_url.trim() : '';
    const safeUrl = rawUrl.startsWith(`https://github.com/${GITHUB_REPO}/`) ? rawUrl : GITHUB_RELEASES_URL;
    const hasUpdate = Boolean(latestVersion) && compareSemver(latestVersion, currentVersion) > 0;
    const assets = Array.isArray(data?.assets)
      ? data.assets.map((a) => ({ name: a.name, size: a.size, download_url: a.browser_download_url }))
      : [];
    return {
      ok: true,
      current_version: currentVersion,
      latest_version: latestVersion || currentVersion,
      tag_name: rawTag || `v${currentVersion}`,
      has_update: hasUpdate,
      release_url: safeUrl,
      published_at: typeof data?.published_at === 'string' ? data.published_at : null,
      assets,
      how_to_update: hasUpdate
        ? 'Run `git pull` in your tri-agent-bridge checkout (or download the latest release zip), verify tests, then re-run `node scripts/install.mjs --target all`.'
        : 'Already up to date.',
    };
  } catch (err) {
    return {
      ok: false,
      current_version: currentVersion,
      release_url: GITHUB_RELEASES_URL,
      error: err?.message || 'Unable to reach GitHub Releases API',
    };
  }
}

export function updateFromGit({
  repoRoot = REPO_ROOT,
  homeDir = os.homedir(),
  syncInstalled = true,
  dryRun = false,
} = {}) {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    throw new Error('This copy is not a Git checkout (.git not found). Download the latest release from GitHub Releases.');
  }
  const runGit = (args) => {
    const res = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: 25_000 });
    if (res.status !== 0) {
      throw new Error((res.stderr || res.stdout || `git ${args.join(' ')} failed`).trim());
    }
    return String(res.stdout || '').trim();
  };

  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') {
    throw new Error(`Refusing --update on non-main branch "${branch}". Switch to "main" first.`);
  }
  const dirty = runGit(['status', '--porcelain']);
  if (dirty.length > 0) {
    throw new Error('Working tree has uncommitted changes. Commit or stash them before running --update.');
  }
  const beforeCommit = runGit(['rev-parse', '--short', 'HEAD']);
  runGit(['fetch', 'origin', 'main', '--quiet']);
  const remoteCommit = runGit(['rev-parse', '--short', 'origin/main']);
  const behind = Number.parseInt(runGit(['rev-list', '--count', 'HEAD..origin/main']), 10) || 0;

  if (dryRun) {
    return {
      ok: true,
      action: 'dry-run',
      branch,
      before_commit: beforeCommit,
      remote_commit: remoteCommit,
      commits_behind: behind,
    };
  }

  let pullOutput = 'Already up to date.';
  if (behind > 0) {
    pullOutput = runGit(['pull', '--ff-only', 'origin', 'main']);
  }
  const afterCommit = runGit(['rev-parse', '--short', 'HEAD']);
  const syncedTargets = [];
  if (syncInstalled && beforeCommit !== afterCommit) {
    if (fs.existsSync(path.join(homeDir, '.gemini', 'config', 'plugins', 'tri-agent-bridge', 'plugin.json'))) {
      installAntigravity({ homeDir, dryRun: false });
      syncedTargets.push('antigravity');
    }
    const cursorMcp = path.join(homeDir, '.cursor', 'mcp.json');
    if (fs.existsSync(cursorMcp)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cursorMcp, 'utf8'));
        if (parsed?.mcpServers?.['tri-agent-bridge']) {
          installGrok({ homeDir, dryRun: false });
          syncedTargets.push('grok');
        }
      } catch {
        // ignore
      }
    }
  }
  return {
    ok: true,
    action: beforeCommit !== afterCommit ? 'updated' : 'up-to-date',
    before_commit: beforeCommit,
    after_commit: afterCommit,
    pull_output: pullOutput,
    synced_targets: syncedTargets,
  };
}

export async function runDoctor() {
  const claudeSessions = discoverClaudeSessions();
  const grokStatus = inspectGrokStatus();
  const [codexStatus, agyStatus] = await Promise.all([
    inspectCodexStatus({ checkDaemon: false }),
    pingAntigravityInbox(),
  ]);
  const home = os.homedir();
  const policyPath = defaultGptClaudePolicyPath(home);
  return {
    ok: true,
    state_dir: getStateDir(),
    policy_file_detected: fs.existsSync(policyPath) ? policyPath : null,
    endpoints: {
      claude_desktop: { available: claudeSessions.length > 0, live_sessions: claudeSessions.length },
      codex_desktop: codexStatus,
      antigravity_desktop: agyStatus,
      grok_build: grokStatus,
    },
    configs: {
      antigravity_plugin: fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', 'tri-agent-bridge', 'plugin.json')),
      antigravity_sidecar: fs.existsSync(path.join(home, '.gemini', 'config', 'sidecars', 'tri-agent-bridge-inbox', 'sidecar.json')),
      codex_config_toml: fs.existsSync(path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml')),
      claude_json: fs.existsSync(path.join(home, '.claude.json')),
      grok_mcp_json: fs.existsSync(path.join(home, '.cursor', 'mcp.json')),
      grok_hooks_json: fs.existsSync(path.join(home, '.cursor', 'hooks.json')),
    },
  };
}

function ruleMatchesAny(rule, tools) {
  if (typeof rule !== 'string') return false;
  const trimmed = rule.trim();
  if (!trimmed) return false;
  if (tools.includes(trimmed)) return true;
  // Round 5 #3: Detect server-level deny/ask rules (e.g., "mcp__tri-agent-bridge" without a tool suffix)
  if (tools.some((t) => t.startsWith(`${trimmed}__`))) return true;
  if (trimmed.includes('*')) {
    const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const re = new RegExp(`^${escaped}$`);
    return tools.some((t) => re.test(t));
  }
  return false;
}

const ALLOWANCE_TRACKER_FILE = 'project-messaging-allowances.json';

function readAllowanceTracker(trackerPath) {
  if (!fs.existsSync(trackerPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(trackerPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Opt-in user CLI helper (OFF by default; NEVER exposed via MCP):
 * Writes or removes pure bridge messaging/listing allow rules inside ONE user-specified,
 * projects.json-authorized project's `.claude/settings.local.json`.
 * Round 5 #3:
 * - Tracks exact rules added by this command in `<stateDir>/project-messaging-allowances.json`
 *   so `--revoke-bridge-messaging` removes ONLY rules added by this switch (preserving user's own rules).
 * - Detects server-level deny/ask conflicts (e.g. `mcp__tri-agent-bridge`).
 * - Stores the latest settings backup inside `<stateDir>/settings-backups/` instead of polluting `<project>/.claude/`.
 */
export function setProjectBridgeMessagingAllowance({
  projectDir,
  allow = true,
  policyFile = null,
  stateDir = null,
  homeDir = os.homedir(),
  env = process.env,
  dryRun = false,
} = {}) {
  if (typeof projectDir !== 'string' || !projectDir.trim()) {
    throw new Error('Explicit --project <directory> is required.');
  }
  const resolvedProject = path.resolve(projectDir);
  let projStat;
  try {
    projStat = fs.lstatSync(resolvedProject);
  } catch {
    throw new Error(`Project directory does not exist: "${resolvedProject}".`);
  }
  if (!projStat.isDirectory() || projStat.isSymbolicLink()) {
    throw new Error(`Project path must be a real, non-symlink directory: "${resolvedProject}".`);
  }
  const realProject = fs.realpathSync.native(resolvedProject);
  const projectKey = process.platform === 'win32' ? realProject.toLowerCase() : realProject;

  if (allow) {
    const resolvedPolicy = policyFile || resolvePolicyPath(env, homeDir).file;
    if (!resolvedPolicy) {
      throw new Error('Refusing --allow-bridge-messaging without an active projects.json policy file.');
    }
    const scope = createProjectScope(resolvedPolicy, { env });
    // Throws if the directory is not authorized or is denied by projects.json
    scope.capture(realProject, 'Target project directory');
  }

  const claudeDir = path.join(realProject, '.claude');
  if (fs.existsSync(claudeDir)) {
    const dirStat = fs.lstatSync(claudeDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked or non-directory "${claudeDir}".`);
    }
  }
  const settingsPath = path.join(claudeDir, 'settings.local.json');
  if (fs.existsSync(settingsPath)) {
    const fileStat = fs.lstatSync(settingsPath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked or non-regular "${settingsPath}".`);
    }
  }

  let settings = {};
  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, 'utf8').trim();
    if (raw) {
      settings = JSON.parse(raw);
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new Error(`Invalid JSON object in "${settingsPath}".`);
      }
    }
  }

  const resolvedStateDir = getStateDir(stateDir);
  const trackerPath = path.join(resolvedStateDir, ALLOWANCE_TRACKER_FILE);
  const tracker = readAllowanceTracker(trackerPath);
  const previouslyAdded = Array.isArray(tracker[projectKey]?.added) ? tracker[projectKey].added : [];

  const permissions =
    settings.permissions && typeof settings.permissions === 'object' && !Array.isArray(settings.permissions)
      ? { ...settings.permissions }
      : {};
  const existingAllow = Array.isArray(permissions.allow) ? [...permissions.allow] : [];

  let updatedAllow;
  let trackedAdded;
  let removedRules = [];
  if (allow) {
    for (const kind of ['deny', 'ask']) {
      const rules = permissions[kind] ?? [];
      if (!Array.isArray(rules) || rules.some((x) => typeof x !== 'string')) {
        throw new Error(`Invalid permissions.${kind} in "${settingsPath}".`);
      }
      for (const rule of rules) {
        if (ruleMatchesAny(rule, BRIDGE_MESSAGING_ALLOW_RULES)) {
          throw new Error(`Existing permissions.${kind} rule "${rule}" conflicts with bridge messaging allowlist. It was not removed.`);
        }
      }
    }
    const existingSet = new Set(existingAllow);
    const newlyAdded = BRIDGE_MESSAGING_ALLOW_RULES.filter((r) => !existingSet.has(r));
    trackedAdded = [...new Set([...previouslyAdded, ...newlyAdded])];
    updatedAllow = [...new Set([...existingAllow, ...BRIDGE_MESSAGING_ALLOW_RULES])];
  } else {
    // Only remove rules recorded as added by this switch (if tracker has an entry); fallback to BRIDGE_MESSAGING_ALLOW_RULES if untracked
    const removeList = previouslyAdded.length > 0 ? previouslyAdded : tracker[projectKey] ? [] : [...BRIDGE_MESSAGING_ALLOW_RULES];
    const removeSet = new Set(removeList);
    removedRules = existingAllow.filter((r) => removeSet.has(r));
    updatedAllow = existingAllow.filter((r) => !removeSet.has(r));
    trackedAdded = [];
  }

  const nextSettings = {
    ...settings,
    permissions: {
      ...permissions,
      allow: updatedAllow,
    },
  };

  let backupPath = null;
  if (!dryRun) {
    ensurePrivateStateDir(resolvedStateDir);
    fs.mkdirSync(claudeDir, { recursive: true });
    const backupDir = path.join(resolvedStateDir, 'settings-backups');
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const projHash = crypto.createHash('sha256').update(projectKey).digest('hex').slice(0, 12);
    const lockFile = path.join(resolvedStateDir, `settings-${projHash}.lock`);
    withFileLock(lockFile, () => {
      if (fs.existsSync(settingsPath)) {
        // Keep only the latest backup per project inside bridge stateDir (never inside <project>/.claude/)
        backupPath = path.join(backupDir, `settings.local.${projHash}.latest.bak`);
        fs.copyFileSync(settingsPath, backupPath);
      }
      writeJsonAtomic(settingsPath, nextSettings);

      const latestTracker = readAllowanceTracker(trackerPath);
      if (allow) {
        latestTracker[projectKey] = { project: realProject, added: trackedAdded, updated_at: Date.now() };
      } else {
        delete latestTracker[projectKey];
      }
      writeJsonAtomic(trackerPath, latestTracker, { mode: 0o600 });
    });
  }

  return {
    action: dryRun ? 'dry-run' : allow ? 'allowed' : 'revoked',
    settingsPath,
    backupPath,
    rules: allow ? [...BRIDGE_MESSAGING_ALLOW_RULES] : removedRules,
    trackedAdded,
    totalAllowRules: updatedAllow.length,
  };
}

function parseArgs(argv) {
  const opts = {
    target: null,
    dryRun: false,
    doctor: false,
    checkUpdate: false,
    update: false,
    help: false,
    allowBridgeMessaging: false,
    revokeBridgeMessaging: false,
    project: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) opts.target = argv[++i];
    else if (a === '--project' && argv[i + 1]) opts.project = argv[++i];
    else if (a === '--allow-bridge-messaging') opts.allowBridgeMessaging = true;
    else if (a === '--revoke-bridge-messaging') opts.revokeBridgeMessaging = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--doctor') opts.doctor = true;
    else if (a === '--check-update') opts.checkUpdate = true;
    else if (a === '--update') opts.update = true;
    else if (a === '-h' || a === '--help') opts.help = true;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.allowBridgeMessaging && opts.revokeBridgeMessaging) {
    throw new Error('Cannot specify both --allow-bridge-messaging and --revoke-bridge-messaging.');
  }
  const hasAction = Boolean(
    opts.target || opts.doctor || opts.checkUpdate || opts.update || opts.allowBridgeMessaging || opts.revokeBridgeMessaging,
  );
  if (opts.help || !hasAction) {
    console.log(`Tri-Agent Bridge Installer & Doctor

Usage:
  node scripts/install.mjs --doctor
  node scripts/install.mjs --check-update
  node scripts/install.mjs --update [--dry-run]
  node scripts/install.mjs --target <antigravity|codex|claude|grok|cc-switch-db|all> [--dry-run]
  node scripts/install.mjs --allow-bridge-messaging --project "<authorized-project-dir>" [--dry-run]
  node scripts/install.mjs --revoke-bridge-messaging --project "<project-dir>" [--dry-run]
`);
    return;
  }
  if (opts.doctor) {
    console.log(JSON.stringify(await runDoctor(), null, 2));
    return;
  }
  if (opts.checkUpdate) {
    console.log(JSON.stringify(await checkGithubUpdate(), null, 2));
    return;
  }
  if (opts.update) {
    console.log(JSON.stringify(updateFromGit({ dryRun: opts.dryRun }), null, 2));
    return;
  }
  if (opts.allowBridgeMessaging || opts.revokeBridgeMessaging) {
    const res = setProjectBridgeMessagingAllowance({
      projectDir: opts.project,
      allow: opts.allowBridgeMessaging,
      dryRun: opts.dryRun,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const out = { target: opts.target, dryRun: opts.dryRun, results: {} };
  if (opts.target === 'antigravity' || opts.target === 'all') {
    out.results.antigravity = installAntigravity({ dryRun: opts.dryRun });
  }
  if (opts.target === 'codex' || opts.target === 'all') {
    out.results.codex = installCodex({ dryRun: opts.dryRun });
  }
  if (opts.target === 'claude' || opts.target === 'all') {
    out.results.claude = installClaude({ dryRun: opts.dryRun });
  }
  if (opts.target === 'grok' || opts.target === 'all') {
    out.results.grok = installGrok({ dryRun: opts.dryRun });
  }
  if (opts.target === 'cc-switch-db') {
    out.results.ccSwitchDb = await registerCcSwitchDb({ dryRun: opts.dryRun });
  }
  console.log(JSON.stringify(out, null, 2));
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[tri-agent-bridge install] error: ${err?.message || err}`);
    process.exit(1);
  });
}
