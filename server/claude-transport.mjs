import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { canonicalLocalSocket } from './local-socket.mjs';
import { readJsonlTail, resolveKernelWindowsDirectory } from './file-utils.mjs';

/**
 * Native Claude Desktop Code / Claude Code CLI session inbox transport.
 * Adapted from KeeVeeG/codex-claude-desktop-bridge 0.4.2 (MIT).
 *
 * Security invariants (H1, H4, H6):
 * - Default wire mode is 'prompting' (omits from-mode="bypass").
 * - ONLY emits from-mode="bypass" when explicitly verified as 'bypass' via verifySenderMode.
 * - Re-verifies recipient identity, sender mode stamp, and project policy immediately before writing bytes.
 * - Never bypasses Claude Desktop's inbound hold controls.
 */

const MAX_FRAME_CHARS = 1_048_576;
const MAX_CONNECTION_MS = 10_000;
const CLAUDE_PEER_TAG = 'cross-session-message';
export const CLAUDE_ENTRYPOINTS = new Set(['claude-desktop', 'cli', 'sdk-cli', 'claude-vscode']);
const RESOLVED_SESSION = Symbol('resolvedClaudeSession');
const DEFAULT_MCP_SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'mcp.mjs');
const FORBIDDEN_CMD_METACHARS_RE = /[&|;<>^%\r\n\0]/;
const NUMERIC_FILETIME_RE = /^[0-9]+$/;

function resolveKernelPowerShellPath(windowsDir = resolveKernelWindowsDirectory()) {
  if (!windowsDir) return null;
  const candidate = path.win32.join(windowsDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    if (fs.statSync(candidate).isFile()) return candidate;
  } catch {
    // fallback below only when running in synthetic non-Windows test fixtures
  }
  return null;
}

/**
 * Build Claude native inbox XML frame.
 * Escapes BOTH opening and closing <cross-session-message> tags inside message body (H5).
 * Defaults to 'prompting' (omits from-mode="bypass") so unverified callers NEVER falsely claim bypass (H4).
 */
export function buildClaudePeerContent(message, senderName, mode = 'prompting') {
  const safeName = String(senderName || 'Tri-Agent Bridge')
    .replace(/["<>\r\n\0]/g, ' ')
    .trim()
    .slice(0, 64);
  const nameAttr = safeName ? ` from-name="${safeName}"` : '';
  const body = String(message).replace(/<(\/?)(cross-session-message)\b/gi, '<\\$1$2');
  const modeAttr = mode === 'bypass' ? ' from-mode="bypass"' : '';
  return `<${CLAUDE_PEER_TAG}${nameAttr}${modeAttr}>\n${body}\n</${CLAUDE_PEER_TAG}>`;
}

function getClaudeConfigDir(overrideDir = null) {
  return path.resolve(overrideDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
}

function registryLocation(registryDir) {
  const directory = path.resolve(registryDir || path.join(getClaudeConfigDir(), 'sessions'));
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Claude session registry must be a real directory.');
  }
  return directory;
}

function readRegularJson(file, maxBytes) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes) {
    throw new Error('Claude registry entry is not a regular file of expected size.');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > maxBytes) {
      throw new Error('Claude registry entry changed while opened.');
    }
    const data = Buffer.allocUnsafe(maxBytes + 1);
    const bytesRead = fs.readSync(fd, data, 0, data.length, 0);
    if (bytesRead > maxBytes) throw new Error('Claude registry entry exceeds size limit.');
    const value = JSON.parse(data.subarray(0, bytesRead).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Invalid Claude registry entry.');
    }
    return value;
  } finally {
    fs.closeSync(fd);
  }
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function assertClaudeProcessIdentity(
  record,
  { platform = process.platform, hostName = os.hostname(), spawn = spawnSync } = {},
) {
  if (!['win32', 'darwin'].includes(platform)) {
    throw new Error('Verified Claude process identity is supported only on Windows and macOS.');
  }
  const expectedDomain = platform === 'win32' ? `win32:${hostName.toLowerCase()}` : 'darwin';
  if (
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0 ||
    record.pidDomain !== expectedDomain ||
    typeof record.procStart !== 'string' ||
    !record.procStart ||
    (platform === 'win32' && !/^[0-9]+$/.test(record.procStart))
  ) {
    throw new Error('Claude session belongs to a different process namespace or has invalid metadata.');
  }

  const psExe = platform === 'win32' ? resolveKernelPowerShellPath() || 'powershell.exe' : null;
  const result =
    platform === 'win32'
      ? spawn(
          psExe,
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `(Get-Process -Id ${record.pid} -ErrorAction Stop).StartTime.ToFileTimeUtc().ToString()`,
          ],
          { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 16384 },
        )
      : spawn('/bin/ps', ['-o', 'lstart=', '-p', String(record.pid)], {
          encoding: 'utf8',
          timeout: 1000,
          maxBuffer: 16384,
          env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
        });

  if (result.error || result.status !== 0 || typeof result.stdout !== 'string' || result.stdout.trim() !== record.procStart) {
    throw new Error('Claude session is offline or its process identity changed. Reopen that Claude Code session.');
  }
}

