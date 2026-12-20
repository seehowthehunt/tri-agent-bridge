import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getStateDir, readFirstJsonlLine, readJsonlTail, writeJsonAtomic } from './file-utils.mjs';
import { canonicalLocalSocket, isLocalSocketPresent, listLiveWindowsPipes } from './local-socket.mjs';
import { killProcessTree, resolveCodexSpec, runProcess } from './process-utils.mjs';
import {
  buildWsUpgradeRequest,
  encodeWsClose,
  encodeWsPong,
  encodeWsText,
  WsFrameDecoder,
} from './ws-jsonrpc.mjs';

/**
 * Hardened Native Codex Desktop & CLI live transport (H1, H6, M3, M4).
 * - Strict conflict detection in extractCodexThreadIdFromMeta (never falls back to CODEX_THREAD_ID env).
 * - Desktop auto-mode NEVER silently falls back to daemon, NEVER calls thread/resume, NEVER silently steers.
 * - Pre-write beforeWrite() hook enforces project gate recheck immediately before writing bytes.
 * - UUIDv7 fast date-dir lookup for rollout logs before bounded fallback scan.
 * - Strictly zero shell: true spawns.
 */

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_HOSTS = 16;
const HOST_FILE_NAME = 'codex-host.json';
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;

function getHostRegistryPaths(stateDir = null) {
  const primary = path.join(getStateDir(stateDir), HOST_FILE_NAME);
  const fallbacks = [
    path.join(os.homedir(), '.local', 'share', 'codex-claude-desktop-bridge', 'codex-host.json'),
  ].filter((p) => path.resolve(p).toLowerCase() !== path.resolve(primary).toLowerCase());
  return { primary, fallbacks };
}

/**
 * Extract per-call Codex thread_id from trusted MCP `_meta` with strict conflict detection (H1).
 * Throws if two metadata fields disagree; returns null if absent (NEVER reads CODEX_THREAD_ID env).
 */
export function extractCodexThreadIdFromMeta(meta = {}) {
  if (!meta || typeof meta !== 'object') return null;
  let turn = meta['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try {
      turn = JSON.parse(turn);
    } catch {
      throw new Error('Malformed x-codex-turn-metadata in Codex call.');
    }
  }
  const rawCandidates = [
    turn?.thread_id,
    meta['openai/threadId'],
    meta['openai/thread_id'],
    meta['codex/threadId'],
    meta.codexThreadId,
    meta.codex_thread_id,
    meta.threadId,
    meta.thread_id,
    meta.thread?.id,
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => v.trim());

  if (rawCandidates.length === 0) return null;
  const unique = new Set(rawCandidates.map((id) => id.toLowerCase()));
  if (unique.size > 1) {
    throw new Error('Conflicting Codex thread IDs in MCP call metadata; refusing ambiguous sender identity.');
  }
  return rawCandidates[0];
}

function readHostRecordsFromFile(filePath) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) return [];
  } catch {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const rawList = [parsed, ...(Array.isArray(parsed.hosts) ? parsed.hosts : [])];
  return rawList
    .filter((h) => h && typeof h === 'object' && canonicalLocalSocket(h.pipePath || h.socketPath))
    .map((h) => ({
      schemaVersion: 1,
      pipePath: h.pipePath || h.socketPath,
      threadId: typeof h.threadId === 'string' ? h.threadId : '',
      pid: h.pid || 0,
      publishedAt: h.publishedAt || h.updatedAt || 0,
    }));
}

