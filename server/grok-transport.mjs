import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalArgsHash } from './antigravity-transport.mjs';
import { ensurePrivateStateDir, getStateDir, withFileLock, writeJsonAtomic } from './file-utils.mjs';

/**
 * Grok Build Desktop (Cursor 3.x) Transport, Per-Call Hook Attestation, and Durable Local Inbox.
 *
 * Security & operational invariants:
 * - Zero external dependencies, zero API keys, zero probing of undocumented local sockets/daemons.
 * - Uses official Grok Build / Cursor MCP (`~/.cursor/mcp.json`) + Hooks (`~/.cursor/hooks.json`):
 *   - `sessionStart` / `sessionEnd` / `beforeMCPExecution` record verified `(conversation_id, workspace_roots)`.
 *   - `beforeMCPExecution` registers a single-use `(toolName, argsHash)` attestation (120s TTL, capped at 256).
 *   - `stop` hook claims unread peer messages and returns `followup_message` (bounded by `loop_count`).
 * - Enriches `list_grok_chats` with read-only local titles from `~/.grok/agent-host-daemon/sessions/<id>/meta.json`
 *   without touching private IPC or SQLite internals.
 * - All state files live under the ACL-hardened bridge state dir (`<stateDir>/grok/`) with atomic writes and locks.
 */

export const GROK_CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
export const GROK_ATTESTATION_TTL_MS = 120_000;
export const MAX_GROK_ATTESTATIONS = 256;
export const MAX_GROK_SESSIONS = 200;
export const MAX_GROK_INBOX_MESSAGES = 100;
export const MAX_GROK_SESSION_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DELIVERED_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_META_BYTES = 32 * 1024;
const MAX_STATE_JSON_BYTES = 2 * 1024 * 1024;

export function validateGrokConversationId(id) {
  const s = String(id ?? '').trim();
  if (!GROK_CONVERSATION_ID_RE.test(s)) {
    throw new Error(`Invalid Grok conversation_id "${s}". Must match ${GROK_CONVERSATION_ID_RE}.`);
  }
  return s;
}

function normalizeLocalPath(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      candidate = decodeURIComponent(candidate.replace(/^file:\/\/\/?/i, ''));
    }
  }
  if (!path.isAbsolute(candidate)) return null;
  return path.resolve(candidate);
}

export function extractWorkspacePaths({ workspaceRoots = null, cwd = null } = {}) {
  const raw = [];
  if (Array.isArray(workspaceRoots)) raw.push(...workspaceRoots);
  else if (typeof workspaceRoots === 'string' && workspaceRoots.trim()) raw.push(workspaceRoots);
  if (typeof cwd === 'string' && cwd.trim()) raw.push(cwd);

  const unique = [];
  const seen = new Set();
  for (const item of raw) {
    const normalized = normalizeLocalPath(item);
    if (!normalized) continue;
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(normalized);
  }
  return {
    cwd: unique[0] || null,
    workspace_roots: unique,
  };
}

export function getGrokStateDir(stateDir = null) {
  const base = ensurePrivateStateDir(getStateDir(stateDir));
  const grokDir = path.join(base, 'grok');
  fs.mkdirSync(grokDir, { recursive: true, mode: 0o700 });
  return grokDir;
}

function getGrokSessionsPath(stateDir = null) {
  return path.join(getGrokStateDir(stateDir), 'sessions.json');
}

function getGrokAttestationsPath(stateDir = null) {
  return path.join(getGrokStateDir(stateDir), 'attestations.json');
}

function getGrokInboxDir(stateDir = null) {
  const dir = path.join(getGrokStateDir(stateDir), 'inbox');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function getGrokInboxFilePath(conversationId, stateDir = null) {
  const id = validateGrokConversationId(conversationId);
  const hash = crypto.createHash('sha256').update(id).digest('hex');
  return path.join(getGrokInboxDir(stateDir), `${hash}.json`);
}

function readJsonRegularFile(filePath, fallback, maxBytes = MAX_STATE_JSON_BYTES) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return fallback;
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) {
    throw new Error(`Refusing invalid or symlinked Grok bridge state file: "${filePath}".`);
  }
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function resolveGrokHome({ grokHome = null, homeDir = null, env = process.env } = {}) {
  if (grokHome) return path.resolve(grokHome);
  if (env?.GROK_HOME) return path.resolve(env.GROK_HOME);
  const home = homeDir ? path.resolve(homeDir) : os.homedir();
  return path.join(home, '.grok');
}