function toSafeMetadata(record) {
  return {
    session_id: record.sessionId,
    pid: record.pid,
    name: record.name ?? '',
    cwd: record.cwd ?? '',
    status: record.status ?? 'unknown',
    version: record.version ?? '',
    entrypoint: record.entrypoint,
    host_session_id: record.hostSessionId ?? null,
    procStart: record.procStart,
    pidDomain: record.pidDomain,
  };
}

function readNativeRecords(directory) {
  const records = [];
  for (const filename of fs.readdirSync(directory)) {
    const match = /^([1-9][0-9]*)\.json$/.exec(filename);
    if (!match) continue;
    let record;
    try {
      record = readRegularJson(path.join(directory, filename), 65_536);
    } catch {
      continue;
    }
    if (record.pid !== Number(match[1]) || !Number.isSafeInteger(record.pid) || record.pid <= 0) continue;
    if (!CLAUDE_ENTRYPOINTS.has(record.entrypoint)) continue;
    if (typeof record.sessionId !== 'string' || !record.sessionId.trim()) continue;
    if (typeof record.procStart !== 'string' || !record.procStart || typeof record.pidDomain !== 'string') continue;
    if (!canonicalLocalSocket(record.messagingSocketPath) || !processIsAlive(record.pid)) continue;
    records.push(record);
  }
  return records;
}

export function discoverClaudeSessions({ registryDir } = {}) {
  let directory;
  try {
    directory = registryLocation(registryDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  return readNativeRecords(directory).map((rec) => {
    const { procStart: _p, pidDomain: _d, ...safe } = toSafeMetadata(rec);
    return safe;
  });
}

function sameIdentity(a, b) {
  return (
    (a.sessionId ?? a.session_id) === (b.sessionId ?? b.session_id) &&
    a.pid === b.pid &&
    a.entrypoint === b.entrypoint &&
    a.procStart === b.procStart &&
    a.pidDomain === b.pidDomain &&
    canonicalLocalSocket(a.messagingSocketPath ?? a.socketPath) ===
      canonicalLocalSocket(b.messagingSocketPath ?? b.socketPath)
  );
}

export function resolveClaudeSession(
  sessionId,
  { registryDir, skipProcessCheck = false, processCheckOptions = {} } = {},
) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('An explicit Claude session_id is required.');
  }
  const directory = registryLocation(registryDir);
  const records = readNativeRecords(directory).filter((r) => r.sessionId === sessionId);
  if (records.length === 0) {
    throw new Error(`Claude session "${sessionId}" is unavailable or has no live inbox.`);
  }
  if (records.length !== 1) {
    throw new Error('Multiple live processes claim this Claude session_id. Close duplicates first.');
  }
  const record = records[0];
  if (!skipProcessCheck) {
    assertClaudeProcessIdentity(record, processCheckOptions);
  }

  const socketPath = canonicalLocalSocket(record.messagingSocketPath);
  const keyHash = createHash('sha256').update(socketPath).digest('hex');
  let key;
  try {
    key = readRegularJson(path.join(directory, `${record.pid}.${keyHash}.key`), 4096);
  } catch {
    throw new Error('Selected Claude session has no readable inbox key. Reopen that Claude Code session.');
  }
  if (
    typeof key.peerToken !== 'string' ||
    !/^[a-f0-9]{32}$/.test(key.peerToken) ||
    (key.procStartFt ?? key.procStart) !== record.procStart ||
    key.pidDomain !== record.pidDomain
  ) {
    throw new Error('Claude inbox key does not match the selected session process.');
  }

  const current = readRegularJson(path.join(directory, `${record.pid}.json`), 65_536);
  if (!sameIdentity(current, record) || !processIsAlive(record.pid)) {
    throw new Error('Claude session changed while resolving its inbox. Refresh sessions and retry.');
  }

  const endpoint = Object.freeze({
    ...toSafeMetadata(record),
    socketPath,
    token: key.peerToken,
  });
  return {
    ...endpoint,
    [RESOLVED_SESSION]: Object.freeze({ directory, endpoint, skipProcessCheck, processCheckOptions }),
  };
}

