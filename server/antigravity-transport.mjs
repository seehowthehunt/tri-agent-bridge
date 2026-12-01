import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { canonicalLocalSocket, isLocalSocketPresent } from './local-socket.mjs';
import { getInboxRegistryPath } from './sidecar-inbox.mjs';

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_REGISTRY_BYTES = 16 * 1024;

function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalizeValue(value[key]);
  }
  return out;
}

/**
 * Deterministic SHA-256 digest of a tool call's (toolName, args) shared by
 * Antigravity PreToolUse hook (`hooks/attest-call.mjs`) and `server/mcp.mjs`.
 */
export function canonicalArgsHash(toolName, args = {}) {
  const normalized = canonicalizeValue(args && typeof args === 'object' ? args : {});
  return crypto
    .createHash('sha256')
    .update(`${String(toolName || '')}\0${JSON.stringify(normalized)}`)
    .digest('hex');
}

/**
 * Read the authenticated Sidecar endpoint record (`<stateDir>/agy-inbox.json`) safely (M1).
 * R3 flake fix: on Windows, avoid enumerating the dynamic `\\.\pipe\` kernel directory
 * while parallel processes create/close pipes; rely on `isProcessAlive(record.pid)` +
 * instant `<1ms` ENOENT on `net.createConnection`.
 */
export function readAntigravityInboxEndpoint({ stateDir = null } = {}) {
  const file = getInboxRegistryPath(stateDir);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_REGISTRY_BYTES) {
    throw new Error('Antigravity Sidecar inbox registry is invalid or symlinked.');
  }
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (
    !record ||
    record.schemaVersion !== 1 ||
    !canonicalLocalSocket(record.pipePath) ||
    typeof record.token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(record.token) ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0
  ) {
    return null;
  }
  if (!isProcessAlive(record.pid)) return null;
  if (process.platform !== 'win32' && isLocalSocketPresent(record.pipePath) === false) return null;
  return record;
}

/**
 * Authenticated, mutually verified Named Pipe client for Antigravity Sidecar Inbox (M1).
 * Skips offline Antigravity in <2ms (zero timeout delay).
 */
export function callAntigravityInbox(
  method,
  params = {},
  { stateDir = null, endpoint = null, timeoutMs = 15000, mutating = false, signal = null, beforeWrite = null } = {},
) {
  const target = endpoint || readAntigravityInboxEndpoint({ stateDir });
  if (!target) {
    return Promise.reject(
      Object.assign(
        new Error(
          'Antigravity Sidecar Inbox is not running. Open Antigravity Desktop and enable "Tri-Agent Bridge Inbox" in Automations/Sidecars.',
        ),
        { code: 'AGY_INBOX_OFFLINE' },
      ),
    );
  }

  if (process.platform !== 'win32' && isLocalSocketPresent(target.pipePath) === false) {
    return Promise.reject(
      Object.assign(
        new Error('Antigravity Sidecar Inbox pipe is no longer present (Antigravity may have restarted).'),
        { code: 'AGY_INBOX_OFFLINE' },
      ),
    );
  }

  const id = 1;
  const frame = encodeFrame({
    jsonrpc: '2.0',
    id,
    method,
    params,
    auth: { token: target.token },
  });

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(target.pipePath);
    let pending = Buffer.alloc(0);
    let finished = false;
    let submitted = false;

    const timer = setTimeout(() => {
      const err = new Error(`Antigravity Sidecar Inbox timed out on "${method}" after ${timeoutMs}ms.`);
      err.code = 'AGY_INBOX_TIMEOUT';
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
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
        const e = new Error('Antigravity Sidecar Inbox is offline.');
        e.code = 'AGY_INBOX_OFFLINE';
        finish(e);
        return;
      }
      if (mutating && submitted) err.deliveryUnknown = true;
      finish(err);
    });

    socket.on('close', () => {
      if (!finished) {
        const err = new Error('Antigravity Sidecar Inbox closed the pipe before replying.');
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
          finish(new Error('Antigravity Sidecar Inbox returned invalid frame length.'));
          return;
        }
        if (pending.length < length + 4) return;
        const payload = pending.subarray(4, length + 4);
        pending = pending.subarray(length + 4);
        let resp;
        try {
          resp = JSON.parse(payload.toString('utf8'));
        } catch {
          finish(new Error('Antigravity Sidecar Inbox returned invalid JSON.'));
          return;
        }
        if (resp.id !== id) continue;
        // M1: Mutual verification - verify server PID matches registered endpoint record
        if (target.pid && resp.server_pid !== target.pid) {
          finish(new Error('Antigravity Sidecar Inbox server identity mismatch (PID differs from registry).'));
          return;
        }
        if (resp.error) {
          const err = new Error(resp.error.message || 'Antigravity Sidecar Inbox RPC error');
          err.rpcCode = resp.error.code;
          finish(err);
          return;
        }
        finish(null, resp.result);
      }
    });
  });
}