/**
 * Read-only lookup of Grok Build Desktop session metadata from
 * `<grokHome>/agent-host-daemon/sessions/<conversationId>/meta.json`.
 */
export function readGrokHostSessionMeta(conversationId, { grokHome = null, homeDir = null, env = process.env } = {}) {
  let id;
  try {
    id = validateGrokConversationId(conversationId);
  } catch {
    return null;
  }
  const base = resolveGrokHome({ grokHome, homeDir, env });
  const metaPath = path.join(base, 'agent-host-daemon', 'sessions', id, 'meta.json');
  try {
    const stat = fs.lstatSync(metaPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_META_BYTES) return null;
    const data = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!data || typeof data !== 'object') return null;
    return {
      title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : null,
      created_at_ms: Number.isFinite(data.createdAtMs) ? data.createdAtMs : null,
      updated_at_ms: Number.isFinite(data.updatedAtMs) ? data.updatedAtMs : null,
      is_archived: Boolean(data.isArchived),
    };
  } catch {
    return null;
  }
}

function readSessionsData(stateDir) {
  const file = getGrokSessionsPath(stateDir);
  const data = readJsonRegularFile(file, { version: 1, sessions: {} });
  if (!data.sessions || typeof data.sessions !== 'object' || Array.isArray(data.sessions)) {
    return { version: 1, sessions: {} };
  }
  return data;
}

function pruneSessionsMap(sessions, now = Date.now()) {
  const entries = Object.entries(sessions).filter(([, s]) => {
    if (!s || typeof s !== 'object') return false;
    const ts = Number(s.last_seen_at || s.first_seen_at || 0);
    return now - ts <= MAX_GROK_SESSION_AGE_MS;
  });
  entries.sort((a, b) => Number(b[1].last_seen_at || 0) - Number(a[1].last_seen_at || 0));
  return Object.fromEntries(entries.slice(0, MAX_GROK_SESSIONS));
}

export function recordGrokSessionEvent(
  {
    conversationId,
    workspaceRoots = null,
    cwd = null,
    transcriptPath = null,
    eventName = 'sessionStart',
    status = null,
    title = null,
  } = {},
  { stateDir = null, grokHome = null, homeDir = null, env = process.env } = {},
) {
  const id = validateGrokConversationId(conversationId);
  const file = getGrokSessionsPath(stateDir);
  const lockFile = `${file}.lock`;
  const extracted = extractWorkspacePaths({ workspaceRoots, cwd });
  const meta = readGrokHostSessionMeta(id, { grokHome, homeDir, env });
  const now = Date.now();

  return withFileLock(lockFile, () => {
    const data = readSessionsData(stateDir);
    const prev = data.sessions[id] && typeof data.sessions[id] === 'object' ? data.sessions[id] : {};
    const resolvedCwd = extracted.cwd || prev.cwd || null;
    const resolvedRoots =
      extracted.workspace_roots.length > 0
        ? extracted.workspace_roots
        : Array.isArray(prev.workspace_roots)
          ? prev.workspace_roots
          : resolvedCwd
            ? [resolvedCwd]
            : [];
    const nextStatus =
      status ||
      (eventName === 'sessionEnd' ? 'ended' : eventName === 'stop' ? 'idle' : 'active');
    const resolvedTitle =
      (typeof title === 'string' && title.trim() ? title.trim() : null) ||
      meta?.title ||
      prev.title ||
      null;

    const record = {
      conversation_id: id,
      cwd: resolvedCwd,
      workspace_roots: resolvedRoots,
      transcript_path:
        typeof transcriptPath === 'string' && transcriptPath.trim()
          ? transcriptPath.trim()
          : prev.transcript_path || null,
      title: resolvedTitle,
      is_archived: meta ? meta.is_archived : Boolean(prev.is_archived),
      first_seen_at: Number(prev.first_seen_at) || now,
      last_seen_at: now,
      last_event: String(eventName || 'unknown'),
      status: nextStatus,
    };

    data.sessions[id] = record;
    data.sessions = pruneSessionsMap(data.sessions, now);
    writeJsonAtomic(file, { version: 1, sessions: data.sessions }, { mode: 0o600 });
    return record;
  });
}