const pinnedCmdWrapperStartByPid = new Map();
const verifiedCmdWrapperCache = new Map();
let cachedSelfStartFileTimeUtc = null;

function normalizeWinPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let s = rawPath.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).trim();
  if (!s) return '';
  const unified = s.replace(/\//g, '\\');
  try {
    if (path.win32.isAbsolute(unified) && fs.existsSync(unified)) {
      return fs.realpathSync.native(unified).replace(/\//g, '\\').toLowerCase();
    }
  } catch {
    // fall back to lexical win32 resolution
  }
  return path.win32.resolve(unified).replace(/\//g, '\\').toLowerCase();
}

function sameNormalizedWinPath(a, b) {
  const na = normalizeWinPath(a);
  const nb = normalizeWinPath(b);
  return Boolean(na && nb && na === nb);
}

function normalizeArgToken(token) {
  if (typeof token !== 'string') return '';
  let s = token.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  if (/^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\')) {
    return normalizeWinPath(s);
  }
  return s.toLowerCase();
}

function tokenizeStrictWindowsArgs(input) {
  const tokens = [];
  let current = '';
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      hasToken = true;
      continue;
    }
    if (!inQuotes && (ch === ' ' || ch === '\t')) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (inQuotes) return null; // unclosed quote
  if (hasToken) tokens.push(current);
  return tokens;
}

function splitFirstToken(str) {
  const trimmed = str.trimStart();
  if (!trimmed) return null;
  let token = '';
  let inQuotes = false;
  let i = 0;
  for (; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === ' ' || ch === '\t')) break;
    token += ch;
  }
  if (inQuotes || !token) return null;
  return { token, rest: trimmed.slice(i).trimStart() };
}

function matchExpectedCommandTokens(tokens, { expectedExecPath, expectedScriptPath, expectedArgs }) {
  if (!Array.isArray(tokens)) return false;
  if (tokens.length !== 2 + expectedArgs.length) return false;
  if (!sameNormalizedWinPath(tokens[0], expectedExecPath)) return false;
  if (!sameNormalizedWinPath(tokens[1], expectedScriptPath)) return false;
  for (let i = 0; i < expectedArgs.length; i++) {
    if (normalizeArgToken(tokens[2 + i]) !== normalizeArgToken(String(expectedArgs[i]))) {
      return false;
    }
  }
  return true;
}

/**
 * Strictly verify that a `cmd.exe` command line is an exact 1-hop `/c` invocation of
 * `<expectedExecPath> <expectedScriptPath> <...expectedArgs>` with zero extra tokens
 * and zero shell command separators / metacharacters (`&`, `|`, `;`, `<`, `>`, `^`, `%`).
 */
export function parseAndVerifyCmdWrapperCommandLine(
  commandLine,
  {
    windowsDir = resolveKernelWindowsDirectory(),
    expectedExecPath = process.execPath,
    expectedScriptPath = DEFAULT_MCP_SCRIPT_PATH,
    expectedArgs = process.argv.slice(2),
  } = {},
) {
  if (typeof commandLine !== 'string' || !commandLine.trim()) return { ok: false, reason: 'empty_command_line' };
  if (FORBIDDEN_CMD_METACHARS_RE.test(commandLine)) return { ok: false, reason: 'forbidden_metacharacters' };
  if (!windowsDir || !expectedExecPath || !expectedScriptPath) return { ok: false, reason: 'missing_expected_paths' };

  const first = splitFirstToken(commandLine);
  if (!first) return { ok: false, reason: 'malformed_cmd_token' };
  const expectedCmdExe = path.win32.resolve(windowsDir, 'System32', 'cmd.exe').toLowerCase();
  const cmdTokenLower = first.token.trim().toLowerCase();
  const validCmdToken =
    cmdTokenLower === 'cmd' ||
    cmdTokenLower === 'cmd.exe' ||
    sameNormalizedWinPath(first.token, expectedCmdExe);
  if (!validCmdToken) return { ok: false, reason: 'unexpected_cmd_token' };

  const second = splitFirstToken(first.rest);
  if (!second || second.token.toLowerCase() !== '/c') {
    return { ok: false, reason: 'missing_or_invalid_slash_c' };
  }

  const remainder = second.rest.trim();
  if (!remainder) return { ok: false, reason: 'empty_payload' };

  const expected = {
    expectedExecPath,
    expectedScriptPath,
    expectedArgs: Array.isArray(expectedArgs) ? expectedArgs : [],
  };

  // Try direct tokenization first (standard `cmd /c "F:\...\node.exe" "C:\...\mcp.mjs" --host claude`).
  const directTokens = tokenizeStrictWindowsArgs(remainder);
  if (matchExpectedCommandTokens(directTokens, expected)) {
    return { ok: true, tokens: directTokens };
  }

  // Also allow standard `cmd /c` single outer-quote wrapping (e.g. `cmd /c ""F:\...\node.exe" "C:\...\mcp.mjs" --host claude"`).
  if (remainder.startsWith('"') && remainder.endsWith('"') && remainder.length >= 2) {
    const innerTokens = tokenizeStrictWindowsArgs(remainder.slice(1, -1));
    if (matchExpectedCommandTokens(innerTokens, expected)) {
      return { ok: true, tokens: innerTokens };
    }
  }

  return { ok: false, reason: 'token_mismatch' };
}