export function getCodexDesktopHosts({
  stateDir = null,
  includeDead = false,
  includeFallbackRegistries = stateDir == null,
} = {}) {
  const { primary, fallbacks } = getHostRegistryPaths(stateDir);
  const files = includeFallbackRegistries ? [primary, ...fallbacks] : [primary];

  const seen = new Set();
  const all = [];
  for (let i = 0; i < files.length; i++) {
    const isPrimary = i === 0;
    const records = readHostRecordsFromFile(files[i]).sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
    for (const h of records) {
      const key = `${String(h.pipePath).toLowerCase()}\0${h.threadId || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push({ ...h, _primary: isPrimary });
    }
  }
  all.sort((a, b) => Number(b._primary) - Number(a._primary) || (b.publishedAt || 0) - (a.publishedAt || 0));

  if (includeDead) return all;
  let cachedPipes = null;
  if (process.platform === 'win32') {
    try {
      cachedPipes = listLiveWindowsPipes();
    } catch {
      cachedPipes = null;
    }
  }
  return all.filter((h) => isLocalSocketPresent(h.pipePath, cachedPipes) !== false);
}

export function publishCodexDesktopHost({ stateDir = null, pipePath, threadId = '', pid = process.pid } = {}) {
  if (!canonicalLocalSocket(pipePath)) return null;
  const cleanThreadId = typeof threadId === 'string' ? threadId.trim() : '';
  const { primary } = getHostRegistryPaths(stateDir);

  const existing = getCodexDesktopHosts({ stateDir, includeDead: false, includeFallbackRegistries: false });
  const allRecorded = getCodexDesktopHosts({ stateDir, includeDead: true, includeFallbackRegistries: false });
  const lastKnownThreadId = existing.find((h) => h.threadId)?.threadId || allRecorded.find((h) => h.threadId)?.threadId || '';
  const effectiveThreadId = cleanThreadId || lastKnownThreadId;
  const record = {
    schemaVersion: 1,
    pipePath,
    threadId: effectiveThreadId,
    pid,
    publishedAt: Date.now(),
  };

  let cachedPipes = null;
  if (process.platform === 'win32') {
    try {
      cachedPipes = listLiveWindowsPipes();
    } catch {
      cachedPipes = null;
    }
  }

  const key = (h) => `${String(h.pipePath).toLowerCase()}\0${h.threadId || ''}`;
  const deduped = [
    record,
    ...existing.filter((h) => {
      if (key(h) === key(record)) return false;
      if (String(h.pipePath).toLowerCase() === String(record.pipePath).toLowerCase() && !h.threadId) return false;
      return isLocalSocketPresent(h.pipePath, cachedPipes) !== false;
    }),
  ].slice(0, MAX_HOSTS);

  writeJsonAtomic(primary, { ...record, hosts: deduped.slice(1) });
  return record;
}

export function encodePipeFrame(message) {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  if (payload.length > MAX_FRAME_BYTES) throw new Error('Pipe JSON-RPC request exceeds 8 MiB.');
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

export function desktopPipeRequest(
  pipePath,
  method,
  params,
  { timeoutMs = 15000, mutating = false, signal = null, beforeWrite = null } = {},
) {
  if (!pipePath) return Promise.reject(new Error('Codex Desktop pipe path is required.'));
  const id = 1;
  const frame = encodePipeFrame({ id, jsonrpc: '2.0', method, params });

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipePath);
    let pending = Buffer.alloc(0);
    let finished = false;
    let submitted = false;

    const timer = setTimeout(() => {
      const err = new Error(
        submitted
          ? `Codex Desktop did not answer "${method}" within ${timeoutMs}ms.`
          : `Codex Desktop did not accept connection within ${timeoutMs}ms.`,
      );
      err.code = 'DESKTOP_TIMEOUT';
      if (mutating && submitted) err.deliveryUnknown = true;
      finish(err);
    }, timeoutMs);

    function finish(err, result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      if (err) reject(err);
      else resolve(result);
    }

    function onAbort() {
      const err = Object.assign(new Error('Bridge request was cancelled.'), { name: 'AbortError' });
      if (mutating && submitted) err.deliveryUnknown = true;
      finish(err);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }

    socket.on('connect', () => {
      if (finished) return;
      if (beforeWrite) {
        try {
          beforeWrite();
        } catch (err) {
          finish(err);
          return;
        }
      }
      submitted = true;
      socket.write(frame);
    });

    socket.on('error', (err) => {
      if (err.code === 'ENOENT') {
        const e = new Error('Codex Desktop pipe endpoint no longer exists (Desktop may have restarted).');
        e.code = 'ENDPOINT_GONE';
        finish(e);
        return;
      }
      if (mutating && submitted) err.deliveryUnknown = true;
      finish(err);
    });

    socket.on('close', () => {
      if (!finished) {
        const err = new Error('Codex Desktop closed its pipe connection before replying.');
        if (mutating && submitted) err.deliveryUnknown = true;
        finish(err);
      }
    });

    socket.on('data', (chunk) => {
      if (finished) return;
      pending = Buffer.concat([pending, chunk]);
      while (!finished && pending.length >= 4) {
        const length = pending.readUInt32LE(0);
        if (length === 0 || length > MAX_FRAME_BYTES) {
          const err = new Error('Codex Desktop returned an invalid frame length.');
          if (mutating && submitted) err.deliveryUnknown = true;
          finish(err);
          return;
        }
        if (pending.length < length + 4) return;
        const payload = pending.subarray(4, length + 4);
        pending = pending.subarray(length + 4);
        let response;
        try {
          response = JSON.parse(payload.toString('utf8'));
        } catch {
          const err = new Error('Codex Desktop returned invalid JSON.');
          if (mutating && submitted) err.deliveryUnknown = true;
          finish(err);
          return;
        }
        if (!response || typeof response !== 'object' || Object.hasOwn(response, 'method') || response.id !== id) continue;
        if (response.error) {
          const err = new Error(response.error.message || 'Codex Desktop RPC error');
          err.rpcCode = response.error.code;
          if (mutating && submitted && response.error.code !== -32602 && response.error.code !== -32601) {
            err.deliveryUnknown = true;
          }
          finish(err);
          return;
        }
        finish(null, response.result);
      }
    });
  });
}

async function listDesktopTools(pipePath, { timeoutMs = 10000, signal = null } = {}) {
  const result = await desktopPipeRequest(pipePath, 'tools/list', { threadStartKind: 'all' }, { timeoutMs, signal });
  if (!Array.isArray(result?.tools)) throw new Error('Codex Desktop returned no usable app-tools catalog.');
  return result.tools;
}

function findLocalMessageTool(catalog) {
  return catalog.find((tool) => {
    const fields = tool?.inputSchema?.properties;
    return (
      tool?.name === 'send_message_to_thread' &&
      typeof tool.namespace === 'string' &&
      tool.namespace &&
      ['threadId', 'prompt', 'hostId'].every((k) => fields?.[k]?.type === 'string')
    );
  });
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Locate Codex rollout JSONL file safely:
 * - For UUIDv7 IDs: checks exact creation date ±1 day directories first (O(1), no full-tree scan).
 * - For non-UUIDv7 IDs: bounded scan only if strict UUID pattern matches.
 */
function findRolloutPath(threadId, codexHome = null) {
  if (typeof threadId !== 'string' || !/^[0-9a-f-]{8,64}$/i.test(threadId)) return null;
  const home = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const sessionsDir = path.join(home, 'sessions');
  if (!fs.existsSync(sessionsDir)) return null;

  const targetSuffix = `-${threadId.toLowerCase()}.jsonl`;

  if (UUID_V7.test(threadId)) {
    const created = parseInt(threadId.replaceAll('-', '').slice(0, 12), 16);
    for (const offset of [0, -DAY_MS, DAY_MS]) {
      const d = new Date(created + offset);
      const dir = path.join(sessionsDir, String(d.getFullYear()), pad2(d.getMonth() + 1), pad2(d.getDate()));
      try {
        for (const name of fs.readdirSync(dir)) {
          if (name.startsWith('rollout-') && name.toLowerCase().endsWith(targetSuffix)) {
            return path.join(dir, name);
          }
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  let foundPath = null;
  let dirsVisited = 0;
  function search(dir, depth) {
    if (foundPath || depth > 4 || dirsVisited > 120) return;
    dirsVisited++;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) search(full, depth + 1);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(targetSuffix)) {
        foundPath = full;
        return;
      }
    }
  }
  search(sessionsDir, 0);
  return foundPath;
}

const ROLLOUT_UUID_SUFFIX_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/**
 * Bounded O(1)-ish lookup of the newest local Codex rollout thread UUID.
 * Used strictly as a read-only routing `contextThreadId` for `list_threads` when Codex Desktop
 * has just restarted and `codex-host.json` has not yet captured a threadId from MCP `_meta`.
 * NEVER used as caller identity.
 */
export function findLatestRolloutThreadId(codexHome = null) {
  const home = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const sessionsDir = path.join(home, 'sessions');
  if (!fs.existsSync(sessionsDir)) return null;

  const listDirsDesc = (dir) => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^[0-9]{2,4}$/.test(e.name))
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a));
    } catch {
      return [];
    }
  };

  let dayDirsChecked = 0;
  for (const year of listDirsDesc(sessionsDir).slice(0, 3)) {
    const yearDir = path.join(sessionsDir, year);
    for (const month of listDirsDesc(yearDir).slice(0, 4)) {
      const monthDir = path.join(yearDir, month);
      for (const day of listDirsDesc(monthDir)) {
        if (++dayDirsChecked > 10) return null;
        const dayDir = path.join(monthDir, day);
        try {
          const files = fs
            .readdirSync(dayDir)
            .filter((name) => name.startsWith('rollout-') && ROLLOUT_UUID_SUFFIX_RE.test(name))
            .sort((a, b) => b.localeCompare(a));
          for (const name of files) {
            const m = ROLLOUT_UUID_SUFFIX_RE.exec(name);
            if (m) return m[1];
          }
        } catch {
          continue;
        }
      }
    }
  }
  return null;
}

export async function listDesktopThreadsForHost(
  host,
  { limit = 30, timeoutMs = 10000, contextThreadId = null, signal = null } = {},
) {
  if (!host?.pipePath) return null;
  const effectiveThreadId = host.threadId || contextThreadId || '';
  if (!effectiveThreadId) return null;
  const clampedLimit = Math.max(1, Math.min(Number(limit) || 30, 50));

  const catalog = await listDesktopTools(host.pipePath, { timeoutMs, signal });
  const listTool = catalog.find((t) => t?.name === 'list_threads' && typeof t.namespace === 'string' && t.namespace);
  if (!listTool) return null;

  const result = await desktopPipeRequest(
    host.pipePath,
    'tools/call',
    {
      arguments: { limit: clampedLimit },
      callerSource: 'codex',
      namespace: listTool.namespace,
      tool: listTool.name,
      threadId: effectiveThreadId,
      callId: `bridge-list-${randomUUID()}`,
      turnId: `bridge-list-${randomUUID()}`,
    },
    { timeoutMs, signal },
  );

  if (!result?.success || !Array.isArray(result.contentItems)) return null;
  let listing = null;
  for (const item of result.contentItems) {
    if (item?.type !== 'inputText' || typeof item.text !== 'string') continue;
    try {
      const parsed = JSON.parse(item.text);
      if (Array.isArray(parsed?.threads)) {
        listing = parsed;
        break;
      }
    } catch {
      // ignore non-JSON content items
    }
  }
  if (!listing) return null;

  const seen = new Set();
  const threads = [];
  for (const group of [listing.pinnedThreads || [], listing.threads || []]) {
    for (const item of group) {
      const id = item?.id || item?.threadId;
      if (!id || seen.has(id)) continue;
      if (item.kind && item.kind !== 'codex') continue;
      if (item.hostId != null && item.hostId !== 'local') continue;
      seen.add(id);
      threads.push({
        thread_id: id,
        title: typeof item.title === 'string' && item.title.trim() ? item.title : '(untitled)',
        cwd: typeof item.cwd === 'string' ? item.cwd : null,
        status: typeof item.status === 'string' ? item.status : 'unknown',
        updated_at: item.updatedAt || item.updated_at || null,
        source: 'desktop',
      });
    }
  }
  return threads;
}

export async function listDesktopCodexThreads({
  limit = 30,
  timeoutMs = 10000,
  stateDir = null,
  codexHome = null,
  contextThreadId = null,
  signal = null,
} = {}) {
  const hosts = getCodexDesktopHosts({ stateDir });
  if (hosts.length === 0) return null;

  let lastErr = null;
  let sawLivePipeWithoutThreadId = false;
  const clampedLimit = Math.max(1, Math.min(Number(limit) || 30, 50));
  let fallbackTid = contextThreadId || null;
  let fallbackChecked = Boolean(fallbackTid);

  for (const host of hosts) {
    let effectiveContextTid = host.threadId || '';
    if (!effectiveContextTid) {
      if (!fallbackChecked) {
        fallbackChecked = true;
        if (codexHome || stateDir == null) {
          fallbackTid = findLatestRolloutThreadId(codexHome);
        }
      }
      effectiveContextTid = fallbackTid || '';
    }
    if (!effectiveContextTid) {
      sawLivePipeWithoutThreadId = true;
      continue;
    }
    try {
      const threads = await listDesktopThreadsForHost(host, {
        limit: clampedLimit,
        timeoutMs,
        contextThreadId: effectiveContextTid,
        signal,
      });
      if (!threads) continue;
      return { ok: true, transport: 'desktop_pipe', count: threads.length, threads };
    } catch (err) {
      lastErr = err;
    }
  }

  if (lastErr) return { ok: false, error: lastErr.message };
  if (sawLivePipeWithoutThreadId) {
    return {
      ok: false,
      code: 'CODEX_THREAD_ID_UNREGISTERED',
      error:
        'Codex Desktop pipe is live, but no threadId has been registered yet. Open any Codex Desktop chat and run bridge_doctor once to activate it.',
    };
  }
  return null;
}

export async function sendDesktopCodexMessage({
  threadId,
  text,
  timeoutMs = 30000,
  stateDir = null,
  signal = null,
  beforeWrite = null,
} = {}) {
  const hosts = getCodexDesktopHosts({ stateDir });
  if (hosts.length === 0) return null;

  let lastErr = null;
  for (const host of hosts) {
    const contextThreadId = host.threadId || threadId;
    try {
      const catalog = await listDesktopTools(host.pipePath, { timeoutMs: Math.min(timeoutMs, 10000), signal });
      const sendTool = findLocalMessageTool(catalog);
      if (!sendTool) continue;

      const result = await desktopPipeRequest(
        host.pipePath,
        'tools/call',
        {
          arguments: { threadId, hostId: 'local', prompt: String(text) },
          callerSource: 'codex',
          callId: `bridge-call-${randomUUID()}`,
          namespace: sendTool.namespace,
          threadId: contextThreadId,
          tool: sendTool.name,
          turnId: `bridge-turn-${randomUUID()}`,
        },
        { timeoutMs, mutating: true, signal, beforeWrite },
      );

      if (!result?.success) {
        const err = new Error('Codex Desktop could not confirm send_message_to_thread delivery.');
        err.deliveryUnknown = true;
        throw err;
      }

      return {
        ok: true,
        transport: 'desktop_pipe',
        method: 'desktop:send_message_to_thread',
        thread_id: threadId,
        turn_id: null,
        receipt: result,
      };
    } catch (err) {
      if (err?.deliveryUnknown || String(err?.code || '').startsWith('PROJECT_')) throw err;
      lastErr = err;
    }
  }

  if (lastErr) throw lastErr;
  return null;
}

async function openCodexDaemon(spec, { env = process.env, timeoutMs = 5000 } = {}) {
  if (!spec) throw new Error('Native Codex executable not found (refusing shell fallback).');
  const fullArgs = [...(spec.prefixArgs || []), 'app-server', 'proxy'];
  // Strictly shell: false (M4)
  const child = spawn(spec.command, fullArgs, {
    env: { ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });

  const { text: upgradeText, accept } = buildWsUpgradeRequest('localhost');
  const decoder = new WsFrameDecoder({ upgraded: false, accept });

  let nextId = 1;
  let closed = false;
  let stderrBuf = '';
  const pending = new Map();
  let openResolve;
  let openReject;
  const openPromise = new Promise((resolve, reject) => {
    openResolve = resolve;
    openReject = reject;
  });

  const openTimer = setTimeout(() => {
    rejectAll(new Error(`Timed out connecting to Codex app-server daemon after ${timeoutMs}ms.`));
    close();
  }, timeoutMs);

  function rejectAll(err) {
    if (openReject) {
      const r = openReject;
      openReject = null;
      openResolve = null;
      clearTimeout(openTimer);
      r(err);
    }
    for (const [, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(openTimer);
    try {
      child.stdin.write(encodeWsClose());
      child.stdin.end();
    } catch {
      // ignore
    }
    killProcessTree(child.pid);
  }

  child.stderr.on('data', (c) => {
    stderrBuf += c.toString('utf8');
  });
  child.on('error', (err) => rejectAll(new Error(`Failed to spawn codex app-server proxy: ${err.message}`)));
  child.on('close', (code) => {
    if (!closed) {
      closed = true;
      rejectAll(new Error(`Codex daemon unavailable (${stderrBuf.trim() || `exit ${code}`}).`));
    }
  });

  child.stdout.on('data', (chunk) => {
    let events;
    try {
      events = decoder.push(chunk);
    } catch (err) {
      rejectAll(err);
      close();
      return;
    }
    for (const evt of events) {
      if (evt.type === 'open') {
        clearTimeout(openTimer);
        if (openResolve) {
          const r = openResolve;
          openResolve = null;
          openReject = null;
          r();
        }
      } else if (evt.type === 'ping') {
        try {
          child.stdin.write(encodeWsPong(evt.payload));
        } catch {
          // ignore
        }
      } else if (evt.type === 'close') {
        rejectAll(new Error('Codex daemon closed WebSocket connection.'));
        close();
      } else if (evt.type === 'text') {
        let msg;
        try {
          msg = JSON.parse(evt.text);
        } catch {
          continue;
        }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            const err = new Error(msg.error.message || 'Codex daemon RPC error');
            err.rpcCode = msg.error.code;
            entry.reject(err);
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    }
  });

  child.stdin.write(upgradeText, 'latin1');
  await openPromise;

  function request(method, params = {}, reqTimeoutMs = timeoutMs) {
    if (closed) return Promise.reject(new Error('Codex daemon connection is closed.'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const err = new Error(`Codex daemon RPC "${method}" timed out after ${reqTimeoutMs}ms.`);
        err.deliveryUnknown = method === 'turn/start' || method === 'turn/steer';
        reject(err);
      }, reqTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(encodeWsText(JSON.stringify({ jsonrpc: '2.0', id, method, params })));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  function notify(method, params = {}) {
    if (!closed) child.stdin.write(encodeWsText(JSON.stringify({ jsonrpc: '2.0', method, params })));
  }

  try {
    await request('initialize', { clientInfo: { name: 'tri-agent-bridge', title: 'Tri-Agent Bridge', version: '1.1.0' } });
    notify('initialized', {});
  } catch (err) {
    close();
    throw err;
  }

  return { request, notify, close };
}

/**
 * Resolve current server-verified cwd for a Codex Desktop thread_id.
 * Prefers LIVE Desktop listing (accurate even if thread moved after creation),
 * falling back to latest turn_context.cwd in rollout tail (H1/H6).
 */
export async function resolveCodexThreadCwd(threadId, { stateDir = null, codexHome = null, liveOnly = false } = {}) {
  const listed = await listDesktopCodexThreads({
    limit: 50,
    timeoutMs: 5000,
    stateDir,
    codexHome,
    contextThreadId: threadId,
  }).catch(() => null);
  const match = listed?.threads?.find((t) => String(t.thread_id).toLowerCase() === String(threadId).toLowerCase());
  if (match?.cwd) return match.cwd;
  if (liveOnly) return null;

  const rolloutPath = findRolloutPath(threadId, codexHome);
  if (rolloutPath) {
    // Check latest turn_context.cwd first, then session_meta.cwd
    try {
      const tail = readJsonlTail(rolloutPath, { maxLines: 60 });
      for (let i = tail.lines.length - 1; i >= 0; i--) {
        try {
          const evt = JSON.parse(tail.lines[i]);
          if (evt?.type === 'turn_context' && typeof evt.payload?.cwd === 'string' && evt.payload.cwd) {
            return evt.payload.cwd;
          }
        } catch {
          // ignore
        }
      }
      const first = readFirstJsonlLine(rolloutPath);
      if (first?.type === 'session_meta' && typeof first.payload?.cwd === 'string' && first.payload.cwd) {
        return first.payload.cwd;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function listCodexChats({
  limit = 30,
  includeDaemon = false,
  timeoutMs = 10000,
  stateDir = null,
  codexHome = null,
  env = process.env,
  signal = null,
} = {}) {
  const desktopRes = await listDesktopCodexThreads({
    limit,
    timeoutMs,
    stateDir,
    codexHome: codexHome || env?.CODEX_HOME || null,
    signal,
  }).catch(() => null);
  if (desktopRes?.ok && !includeDaemon) return desktopRes;

  let daemonThreads = null;
  let daemonErr = null;
  if (includeDaemon || !desktopRes?.ok) {
    const spec = resolveCodexSpec(env);
    if (spec) {
      try {
        const conn = await openCodexDaemon(spec, { env, timeoutMs: Math.min(timeoutMs, 4000) });
        try {
          const res = await conn.request('thread/list', {
            limit: Math.max(1, Math.min(Number(limit) || 30, 100)),
            sortKey: 'updated_at',
          });
          const rawThreads = res?.data || res?.threads || res?.items || [];
          daemonThreads = rawThreads.map((t) => ({
            thread_id: t.id || t.threadId || t.thread_id,
            title: t.title || t.name || t.preview || '(untitled)',
            cwd: t.cwd || t.workingDirectory || null,
            status: t.status || 'unknown',
            updated_at: t.updatedAt || t.updated_at || null,
            source: 'daemon',
          }));
        } finally {
          conn.close();
        }
      } catch (err) {
        daemonErr = err;
      }
    }
  }

  if (desktopRes?.ok) {
    const seen = new Set(desktopRes.threads.map((t) => t.thread_id));
    const merged = [...desktopRes.threads];
    for (const t of daemonThreads || []) {
      if (!seen.has(t.thread_id)) {
        seen.add(t.thread_id);
        merged.push(t);
      }
    }
    return {
      ok: true,
      transport: daemonThreads ? 'desktop_pipe+daemon' : 'desktop_pipe',
      count: merged.length,
      threads: merged,
    };
  }

  if (daemonThreads) {
    return { ok: true, transport: 'daemon', count: daemonThreads.length, threads: daemonThreads };
  }

  return {
    ok: false,
    available: false,
    threads: [],
    ...(desktopRes?.code ? { code: desktopRes.code } : {}),
    error:
      desktopRes?.error ||
      daemonErr?.message ||
      'Codex Desktop is not running (or has not registered its pipe yet) and Codex daemon is unavailable.',
  };
}

/**
 * Send message to Codex (M3 aligned with KeeVeeG):
 * - transport="auto" / "desktop": uses Codex Desktop pipe ONLY (never silently falls back to daemon on failure).
 * - transport="daemon": requires already-loaded idle thread; NEVER auto-calls thread/resume;
 *   only calls turn/steer when explicitly opted in via allowSteer=true and active turn is known.
 * - Executes beforeWrite() immediately before writing bytes.
 */
export async function sendToCodexChat({
  threadId,
  text,
  transport = 'desktop',
  messageId = null,
  allowSteer = false,
  timeoutMs = 20000,
  stateDir = null,
  env = process.env,
  signal = null,
  beforeWrite = null,
} = {}) {
  if (!threadId) throw new Error('send_to_codex requires "thread_id".');
  if (!text || !String(text).trim()) throw new Error('send_to_codex requires non-empty "message".');
  if (!['auto', 'desktop', 'daemon'].includes(transport)) {
    throw new Error(`Unsupported transport "${transport}". Use "desktop" or "daemon".`);
  }

  if (transport === 'auto' || transport === 'desktop') {
    const desktopRes = await sendDesktopCodexMessage({
      threadId,
      text,
      timeoutMs: Math.max(timeoutMs, 20000),
      stateDir,
      signal,
      beforeWrite,
    });
    if (desktopRes?.ok) return desktopRes;
    throw new Error(
      'Codex Desktop pipe is unavailable. Open Codex Desktop first (or specify transport="daemon" for a loaded terminal Codex session).',
    );
  }

  // Explicit daemon route (no automatic thread/resume!)
  const spec = resolveCodexSpec(env);
  if (!spec) throw new Error('Native Codex CLI binary not found (refusing shell fallback).');
  const conn = await openCodexDaemon(spec, { env, timeoutMs: Math.min(timeoutMs, 10000) });
  try {
    const readRes = await conn.request('thread/read', { threadId, includeTurns: false }, timeoutMs);
    const status = readRes?.thread?.status || readRes?.status || 'unknown';
    if (status === 'notLoaded' || status === 'not_loaded') {
      throw new Error(
        `Codex thread "${threadId}" is notLoaded in the daemon. Refusing automatic thread/resume; open the thread in Codex Desktop (transport="desktop") or load it first.`,
      );
    }

    if (beforeWrite) beforeWrite();

    const input = [{ type: 'text', text: String(text) }];
    const startParams = { threadId, input };
    if (messageId) startParams.clientUserMessageId = messageId;

    try {
      const result = await conn.request('turn/start', startParams, timeoutMs);
      return {
        ok: true,
        transport: 'daemon',
        method: 'turn/start',
        thread_id: threadId,
        turn_id: result?.turn?.id || result?.turnId || null,
        receipt: result || null,
      };
    } catch (startErr) {
      if (!allowSteer || startErr?.deliveryUnknown || startErr?.rpcCode === undefined) {
        throw startErr;
      }
      const page = await conn.request('thread/turns/list', { threadId, limit: 1 }, timeoutMs).catch(() => null);
      const turns = page?.data || page?.turns || [];
      const expectedTurnId = turns[0]?.id || turns[0]?.turnId;
      if (!expectedTurnId) throw startErr;
      if (beforeWrite) beforeWrite();
      const steerRes = await conn.request('turn/steer', { threadId, expectedTurnId, input }, timeoutMs);
      return {
        ok: true,
        transport: 'daemon',
        method: 'turn/steer',
        thread_id: threadId,
        turn_id: expectedTurnId,
        receipt: steerRes || null,
      };
    }
  } finally {
    conn.close();
  }
}

/**
 * Parse Codex rollout JSONL tail (both event_msg AND response_item user/assistant entries).
 * Calls `beforeRead(currentCwd)` BEFORE parsing or disclosing any message content (H6).
 */
export async function readCodexRolloutTail(
  threadId,
  { maxMessages = 20, codexHome = null, stateDir = null, beforeRead = null } = {},
) {
  const currentCwd = await resolveCodexThreadCwd(threadId, { stateDir, codexHome });
  if (beforeRead) beforeRead(currentCwd);

  const foundPath = findRolloutPath(threadId, codexHome);
  if (!foundPath) {
    return { ok: false, error: `Codex rollout log for thread "${threadId}" not found.` };
  }

  const tail = readJsonlTail(foundPath, { maxLines: Math.max(120, maxMessages * 8) });
  const messages = [];
  const seenKey = new Set();

  function pushMsg(role, text, timestamp = null, turnId = null) {
    const clean = String(text || '').trim();
    if (!clean) return;
    if (role === 'user' && (clean.startsWith('# AGENTS.md') || clean.startsWith('<environment_context>'))) return;
    const dedupe = `${role}\0${turnId || ''}\0${clean.slice(0, 120)}`;
    if (seenKey.has(dedupe)) return;
    seenKey.add(dedupe);
    messages.push({ role, text: clean, timestamp, turn_id: turnId });
  }

  for (const line of tail.lines) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (evt.type === 'event_msg' && evt.payload) {
      const p = evt.payload;
      if (p.type === 'item_completed' && p.item) {
        const item = p.item;
        const t = String(item.type || '').toLowerCase();
        const text = Array.isArray(item.content)
          ? item.content.map((c) => c?.text || '').filter(Boolean).join('\n')
          : item.text || '';
        if (t === 'usermessage' || t === 'user_message') pushMsg('user', text, evt.timestamp || null, p.turn_id || null);
        else if (t === 'agentmessage' || t === 'agent_message' || t === 'assistant_message') {
          pushMsg('assistant', text, evt.timestamp || null, p.turn_id || null);
        }
      } else if (p.type === 'task_complete' && typeof p.last_agent_message === 'string' && p.last_agent_message.trim()) {
        pushMsg('assistant', p.last_agent_message, evt.timestamp || null, p.turn_id || null);
      }
    } else if (evt.type === 'response_item' && evt.payload?.type === 'message') {
      const p = evt.payload;
      const turnId = p.internal_chat_message_metadata_passthrough?.turn_id || null;
      if ((p.role === 'user' || p.role === 'assistant') && Array.isArray(p.content)) {
        const text = p.content
          .map((c) => (c?.type === 'input_text' || c?.type === 'output_text' || c?.type === 'text' ? c.text : ''))
          .filter(Boolean)
          .join('\n');
        pushMsg(p.role, text, evt.timestamp || null, turnId);
      }
    }
  }

  return {
    ok: true,
    transport: 'rollout_tail',
    thread_id: threadId,
    cwd: currentCwd,
    path: foundPath,
    truncated: tail.truncated,
    messages: messages.slice(-Math.max(1, Math.min(Number(maxMessages) || 20, 100))),
  };
}

/**
 * Q5: Resolve the real live Codex Desktop host owning `threadId` from the Desktop host registry/pipe
 * (never fabricates `{ threadId }` blindly from caller arguments).
 */
export async function resolveCodexDesktopHost(
  threadId,
  { stateDir = null, env = process.env, signal = null } = {},
) {
  if (typeof threadId !== 'string' || !threadId.trim()) return null;
  const hosts = getCodexDesktopHosts({ stateDir });
  const envPipe = env?.CODEX_APP_TOOLS_PIPE_PATH ? canonicalLocalSocket(env.CODEX_APP_TOOLS_PIPE_PATH) : null;
  const candidates = [
    ...(envPipe ? [{ pipePath: envPipe, threadId: env?.CODEX_THREAD_ID || '' }] : []),
    ...hosts,
  ];
  const seen = new Set();
  const queriedPipes = new Set();
  for (const host of candidates) {
    const key = `${host.pipePath}\0${host.threadId || ''}`;
    if (!host.pipePath || seen.has(key)) continue;
    seen.add(key);
    if (host.threadId === threadId) {
      return { pipePath: host.pipePath, threadId };
    }
    const pipeKey = host.pipePath.toLowerCase();
    if (queriedPipes.has(pipeKey)) continue;
    queriedPipes.add(pipeKey);
    try {
      const threads = await listDesktopThreadsForHost(host, {
        limit: 50,
        timeoutMs: 4000,
        contextThreadId: threadId,
        signal,
      });
      if (Array.isArray(threads) && threads.some((t) => t.thread_id === threadId)) {
        return { pipePath: host.pipePath, threadId };
      }
    } catch (err) {
      if (err instanceof ReferenceError || err instanceof TypeError || err instanceof SyntaxError) {
        throw err;
      }
      // try next registered host on transport/pipe I/O errors
    }
  }
  return null;
}

export async function inspectCodexStatus({ stateDir = null, env = process.env, checkDaemon = false } = {}) {
  const desktopHosts = getCodexDesktopHosts({ stateDir });
  const spec = resolveCodexSpec(env);
  let daemon = { checked: false, available: false };
  if (checkDaemon && spec) {
    const res = await runProcess(spec, ['app-server', 'daemon', 'version'], { env, timeoutMs: 3000 });
    daemon = {
      checked: true,
      available: res.exitCode === 0,
      output: `${res.stdout}\n${res.stderr}`.trim() || null,
    };
  }
  return {
    desktop_pipe_ready: desktopHosts.length > 0,
    live_desktop_hosts: desktopHosts.length,
    cli_binary_found: Boolean(spec),
    cli_resolved_path: spec?.resolvedPath || null,
    daemon,
  };
}