function readInboxData(filePath) {
  const data = readJsonRegularFile(filePath, { version: 1, messages: [] });
  if (!Array.isArray(data.messages)) return { version: 1, messages: [] };
  return data;
}

function pruneInboxMessages(messages, now = Date.now()) {
  const unread = [];
  const delivered = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (m.status === 'unread') {
      unread.push(m);
    } else if (now - Number(m.delivered_at || m.created_at || 0) <= DELIVERED_RETENTION_MS) {
      delivered.push(m);
    }
  }
  const keepUnread = unread.slice(-MAX_GROK_INBOX_MESSAGES);
  const keepDelivered = delivered.slice(-Math.max(0, MAX_GROK_INBOX_MESSAGES - keepUnread.length));
  return [...keepDelivered, ...keepUnread].sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
}

export function countUnreadGrokInbox(conversationId, { stateDir = null } = {}) {
  try {
    const file = getGrokInboxFilePath(conversationId, stateDir);
    const data = readInboxData(file);
    return data.messages.filter((m) => m && m.status === 'unread').length;
  } catch {
    return 0;
  }
}

export function getGrokChat(conversationId, { stateDir = null, grokHome = null, homeDir = null, env = process.env } = {}) {
  const id = validateGrokConversationId(conversationId);
  const data = readSessionsData(stateDir);
  const record = data.sessions[id];
  const meta = readGrokHostSessionMeta(id, { grokHome, homeDir, env });
  if (!record && !meta) return null;
  const unreadCount = countUnreadGrokInbox(id, { stateDir });
  return {
    conversation_id: id,
    cwd: record?.cwd || null,
    workspace_roots: Array.isArray(record?.workspace_roots) ? record.workspace_roots : record?.cwd ? [record.cwd] : [],
    title: meta?.title || record?.title || (record?.cwd ? path.basename(record.cwd) : null),
    status: record?.status || 'unobserved',
    last_event: record?.last_event || null,
    first_seen_at: record?.first_seen_at || meta?.created_at_ms || null,
    last_seen_at: Math.max(Number(record?.last_seen_at || 0), Number(meta?.updated_at_ms || 0)) || null,
    is_archived: meta ? meta.is_archived : Boolean(record?.is_archived),
    unread_count: unreadCount,
  };
}

export function listGrokChats({
  limit = 30,
  includeArchived = false,
  stateDir = null,
  grokHome = null,
  homeDir = null,
  env = process.env,
} = {}) {
  const clampedLimit = Math.max(1, Math.min(50, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 30));
  const data = readSessionsData(stateDir);
  const chats = [];
  for (const id of Object.keys(data.sessions)) {
    const item = getGrokChat(id, { stateDir, grokHome, homeDir, env });
    if (!item) continue;
    if (!includeArchived && item.is_archived) continue;
    chats.push(item);
  }
  chats.sort((a, b) => Number(b.last_seen_at || 0) - Number(a.last_seen_at || 0));
  return {
    ok: true,
    transport: 'grok_local_inbox',
    chats: chats.slice(0, clampedLimit),
  };
}