export function inspectWindowsProcess(pid, { spawn = spawnSync, windowsDir = resolveKernelWindowsDirectory() } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const psExe = resolveKernelPowerShellPath(windowsDir);
  if (!psExe && spawn === spawnSync) return null;
  const res = spawn(
    psExe || 'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop; ` +
        `if (-not $p) { exit 1 }; ` +
        `$gp = Get-Process -Id ${pid} -ErrorAction Stop; ` +
        `@{ ProcessId = $p.ProcessId; ParentProcessId = $p.ParentProcessId; ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine; CreationFileTimeUtc = $gp.StartTime.ToFileTimeUtc().ToString() } | ConvertTo-Json -Compress`,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 32768 },
  );
  if (res.error || res.status !== 0 || typeof res.stdout !== 'string' || !res.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(res.stdout.trim());
    return {
      pid: Number(parsed.ProcessId ?? pid),
      parentPid: Number(parsed.ParentProcessId),
      executablePath: typeof parsed.ExecutablePath === 'string' ? parsed.ExecutablePath : '',
      commandLine: typeof parsed.CommandLine === 'string' ? parsed.CommandLine : '',
      creationFileTimeUtc: typeof parsed.CreationFileTimeUtc === 'string' ? parsed.CreationFileTimeUtc.trim() : '',
    };
  } catch {
    return null;
  }
}

export function getWindowsProcessStartFileTimeUtc(
  pid,
  { spawn = spawnSync, windowsDir = resolveKernelWindowsDirectory() } = {},
) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (!processIsAlive(pid)) return null;
  const psExe = resolveKernelPowerShellPath(windowsDir);
  if (!psExe && spawn === spawnSync) return null;
  const res = spawn(
    psExe || 'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc().ToString()`,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 16384 },
  );
  if (res.error || res.status !== 0 || typeof res.stdout !== 'string') return null;
  const value = res.stdout.trim();
  return NUMERIC_FILETIME_RE.test(value) ? value : null;
}

function getCurrentProcessStartFileTimeUtc({ platform = process.platform, windowsDir = resolveKernelWindowsDirectory() } = {}) {
  if (platform !== 'win32') return null;
  // Review fix #1: NEVER cache null on transient lookup failure; only cache verified numeric FILETIME.
  if (cachedSelfStartFileTimeUtc) return cachedSelfStartFileTimeUtc;
  const start = getWindowsProcessStartFileTimeUtc(process.pid, { windowsDir });
  if (start) {
    cachedSelfStartFileTimeUtc = start;
    return start;
  }
  return null;
}

/**
 * Pure verification of a single-hop Windows `System32\cmd.exe /c` wrapper process.
 * Enforces ALL conditions fail-closed:
 * 1. `executablePath` matches kernel-resolved `<SystemRoot>\System32\cmd.exe`
 * 2. `commandLine` parses strictly to `/c <execPath> <mcp.mjs> <...argv>` (no extra tokens beyond argv, zero shell metachars)
 * 3. `creationFileTimeUtc` and `selfStartTime` are BOTH present, numeric, monotonic
 *    (`claude.procStart <= cmdStart <= selfStart`), and match any previously pinned start time (anti-PID-reuse).
 * 4. `parentPid` matches the registered Claude Code session PID (strictly 1 hop).
 */