export async function pingAntigravityInbox(opts = {}) {
  try {
    const res = await callAntigravityInbox('ping', {}, { ...opts, timeoutMs: opts.timeoutMs || 3000 });
    return { available: true, ...res };
  } catch (err) {
    return { available: false, error: err?.message || String(err) };
  }
}

export async function registerAntigravityCallAttestation(
  { conversationId, toolName, args, argsHash = null, toolUseId = null, stepIdx = null },
  opts = {},
) {
  return callAntigravityInbox(
    'register_call_attestation',
    {
      conversation_id: conversationId,
      tool_name: toolName,
      args_sha256: argsHash || canonicalArgsHash(toolName, args),
      tool_use_id: toolUseId,
      step_idx: stepIdx,
    },
    { ...opts, timeoutMs: opts.timeoutMs || 4000 },
  );
}

export async function consumeAntigravityCallAttestation(
  { toolName, args, argsHash = null, mcpPpid = process.ppid },
  opts = {},
) {
  return callAntigravityInbox(
    'consume_call_attestation',
    {
      tool_name: toolName,
      args_sha256: argsHash || canonicalArgsHash(toolName, args),
      mcp_ppid: mcpPpid,
    },
    { ...opts, timeoutMs: opts.timeoutMs || 4000 },
  );
}

export async function listAntigravityChats({
  limit = 20,
  includeArchived = false,
  senderCwd = null,
  sameProjectOnly = false,
  stateDir = null,
  endpoint = null,
  signal = null,
} = {}) {
  return callAntigravityInbox(
    'list_conversations',
    { limit, include_archived: includeArchived, sender_cwd: senderCwd, same_project_only: Boolean(sameProjectOnly) },
    { stateDir, endpoint, timeoutMs: 12000, signal },
  );
}

export async function getAntigravityChat(conversationId, { stateDir = null, endpoint = null, signal = null } = {}) {
  return callAntigravityInbox(
    'get_conversation',
    { conversation_id: conversationId },
    { stateDir, endpoint, timeoutMs: 8000, signal },
  );
}

export async function sendToAntigravityChat({
  conversationId = null,
  newConversation = false,
  title = '',
  model = '',
  content,
  senderCwd = null,
  sameProjectOnly = false,
  stateDir = null,
  endpoint = null,
  signal = null,
  beforeWrite = null,
} = {}) {
  if (newConversation) {
    return callAntigravityInbox(
      'new_conversation',
      { prompt: content, title, model, sender_cwd: senderCwd, same_project_only: Boolean(sameProjectOnly) },
      { stateDir, endpoint, timeoutMs: 25000, mutating: true, signal, beforeWrite },
    );
  }
  return callAntigravityInbox(
    'send_message',
    { conversation_id: conversationId, content, title, sender_cwd: senderCwd, same_project_only: Boolean(sameProjectOnly) },
    { stateDir, endpoint, timeoutMs: 25000, mutating: true, signal, beforeWrite },
  );
}

export async function readAntigravityChat(
  conversationId,
  { maxMessages = 20, senderCwd = null, stateDir = null, endpoint = null, signal = null } = {},
) {
  return callAntigravityInbox(
    'read_conversation',
    { conversation_id: conversationId, max_messages: maxMessages, sender_cwd: senderCwd },
    { stateDir, endpoint, timeoutMs: 10000, signal },
  );
}