export function registerGrokCallAttestation(
  {
    conversationId,
    cwd = null,
    workspaceRoots = null,
    toolName,
    args = {},
    argsHash = null,
    transcriptPath = null,
  } = {},
  { stateDir = null, grokHome = null, homeDir = null, env = process.env, ttlMs = GROK_ATTESTATION_TTL_MS } = {},
) {
  const id = validateGrokConversationId(conversationId);
  const normalizedTool = String(toolName || '').trim();
  if (!normalizedTool) throw new Error('toolName is required for Grok call attestation.');
  const hash =
    typeof argsHash === 'string' && /^[a-f0-9]{64}$/.test(argsHash)
      ? argsHash
      : canonicalArgsHash(normalizedTool, args);

  // Refresh session registry first so cwd/workspace_roots are always up to date
  const session = recordGrokSessionEvent(
    {
      conversationId: id,
      workspaceRoots,
      cwd,
      transcriptPath,
      eventName: 'beforeMCPExecution',
      status: 'active',
    },
    { stateDir, grokHome, homeDir, env },
  );

  const file = getGrokAttestationsPath(stateDir);
  const lockFile = `${file}.lock`;
  const now = Date.now();
  const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.trunc(ttlMs) : GROK_ATTESTATION_TTL_MS;

  return withFileLock(lockFile, () => {
    const data = readJsonRegularFile(file, { version: 1, items: [] });
    const items = Array.isArray(data.items)
      ? data.items.filter((it) => it && typeof it === 'object' && Number(it.expires_at) > now)
      : [];
    const entry = {
      id: crypto.randomBytes(12).toString('hex'),
      conversation_id: id,
      cwd: session.cwd || null,
      workspace_roots: session.workspace_roots || [],
      tool_name: normalizedTool,
      args_hash: hash,
      created_at: now,
      expires_at: now + effectiveTtl,
    };
    items.push(entry);
    const trimmed = items.slice(-MAX_GROK_ATTESTATIONS);
    writeJsonAtomic(file, { version: 1, items: trimmed }, { mode: 0o600 });
    return { ok: true, attested: true, conversation_id: id, cwd: session.cwd, expires_at: entry.expires_at };
  });
}

export function consumeGrokCallAttestation(
  { toolName, args = {}, argsHash = null } = {},
  { stateDir = null } = {},
) {
  const normalizedTool = String(toolName || '').trim();
  if (!normalizedTool) return { attested: false, reason: 'missing_tool_name' };
  const expectedHash =
    typeof argsHash === 'string' && /^[a-f0-9]{64}$/.test(argsHash)
      ? argsHash
      : canonicalArgsHash(normalizedTool, args);

  const file = getGrokAttestationsPath(stateDir);
  if (!fs.existsSync(file)) return { attested: false, reason: 'no_attestations' };
  const lockFile = `${file}.lock`;
  const now = Date.now();

  return withFileLock(lockFile, () => {
    const data = readJsonRegularFile(file, { version: 1, items: [] });
    const valid = Array.isArray(data.items)
      ? data.items.filter((it) => it && typeof it === 'object' && Number(it.expires_at) > now)
      : [];
    const matchIdx = valid.findIndex(
      (it) => it.tool_name === normalizedTool && it.args_hash === expectedHash,
    );
    if (matchIdx < 0) {
      if (valid.length !== (Array.isArray(data.items) ? data.items.length : 0)) {
        writeJsonAtomic(file, { version: 1, items: valid }, { mode: 0o600 });
      }
      return { attested: false, reason: 'not_found_or_expired' };
    }
    const [matched] = valid.splice(matchIdx, 1);
    writeJsonAtomic(file, { version: 1, items: valid }, { mode: 0o600 });
    return {
      attested: true,
      conversation_id: matched.conversation_id,
      cwd: matched.cwd || null,
      workspace_roots: Array.isArray(matched.workspace_roots) ? matched.workspace_roots : [],
      created_at: matched.created_at,
    };
  });
}