export function verifyClaudeCmdWrapperProcess(
  wrapperInfo,
  {
    claudeRecord = null,
    windowsDir = resolveKernelWindowsDirectory(),
    expectedExecPath = process.execPath,
    expectedScriptPath = DEFAULT_MCP_SCRIPT_PATH,
    expectedArgs = process.argv.slice(2),
    selfStartTime = null,
    expectedCreationFileTimeUtc = null,
  } = {},
) {
  if (!wrapperInfo || typeof wrapperInfo !== 'object' || !windowsDir) return { ok: false, reason: 'missing_info' };
  if (!Number.isSafeInteger(wrapperInfo.parentPid) || wrapperInfo.parentPid <= 0) {
    return { ok: false, reason: 'invalid_grandparent_pid' };
  }
  const expectedCmdExe = path.win32.resolve(windowsDir, 'System32', 'cmd.exe').toLowerCase();
  const actualExe =
    typeof wrapperInfo.executablePath === 'string' && wrapperInfo.executablePath.trim()
      ? normalizeWinPath(wrapperInfo.executablePath)
      : '';
  if (actualExe !== expectedCmdExe) return { ok: false, reason: 'non_system32_cmd' };

  const cmdCheck = parseAndVerifyCmdWrapperCommandLine(wrapperInfo.commandLine, {
    windowsDir,
    expectedExecPath,
    expectedScriptPath,
    expectedArgs,
  });
  if (!cmdCheck.ok) return { ok: false, reason: cmdCheck.reason };

  const cmdStart = typeof wrapperInfo.creationFileTimeUtc === 'string' ? wrapperInfo.creationFileTimeUtc.trim() : '';
  if (!NUMERIC_FILETIME_RE.test(cmdStart)) {
    return { ok: false, reason: 'missing_cmd_start_time' };
  }
  if (expectedCreationFileTimeUtc && cmdStart !== expectedCreationFileTimeUtc) {
    return { ok: false, reason: 'cmd_pid_reused' };
  }
  // Review fix #1: Fail closed if current node.exe start time is unavailable (never silently skip upper bound).
  if (typeof selfStartTime !== 'string' || !NUMERIC_FILETIME_RE.test(selfStartTime)) {
    return { ok: false, reason: 'missing_self_start_time' };
  }
  if (BigInt(cmdStart) > BigInt(selfStartTime)) {
    return { ok: false, reason: 'cmd_started_after_node' };
  }
  if (claudeRecord) {
    if (wrapperInfo.parentPid !== claudeRecord.pid) {
      return { ok: false, reason: 'grandparent_pid_mismatch' };
    }
    const claudeStart = typeof claudeRecord.procStart === 'string' ? claudeRecord.procStart.trim() : '';
    if (!NUMERIC_FILETIME_RE.test(claudeStart)) {
      return { ok: false, reason: 'invalid_claude_start_time' };
    }
    if (BigInt(cmdStart) < BigInt(claudeStart)) {
      return { ok: false, reason: 'cmd_predates_claude' };
    }
  }
  return { ok: true, actualExe, creationFileTimeUtc: cmdStart };
}

function inspectOrRecheckLiveCmdWrapper(
  cmdPid,
  { windowsDir, inspectParentProcess = null, getProcessStartTime = null } = {},
) {
  if (typeof inspectParentProcess === 'function') {
    return inspectParentProcess(cmdPid);
  }
  // Review fix #2: On cache hit for an already-verified cmd.exe wrapper, perform a lightweight
  // live start-time check (Get-Process only, no CIM/WMI). If the PID vanished or its start time
  // changed (PID reuse), evict immediately and fail closed.
  const cached = verifiedCmdWrapperCache.get(cmdPid);
  if (cached) {
    const liveStart =
      typeof getProcessStartTime === 'function'
        ? getProcessStartTime(cmdPid)
        : getWindowsProcessStartFileTimeUtc(cmdPid, { windowsDir });
    if (!liveStart || liveStart !== cached.creationFileTimeUtc) {
      verifiedCmdWrapperCache.delete(cmdPid);
      return liveStart ? { ...cached, creationFileTimeUtc: liveStart } : null;
    }
    return cached;
  }
  return inspectWindowsProcess(cmdPid, { windowsDir });
}

/**
 * Live re-verification of a `cmd.exe` wrapper attached to a resolved Claude caller endpoint.
 * Called by `checkLiveRegistration` during tracked reply / completion rechecks.
 */
