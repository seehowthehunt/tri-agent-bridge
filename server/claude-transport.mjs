import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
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

  const result =
    platform === 'win32'
      ? spawn(
          'powershell.exe',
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

const cachedWinParentInfo = new Map();

function inspectWindowsParentProcess(pid, { spawn = spawnSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const res = spawn(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction Stop; ` +
        `@{ ParentProcessId = $p.ParentProcessId; ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine; CreationFileTimeUtc = $p.CreationDate.ToUniversalTime().ToFileTimeUtc().ToString() } | ConvertTo-Json -Compress`,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 32768 },
  );
  if (res.error || res.status !== 0 || typeof res.stdout !== 'string' || !res.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(res.stdout.trim());
    return {
      parentPid: Number(parsed.ParentProcessId),
      executablePath: typeof parsed.ExecutablePath === 'string' ? parsed.ExecutablePath : '',
      commandLine: typeof parsed.CommandLine === 'string' ? parsed.CommandLine : '',
      creationFileTimeUtc: typeof parsed.CreationFileTimeUtc === 'string' ? parsed.CreationFileTimeUtc : '',
    };
  } catch {
    return null;
  }
}

function isVerifiedCmdMcpWrapper(parentInfo, { windowsDir = resolveKernelWindowsDirectory() } = {}) {
  if (!parentInfo || !windowsDir) return false;
  if (!Number.isSafeInteger(parentInfo.parentPid) || parentInfo.parentPid <= 0) return false;
  const expectedCmd = path.win32.resolve(windowsDir, 'System32', 'cmd.exe').toLowerCase();
  const actualExe = typeof parentInfo.executablePath === 'string' && parentInfo.executablePath.trim()
    ? path.win32.resolve(parentInfo.executablePath.trim()).toLowerCase()
    : '';
  if (actualExe !== expectedCmd) return false;
  const cmdLine = typeof parentInfo.commandLine === 'string' ? parentInfo.commandLine : '';
  if (!/\s\/c\s/i.test(cmdLine)) return false;
  if (!/tri-agent-bridge[\\/]+server[\\/]+mcp\.mjs/i.test(cmdLine)) return false;
  return true;
}

/**
 * Identify the calling Claude Code session from direct parent PID & exported socket.
 * On Windows, if an external sync tool wrapped the MCP command in `cmd /c`, allows strictly
 * 1 verified hop through `<SystemRoot>\System32\cmd.exe` whose command line launches
 * `tri-agent-bridge/server/mcp.mjs` and whose grandparent matches the live Claude session.
 */
export function resolveClaudeCaller({
  registryDir,
  parentPid = process.ppid,
  socketPath = process.env.CLAUDE_CODE_MESSAGING_SOCKET,
  skipProcessCheck = false,
  platform = process.platform,
  inspectParentProcess = null,
  windowsDir = null,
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
  if (matches.length !== 1 && platform === 'win32') {
    let parentInfo;
    if (typeof inspectParentProcess === 'function') {
      parentInfo = inspectParentProcess(parentPid);
    } else {
      if (!cachedWinParentInfo.has(parentPid)) {
        cachedWinParentInfo.set(parentPid, inspectWindowsParentProcess(parentPid));
      }
      parentInfo = cachedWinParentInfo.get(parentPid);
    }
    const effectiveWinDir = windowsDir || resolveKernelWindowsDirectory();
    if (isVerifiedCmdMcpWrapper(parentInfo, { windowsDir: effectiveWinDir })) {
      const gpMatches = findByPid(parentInfo.parentPid).filter((rec) => {
        if (
          typeof parentInfo.creationFileTimeUtc === 'string' &&
          /^[0-9]+$/.test(parentInfo.creationFileTimeUtc) &&
          typeof rec.procStart === 'string' &&
          /^[0-9]+$/.test(rec.procStart)
        ) {
          return BigInt(parentInfo.creationFileTimeUtc) >= BigInt(rec.procStart);
        }
        return true;
      });
      if (gpMatches.length === 1) {
        matches = gpMatches;
      }
    }
  }

  if (matches.length !== 1) return null;
  try {
    return resolveClaudeSession(matches[0].sessionId, { registryDir: directory, skipProcessCheck });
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