export function enqueueGrokInboxMessage({
  conversationId,
  messageId,
  fromHost = 'unknown',
  fromId = '',
  fromTrust = 'unverified',
  fromCwd = '',
  replyExpected = null,
  envelope,
  preview = '',
  stateDir = null,
  beforeWrite = null,
} = {}) {
  const id = validateGrokConversationId(conversationId);
  if (typeof envelope !== 'string' || !envelope.trim()) {
    throw new Error('Grok inbox message envelope is required.');
  }
  const file = getGrokInboxFilePath(id, stateDir);
  const lockFile = `${file}.lock`;
  const now = Date.now();
  const msgId = String(messageId || crypto.randomUUID());

  return withFileLock(lockFile, () => {
    // Recheck policy and sender evidence immediately prior to disk write
    if (typeof beforeWrite === 'function') beforeWrite();

    const data = readInboxData(file);
    const existing = data.messages.find((m) => m && m.id === msgId);
    if (existing) {
      const unreadCount = data.messages.filter((m) => m && m.status === 'unread').length;
      return {
        ok: true,
        transport: 'grok_local_inbox',
        conversation_id: id,
        inbox_message_id: existing.id,
        duplicate: true,
        unread_count: unreadCount,
        delivery_mode: 'queued_for_grok_hook_or_inbox',
      };
    }

    const entry = {
      id: msgId,
      conversation_id: id,
      from_host: String(fromHost || 'unknown'),
      from_id: String(fromId || ''),
      from_trust: String(fromTrust || 'unverified'),
      from_cwd: String(fromCwd || ''),
      reply_expected: replyExpected || null,
      envelope,
      preview: String(preview || '').replace(/\s+/g, ' ').trim().slice(0, 160),
      created_at: now,
      status: 'unread',
      delivered_at: null,
      delivered_via: null,
    };

    const nextMessages = pruneInboxMessages([...data.messages, entry], now);
    writeJsonAtomic(file, { version: 1, messages: nextMessages }, { mode: 0o600 });
    const unreadCount = nextMessages.filter((m) => m && m.status === 'unread').length;
    return {
      ok: true,
      transport: 'grok_local_inbox',
      conversation_id: id,
      inbox_message_id: entry.id,
      duplicate: false,
      unread_count: unreadCount,
      delivery_mode: 'queued_for_grok_hook_or_inbox',
    };
  });
}

export function claimGrokInboxMessages(
  conversationId,
  {
    stateDir = null,
    deliveredVia = 'check_grok_inbox',
    maxMessages = 10,
    peekOnly = false,
  } = {},
) {
  const id = validateGrokConversationId(conversationId);
  const cap = Math.max(1, Math.min(50, Number.isFinite(Number(maxMessages)) ? Math.trunc(Number(maxMessages)) : 10));
  const file = getGrokInboxFilePath(id, stateDir);
  if (!fs.existsSync(file)) {
    return {
      ok: true,
      conversation_id: id,
      peek_only: Boolean(peekOnly),
      count: 0,
      remaining_unread: 0,
      messages: [],
    };
  }
  const lockFile = `${file}.lock`;
  const now = Date.now();

  return withFileLock(lockFile, () => {
    const data = readInboxData(file);
    const unreadIndices = [];
    for (let i = 0; i < data.messages.length; i++) {
      if (data.messages[i]?.status === 'unread') unreadIndices.push(i);
    }
    const selectedIndices = unreadIndices.slice(0, cap);
    const claimed = selectedIndices.map((idx) => ({ ...data.messages[idx] }));

    if (!peekOnly && selectedIndices.length > 0) {
      for (const idx of selectedIndices) {
        data.messages[idx] = {
          ...data.messages[idx],
          status: 'delivered',
          delivered_at: now,
          delivered_via: String(deliveredVia || 'check_grok_inbox'),
        };
      }
      const nextMessages = pruneInboxMessages(data.messages, now);
      writeJsonAtomic(file, { version: 1, messages: nextMessages }, { mode: 0o600 });
    }

    const remainingUnread = Math.max(0, unreadIndices.length - (peekOnly ? 0 : selectedIndices.length));
    return {
      ok: true,
      conversation_id: id,
      peek_only: Boolean(peekOnly),
      count: claimed.length,
      remaining_unread: remainingUnread,
      messages: claimed,
    };
  });
}