export function assertClaudeCmdWrapperLive(
  cmdWrapper,
  claudeRecord,
  {
    platform = process.platform,
    windowsDir = null,
    inspectParentProcess = null,
    getProcessStartTime = null,
    expectedExecPath = process.execPath,
    expectedScriptPath = DEFAULT_MCP_SCRIPT_PATH,
    expectedArgs = process.argv.slice(2),
    selfStartTime = undefined,
  } = {},
) {
  if (platform !== 'win32') {
    throw new Error('cmd.exe wrapper verification is only valid on Windows.');
  }
  if (!cmdWrapper || !Number.isSafeInteger(cmdWrapper.pid) || cmdWrapper.pid <= 0) {
    throw new Error('Invalid cmd.exe wrapper metadata.');
  }
  const effectiveWinDir = windowsDir || resolveKernelWindowsDirectory();
  const liveInfo = inspectOrRecheckLiveCmdWrapper(cmdWrapper.pid, {
    windowsDir: effectiveWinDir,
    inspectParentProcess,
    getProcessStartTime,
  });
  const effectiveSelfStart =
    selfStartTime !== undefined
      ? selfStartTime
      : getCurrentProcessStartFileTimeUtc({ platform, windowsDir: effectiveWinDir });
  const check = verifyClaudeCmdWrapperProcess(liveInfo, {
    claudeRecord,
    windowsDir: effectiveWinDir,
    expectedExecPath,
    expectedScriptPath,
    expectedArgs,
    selfStartTime: effectiveSelfStart,
    expectedCreationFileTimeUtc: cmdWrapper.creationFileTimeUtc,
  });
  if (!check.ok) {
    throw new Error(`Claude cmd.exe wrapper verification failed (${check.reason}).`);
  }
}

/**
 * Identify the calling Claude Code session from direct parent PID & exported socket.
 * On Windows, if Claude Desktop or an external config sync wrapped the MCP command in `cmd /c`,
 * allows strictly 1 verified hop through kernel-resolved `<SystemRoot>\System32\cmd.exe`
 * whose command line strictly matches `/c <execPath> <mcp.mjs> <...argv>` (no shell metacharacters,
 * no extra tokens beyond process.argv), whose start time satisfies `claude.procStart <= cmdStart <= nodeStart`
 * (fail-closed if any timestamp is missing and pinned against PID reuse), and whose grandparent passes
 * Claude session verification.
 */
export function resolveClaudeCaller({
  registryDir,
  parentPid = process.ppid,
  socketPath = process.env.CLAUDE_CODE_MESSAGING_SOCKET,
  skipProcessCheck = false,
  platform = process.platform,
  inspectParentProcess = null,
  getProcessStartTime = null,
  windowsDir = null,
  expectedExecPath = process.execPath,
  expectedScriptPath = DEFAULT_MCP_SCRIPT_PATH,
  expectedArgs = process.argv.slice(2),
  selfStartTime = undefined,
} = {}) {
  let directory;
  try {
    directory = registryLocation(registryDir);
  } catch {
    return null;
  }
  const ownSocket = socketPath === undefined ? null : canonicalLocalSocket(socketPath);
  if (socketPath !== undefined && !ownSocket) return null;
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return null;

  const records = readNativeRecords(directory);
  const findByPid = (pid) =>
    records.filter((rec) => rec.pid === pid && (!ownSocket || canonicalLocalSocket(rec.messagingSocketPath) === ownSocket));

  let matches = findByPid(parentPid);
  let verifiedCmdWrapper = null;

  if (matches.length !== 1 && platform === 'win32') {
    const effectiveWinDir = windowsDir || resolveKernelWindowsDirectory();
    const parentInfo = inspectOrRecheckLiveCmdWrapper(parentPid, {
      windowsDir: effectiveWinDir,
      inspectParentProcess,
      getProcessStartTime,
    });

    const effectiveSelfStart =
      selfStartTime !== undefined
        ? selfStartTime
        : getCurrentProcessStartFileTimeUtc({ platform, windowsDir: effectiveWinDir });

    const pinnedStart = typeof inspectParentProcess === 'function' ? null : pinnedCmdWrapperStartByPid.get(parentPid) || null;

    if (parentInfo && Number.isSafeInteger(parentInfo.parentPid) && parentInfo.parentPid > 0) {
      const gpCandidates = findByPid(parentInfo.parentPid);
      if (gpCandidates.length === 1) {
        const check = verifyClaudeCmdWrapperProcess(parentInfo, {
          claudeRecord: gpCandidates[0],
          windowsDir: effectiveWinDir,
          expectedExecPath,
          expectedScriptPath,
          expectedArgs,
          selfStartTime: effectiveSelfStart,
          expectedCreationFileTimeUtc: pinnedStart,
        });
        if (check.ok) {
          if (typeof inspectParentProcess !== 'function') {
            if (!pinnedStart) pinnedCmdWrapperStartByPid.set(parentPid, check.creationFileTimeUtc);
            verifiedCmdWrapperCache.set(parentPid, Object.freeze({ ...parentInfo, creationFileTimeUtc: check.creationFileTimeUtc }));
          }
          matches = gpCandidates;
          verifiedCmdWrapper = Object.freeze({
            pid: parentPid,
            parentPid: parentInfo.parentPid,
            executablePath: check.actualExe,
            commandLine: parentInfo.commandLine,
            creationFileTimeUtc: check.creationFileTimeUtc,
          });
        }
      }
    }
  }

  if (matches.length !== 1) return null;
  try {
    const resolved = resolveClaudeSession(matches[0].sessionId, { registryDir: directory, skipProcessCheck });
    if (verifiedCmdWrapper) {
      return {
        ...resolved,
        [RESOLVED_SESSION]: resolved[RESOLVED_SESSION],
        cmdWrapper: verifiedCmdWrapper,
      };
    }
    return resolved;
  } catch {
    return null;
  }
}

export async function sendToClaudeSession({
  sessionId,
  message,
  senderName = 'Tri-Agent Bridge',
  verifiedMode = 'prompting',
  verifySenderMode = null,
  signal = null,
  registryDir = null,
  skipProcessCheck = false,
  processCheckOptions = {},
  beforeWrite = null,
} = {}) {
  if (typeof message !== 'string' || !message.trim()) {
    throw new Error('Claude message must be non-empty text.');
  }
  const baseMode = verifiedMode === 'bypass' ? 'bypass' : 'prompting';
  const resolved = resolveClaudeSession(sessionId, { registryDir, skipProcessCheck, processCheckOptions });
  const { socketPath, token } = resolved;
  const meta = resolved[RESOLVED_SESSION];

  const messageId = randomUUID();
  const authLine = JSON.stringify({ type: 'auth', token });
  const buildMessageLine = (mode) =>
    JSON.stringify({
      type: 'user',
      uuid: messageId,
      priority: 'next',
      from: senderName,
      session_id: sessionId,
      message: { role: 'user', content: buildClaudePeerContent(message, senderName, mode) },
    });

  // Validate size with worst-case bypass label
  if (authLine.length + buildMessageLine('bypass').length + 2 > MAX_FRAME_CHARS) {
    throw new Error('Claude message exceeds the 1 MiB inbox transport limit.');
  }

  return new Promise((resolveSend, rejectSend) => {
    let finished = false;
    let writeFinished = false;
    let writeAttempted = false;
    let remoteEnded = false;
    let appliedMode = baseMode;

    const socket = connect({ path: socketPath, allowHalfOpen: true });
    const timeout = setTimeout(() => {
      finish(new Error('Claude inbox connection timed out. Ensure that Claude Code session is open.'));
    }, MAX_CONNECTION_MS);

    function finish(err) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      if (err) {
        err.deliveryUnknown = writeAttempted;
        rejectSend(err);
      } else {
        resolveSend({
          ok: true,
          transport: 'claude_native_inbox',
          session_id: sessionId,
          cwd: resolved.cwd || null,
          entrypoint: resolved.entrypoint,
          wire_mode: appliedMode,
          written_id: messageId,
          acknowledged: false,
          delivery_note:
            'submitted confirms transport write only; Claude Desktop may hold inbound messages per its permission settings and require manual user approval.',
        });
      }
    }

    function onAbort() {
      finish(Object.assign(new Error('Bridge request was cancelled.'), { name: 'AbortError' }));
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }

    socket.on('error', (err) => {
      const code = typeof err.code === 'string' ? err.code : 'CONNECTION_ERROR';
      finish(new Error(`Cannot write to Claude session "${sessionId}" (${code}). Refresh session list if reopened.`));
    });

    socket.once('connect', () => {
      if (finished) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      let line = buildMessageLine(baseMode);
      try {
        const latest = resolveClaudeSession(sessionId, {
          registryDir: meta.directory,
          skipProcessCheck: meta.skipProcessCheck,
          processCheckOptions: meta.processCheckOptions,
        });
        if (!sameIdentity(latest, meta.endpoint) || latest.token !== token) {
          throw new Error('Claude session changed before message write. Refresh sessions and retry.');
        }

        // KeeVeeG stamp-verification loop: sender mode + pre-write project recheck must hold together
        let mode = baseMode;
        for (let attempt = 0; ; attempt++) {
          const verified = verifySenderMode ? verifySenderMode() : null;
          const currentMode = verified ? (typeof verified === 'string' ? verified : verified.mode) : baseMode;
          if (attempt && currentMode !== mode) {
            throw Object.assign(new Error('Sender permission mode changed before write. No message was sent.'), {
              code: 'SENDER_MODE_UNVERIFIED',
            });
          }
          mode = currentMode === 'bypass' ? 'bypass' : 'prompting';
          appliedMode = mode;
          line = buildMessageLine(mode);
          if (beforeWrite) beforeWrite(latest);
          if (typeof verified?.isCurrent !== 'function' || verified.isCurrent()) break;
          if (attempt) {
            throw Object.assign(new Error('Sender record kept changing before write. No message was sent.'), {
              code: 'SENDER_MODE_UNVERIFIED',
            });
          }
        }
      } catch (err) {
        finish(err);
        return;
      }
      if (signal?.aborted) {
        onAbort();
        return;
      }
      writeAttempted = true;
      socket.end(`${authLine}\n${line}\n`);
    });

    socket.once('finish', () => {
      writeFinished = true;
      if (remoteEnded) finish();
    });
    socket.on('data', () => {});
    socket.once('end', () => {
      remoteEnded = true;
      if (writeFinished) finish();
    });
    socket.once('close', (hadError) => {
      if (finished) return;
      if (!hadError && writeFinished && remoteEnded) finish();
      else finish(new Error('Claude inbox closed before the transport write completed.'));
    });
  });
}