export async function waitGrokInboxMessages(
  conversationId,
  {
    stateDir = null,
    waitMs = 5000,
    maxMessages = 10,
    pollIntervalMs = 200,
    signal = null,
  } = {},
) {
  const id = validateGrokConversationId(conversationId);
  const clampedWait = Math.max(0, Math.min(25_000, Number.isFinite(Number(waitMs)) ? Math.trunc(Number(waitMs)) : 5000));
  const deadline = Date.now() + clampedWait;

  for (;;) {
    signal?.throwIfAborted();
    const res = claimGrokInboxMessages(id, {
      stateDir,
      deliveredVia: 'wait_grok_inbox',
      maxMessages,
      peekOnly: false,
    });
    if (res.count > 0 || Date.now() >= deadline) {
      return {
        ...res,
        timed_out: res.count === 0 && clampedWait > 0,
      };
    }
    const sleepMs = Math.min(pollIntervalMs, Math.max(15, deadline - Date.now()));
    await new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason || new Error('Aborted'));
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, sleepMs);
      function onAbort() {
        clearTimeout(timer);
        reject(signal.reason || new Error('Aborted'));
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

export function formatGrokStopFollowup(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  if (messages.length === 1) {
    return (
      'Incoming peer message delivered via tri-agent-bridge local inbox:\n\n' +
      String(messages[0].envelope || '')
    );
  }
  const parts = messages.map(
    (m, i) => `--- Message ${i + 1} of ${messages.length} (from ${m.from_host || 'peer'}, id=${m.id || ''}) ---\n${m.envelope || ''}`,
  );
  return `Incoming ${messages.length} peer messages delivered via tri-agent-bridge local inbox:\n\n${parts.join('\n\n')}`;
}

function safeReadJson(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STATE_JSON_BYTES) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function hasHookCommand(entries, needle) {
  if (!Array.isArray(entries)) return false;
  return entries.some((e) => typeof e?.command === 'string' && e.command.toLowerCase().includes(needle.toLowerCase()));
}

export function inspectGrokStatus({ stateDir = null, homeDir = null, grokHome = null, env = process.env } = {}) {
  const home = homeDir ? path.resolve(homeDir) : os.homedir();
  const cursorDir = path.join(home, '.cursor');
  const mcpPath = path.join(cursorDir, 'mcp.json');
  const hooksPath = path.join(cursorDir, 'hooks.json');
  const resolvedGrokHome = resolveGrokHome({ grokHome, homeDir: home, env });
  const daemonSessionsDir = path.join(resolvedGrokHome, 'agent-host-daemon', 'sessions');

  const mcpJson = safeReadJson(mcpPath);
  const mcpEntry = mcpJson?.mcpServers?.['tri-agent-bridge'] || null;
  const mcpConfigured = Boolean(mcpEntry && typeof mcpEntry === 'object');
  const mcpArgs = Array.isArray(mcpEntry?.args) ? mcpEntry.args.map(String) : [];
  const hostFlagIndex = mcpArgs.indexOf('--host');
  const mcpHostArg = hostFlagIndex >= 0 ? mcpArgs[hostFlagIndex + 1] : null;

  const hooksJson = safeReadJson(hooksPath);
  const hooksObj = hooksJson?.hooks && typeof hooksJson.hooks === 'object' ? hooksJson.hooks : {};
  const hooksConfigured = {
    beforeMCPExecution: hasHookCommand(hooksObj.beforeMCPExecution, 'attest-grok.mjs'),
    sessionStart: hasHookCommand(hooksObj.sessionStart, 'attest-grok.mjs'),
    stop: hasHookCommand(hooksObj.stop, 'deliver-grok-stop.mjs'),
  };

  let observedSessions = 0;
  let activeSessions = 0;
  let totalUnread = 0;
  try {
    const listed = listGrokChats({ limit: 50, includeArchived: true, stateDir, grokHome: resolvedGrokHome, homeDir: home, env });
    observedSessions = listed.chats.length;
    activeSessions = listed.chats.filter((c) => c.status === 'active').length;
    totalUnread = listed.chats.reduce((acc, c) => acc + (Number(c.unread_count) || 0), 0);
  } catch {
    // stateDir not initialized yet
  }

  return {
    available: observedSessions > 0,
    mcp_configured: mcpConfigured,
    mcp_host_ok: mcpHostArg === 'grok',
    hooks_configured: hooksConfigured,
    hooks_ready: Boolean(hooksConfigured.beforeMCPExecution && hooksConfigured.stop),
    observed_sessions: observedSessions,
    active_sessions: activeSessions,
    unread_messages: totalUnread,
    daemon_sessions_dir_exists: fs.existsSync(daemonSessionsDir),
    mcp_config_path: mcpPath,
    hooks_config_path: hooksPath,
  };
}