function findClaudeTranscriptFile(sessionId, claudeConfigDir) {
  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(String(sessionId || ''))) return null;
  const projectsDir = path.join(getClaudeConfigDir(claudeConfigDir), 'projects');
  if (!fs.existsSync(projectsDir)) return null;
  const targetName = `${sessionId}.jsonl`.toLowerCase();

  let found = null;
  function walk(dir, depth) {
    if (found || depth > 3) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase() === targetName) {
        found = full;
        return;
      }
    }
  }
  walk(projectsDir, 0);
  return found;
}

function extractTextFromClaudeContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block?.type === 'text' && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Fast tail-chunk reader for a Claude Code session JSONL transcript.
 * Enforces `beforeRead(cwd)` BEFORE opening or reading transcript content (H6).
 */
export function readClaudeSessionHistory(
  sessionId,
  { claudeConfigDir = null, registryDir = null, maxMessages = 20, beforeRead = null } = {},
) {
  const liveSessions = discoverClaudeSessions({ registryDir });
  const liveMatch = liveSessions.find((s) => s.session_id === sessionId) || null;
  const targetCwd = liveMatch?.cwd || null;
  if (beforeRead) {
    beforeRead(targetCwd);
  }

  const transcriptPath = findClaudeTranscriptFile(sessionId, claudeConfigDir);
  if (!transcriptPath) {
    return {
      ok: false,
      error: `Transcript file for Claude session "${sessionId}" not found.`,
      session: liveMatch,
    };
  }

  const tail = readJsonlTail(transcriptPath, { maxLines: Math.max(80, maxMessages * 6) });
  const messages = [];
  let inferredCwd = targetCwd;

  for (const line of tail.lines) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (!inferredCwd && typeof evt.cwd === 'string' && evt.cwd) inferredCwd = evt.cwd;
    if (evt.type === 'user' || evt.type === 'assistant') {
      const msgObj = evt.message || evt;
      const role = msgObj.role || evt.type;
      const text = extractTextFromClaudeContent(msgObj.content);
      if (text) {
        messages.push({ role, timestamp: evt.timestamp || null, uuid: evt.uuid || null, text });
      }
    }
  }

  return {
    ok: true,
    transport: 'claude_transcript_tail',
    session_id: sessionId,
    cwd: inferredCwd,
    live: Boolean(liveMatch),
    path: transcriptPath,
    truncated: tail.truncated,
    messages: messages.slice(-Math.max(1, Math.min(Number(maxMessages) || 20, 100))),
  };
}
