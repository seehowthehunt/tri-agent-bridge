#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensurePrivateStateDir, getStateDir, readJsonlTail, restrictFileAclToCurrentUser, writeJsonAtomic } from './file-utils.mjs';
import { resolveAgentApiSpec, runProcess } from './process-utils.mjs';
import { createProjectGate } from './project-gate.mjs';

/**
 * Hardened Antigravity Desktop Native Inbox Sidecar (M1, M2, H2, H6).
 *
 * - Zero polling, zero timers, ~0% idle CPU: purely event-driven Named Pipe listener.
 * - M1: Uses an unpredictable per-instance Named Pipe + 32-byte random auth token stored
 *   in `<stateDir>/agy-inbox.json` (0o600 regular file). Every RPC call must authenticate
 *   with timing-safe token comparison, and server returns `server_pid` for mutual verification.
 * - M1: Sidecar enforces read-only `createProjectGate` on send_message / read_conversation / list_conversations.
 * - M2: Whitelist-validates conversation_id, passes `--` before positional args to `agentapi`,
 *   and enforces a safe 24 KiB Windows command-line size cap.
 * - NEVER writes ANTIGRAVITY_CSRF_TOKEN or ANTIGRAVITY_LS_ADDRESS to disk.
 */

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_AGENTAPI_CONTENT_BYTES = 24 * 1024;
const META_CACHE_TTL_MS = 30_000;
// PreToolUse runs BEFORE Antigravity Desktop's interactive permission dialog; 120s gives
// users comfortable time to read and approve a tool call without expiring the single-use
// (toolName, argsHash, mcp_ppid)-bound RAM attestation.
const ATTESTATION_TTL_MS = 120_000;
const MAX_ATTESTATIONS = 256;
const CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
export const INBOX_REGISTRY_FILE = 'agy-inbox.json';

export function getInboxRegistryPath(stateDir = null) {
  return path.join(getStateDir(stateDir), INBOX_REGISTRY_FILE);
}

export function generateAntigravityInboxPipePath(username = os.userInfo().username, platform = process.platform) {
  if (process.env.TRI_BRIDGE_AGY_PIPE) return process.env.TRI_BRIDGE_AGY_PIPE;
  const userHash = crypto.createHash('sha256').update(String(username).toLowerCase()).digest('hex').slice(0, 12);
  const nonce = crypto.randomBytes(6).toString('hex');
  if (platform === 'win32') {
    return `\\\\.\\pipe\\tri-agent-bridge-agy-inbox-${userHash}-${nonce}`;
  }
  return path.join(os.tmpdir(), `tri-agent-bridge-agy-inbox-${userHash}-${nonce}.sock`);
}

function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

function timingSafeTokenMatch(expectedHex, provided) {
  if (typeof expectedHex !== 'string' || typeof provided !== 'string') return false;
  const a = Buffer.from(expectedHex, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function validateConversationId(id) {
  const s = String(id || '').trim();
  if (!CONVERSATION_ID_RE.test(s)) {
    throw new Error(`Invalid conversation_id "${s}". Must match ${CONVERSATION_ID_RE}.`);
  }
  return s;
}

function uriToLocalPath(uri) {
  if (!uri || typeof uri !== 'string') return null;
  if (!uri.startsWith('file://')) return uri;
  try {
    return fileURLToPath(uri);
  } catch {
    return decodeURIComponent(uri.replace(/^file:\/\/\/?/i, ''));
  }
}

export function extractWorkspacePathFromMetadata(metaJson) {
  const inner = metaJson?.response?.conversationMetadata?.metadata || metaJson?.metadata || metaJson || {};
  const ws = Array.isArray(inner.workspaces) ? inner.workspaces : [];
  for (const entry of ws) {
    if (entry?.workspaceFolderAbsoluteUri) return uriToLocalPath(entry.workspaceFolderAbsoluteUri);
  }
  const uris = Array.isArray(inner.workspaceUris) ? inner.workspaceUris : [];
  for (const u of uris) {
    if (typeof u === 'string' && u) return uriToLocalPath(u);
  }
  return null;
}

export function createAntigravitySidecarServer(options = {}) {
  const env = options.env || process.env;
  const stateDir = options.stateDir || getStateDir();
  const pipePath = options.pipePath || generateAntigravityInboxPipePath();
  const authToken = options.authToken || crypto.randomBytes(32).toString('hex');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const agentApiRunner = options.agentApiRunner || null;
  const appDataDir = options.appDataDir || env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  const policyGate = options.policyGate || createProjectGate(env, { policyFile: options.policyFile });
  const registryPath = getInboxRegistryPath(stateDir);
  const expectedParentPid = Number.isSafeInteger(options.parentPid) && options.parentPid > 0 ? options.parentPid : process.ppid;

  const metaCache = new Map();
  // Single-use, bounded in-memory call attestations registered by Antigravity PreToolUse hook
  const attestationTtlMs =
    Number.isFinite(options.attestationTtlMs) && options.attestationTtlMs > 0
      ? Math.trunc(options.attestationTtlMs)
      : ATTESTATION_TTL_MS;
  const callAttestations = new Map();
  let attestationCount = 0;
  let lastAttestationAt = null;

  function pruneExpiredAttestations(now = Date.now()) {
    let total = 0;
    for (const [key, entries] of callAttestations.entries()) {
      const fresh = entries.filter((e) => e.expiresAt > now);
      if (fresh.length === 0) callAttestations.delete(key);
      else {
        callAttestations.set(key, fresh);
        total += fresh.length;
      }
    }
    if (total > MAX_ATTESTATIONS) {
      for (const key of callAttestations.keys()) {
        if (total <= MAX_ATTESTATIONS) break;
        total -= callAttestations.get(key).length;
        callAttestations.delete(key);
      }
    }
  }

  function getAgentApiSpec() {
    return resolveAgentApiSpec(env);
  }

  async function runAgentApi(args, timeoutMs = 15000) {
    if (agentApiRunner) return agentApiRunner(args, { timeoutMs });
    const spec = getAgentApiSpec();
    if (!spec) throw new Error('Antigravity agentapi binary not found in Sidecar environment.');
    return runProcess(spec, args, { env, timeoutMs });
  }

  async function callConversationService(method, body = {}) {
    const address = env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
    if (!address || !csrf) {
      throw new Error('Antigravity ConversationService credentials are not available in this Sidecar process.');
    }
    const baseUrl = address.startsWith('http://') || address.startsWith('https://')
      ? address.replace(/\/+$/, '')
      : `http://${address}`;
    const url = `${baseUrl}/product.v1.ConversationService/${method}`;

    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });

    const text = await resp.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!resp.ok) {
      throw new Error(data?.message || data?.raw || `ConversationService ${method} failed (HTTP ${resp.status})`);
    }
    return data;
  }

  async function getConversationWorkspace(conversationId) {
    const id = validateConversationId(conversationId);
    const cached = metaCache.get(id);
    if (cached && cached.expiresAt > Date.now()) return cached;
    try {
      const res = await runAgentApi(['get-conversation-metadata', id], 8000);
      if (res.exitCode === 0 && res.stdout.trim()) {
        const parsed = JSON.parse(res.stdout);
        const cwd = extractWorkspacePathFromMetadata(parsed);
        const inner = parsed?.response?.conversationMetadata?.metadata || {};
        const info = { cwd, projectId: inner.projectId || null, expiresAt: Date.now() + META_CACHE_TTL_MS };
        metaCache.set(id, info);
        return info;
      }
    } catch {
      // fall through
    }
    return { cwd: null, projectId: null };
  }

  async function listEnrichedConversations({ limit = 20, includeArchived = false } = {}) {
    const pageSize = Math.max(1, Math.min(Number(limit) || 20, 50));
    const data = await callConversationService('ListConversations', { pageSize, includeArchived });
    const rawList = Array.isArray(data?.conversations) ? data.conversations : [];
    return Promise.all(
      rawList.map(async (conv) => {
        const wsInfo = await getConversationWorkspace(conv.id);
        return {
          conversation_id: conv.id,
          title: conv.annotations?.title || conv.state?.summary || '(untitled)',
          summary: conv.state?.summary || '',
          run_state: conv.state?.runState || 'RUN_STATE_UNSPECIFIED',
          cwd: wsInfo.cwd,
          project_id: conv.metadata?.projectId || wsInfo.projectId || null,
          updated_at: conv.state?.updateTime || conv.metadata?.createTime || null,
          tags: conv.annotations?.tags || conv.metadata?.tags || [],
        };
      }),
    );
  }

  async function handleRpc(method, params = {}, auth = null) {
    // M1: Mandatory per-call authentication
    if (!timingSafeTokenMatch(authToken, auth?.token)) {
      throw Object.assign(new Error('Unauthorized: invalid Sidecar inbox auth token.'), { code: 'UNAUTHORIZED' });
    }

    if (method === 'ping') {
      const spec = getAgentApiSpec();
      // Q3: Never disclose parent_pid in ping responses
      return {
        ok: true,
        pid: process.pid,
        agentapi_ready: Boolean(agentApiRunner || spec),
        conversation_service_ready: Boolean(env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN),
        policy_enabled: Boolean(policyGate?.enabled),
        hook_attestation: { count: attestationCount, last_at: lastAttestationAt },
        platform: process.platform,
      };
    }

    // Q3: Pure RAM (<1ms, zero agentapi calls) single-use per-call attestation registration
    if (method === 'register_call_attestation') {
      const conversationId = validateConversationId(params.conversation_id);
      const toolName = typeof params.tool_name === 'string' && /^[a-z0-9_]{1,80}$/.test(params.tool_name) ? params.tool_name : '';
      const argsHash = typeof params.args_sha256 === 'string' && /^[a-f0-9]{64}$/.test(params.args_sha256) ? params.args_sha256 : '';
      if (!toolName || !argsHash) {
        throw new Error('Invalid attestation parameters (tool_name and args_sha256 are required).');
      }
      const now = Date.now();
      pruneExpiredAttestations(now);
      const key = `${toolName}:${argsHash}`;
      const existing = callAttestations.get(key) || [];
      existing.push({
        conversationId,
        toolUseId: typeof params.tool_use_id === 'string' ? params.tool_use_id.slice(0, 128) : null,
        stepIdx: Number.isSafeInteger(params.step_idx) ? params.step_idx : null,
        expiresAt: now + attestationTtlMs,
      });
      callAttestations.set(key, existing);
      attestationCount++;
      lastAttestationAt = now;
      return { ok: true, attested: true, conversation_id: conversationId };
    }

    // Q3: Atomically consume single-use attestation, verify parent PID (in RAM only), then resolve workspace via agentapi
    if (method === 'consume_call_attestation') {
      const toolName = typeof params.tool_name === 'string' ? params.tool_name : '';
      const argsHash = typeof params.args_sha256 === 'string' ? params.args_sha256 : '';
      const mcpPpid = params.mcp_ppid;
      if (!Number.isSafeInteger(mcpPpid) || mcpPpid !== expectedParentPid) {
        throw Object.assign(
          new Error(
            'Antigravity MCP host parent PID mismatch. External --host antigravity processes cannot claim Antigravity session identity.',
          ),
          { code: 'PARENT_PID_MISMATCH' },
        );
      }
      const now = Date.now();
      pruneExpiredAttestations(now);
      const key = `${toolName}:${argsHash}`;
      const entries = callAttestations.get(key) || [];
      if (entries.length === 0) {
        return { ok: true, attested: false, reason: 'none' };
      }
      const distinctConvs = new Set(entries.map((e) => e.conversationId));
      if (distinctConvs.size > 1) {
        // Fail closed on concurrent cross-conversation collision for identical (toolName, argsHash)
        callAttestations.delete(key);
        return { ok: true, attested: false, reason: 'ambiguous_collision' };
      }
      const claimed = entries.shift();
      if (entries.length === 0) callAttestations.delete(key);
      else callAttestations.set(key, entries);
      const wsInfo = await getConversationWorkspace(claimed.conversationId);
      return {
        ok: true,
        attested: true,
        conversation_id: claimed.conversationId,
        cwd: wsInfo.cwd || null,
        tool_use_id: claimed.toolUseId,
        step_idx: claimed.stepIdx,
      };
    }

    if (method === 'list_conversations') {
      const chats = await listEnrichedConversations({
        limit: params.limit || 20,
        includeArchived: Boolean(params.include_archived),
      });

      // M1 + R1: Sidecar enforces read-only policy filter whenever policy is active
      if (policyGate?.enabled) {
        const senderCwd = typeof params.sender_cwd === 'string' ? params.sender_cwd : null;
        if (!senderCwd) {
          return { ok: true, transport: 'antigravity_sidecar_pipe', count: 0, hidden_by_policy: chats.length, chats: [] };
        }
        const allowedSet = policyGate.visible({
          direction: params.same_project_only === true ? 'same_project' : 'to_antigravity',
          senderCwd,
          recipientCwds: chats.map((c) => c.cwd),
        });
        const visible = chats.filter((c) => c.cwd && allowedSet.has(c.cwd));
        return {
          ok: true,
          transport: 'antigravity_sidecar_pipe',
          count: visible.length,
          hidden_by_policy: chats.length - visible.length,
          chats: visible,
        };
      }

      return { ok: true, transport: 'antigravity_sidecar_pipe', count: chats.length, hidden_by_policy: 0, chats };
    }

    if (method === 'get_conversation') {
      const conversationId = validateConversationId(params.conversation_id);
      const [convRes, wsInfo] = await Promise.all([
        callConversationService('GetConversation', { conversationId }).catch(() => null),
        getConversationWorkspace(conversationId),
      ]);
      const conv = convRes?.conversation || convRes || {};
      return {
        ok: true,
        conversation_id: conversationId,
        title: conv.annotations?.title || conv.state?.summary || '(untitled)',
        summary: conv.state?.summary || '',
        run_state: conv.state?.runState || 'RUN_STATE_UNSPECIFIED',
        cwd: wsInfo.cwd,
        project_id: conv.metadata?.projectId || wsInfo.projectId || null,
        updated_at: conv.state?.updateTime || null,
      };
    }

    if (method === 'send_message') {
      const conversationId = validateConversationId(params.conversation_id);
      const content = String(params.content || '').trim();
      const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim().slice(0, 120) : '';
      if (!content) throw new Error('content is required.');
      if (Buffer.byteLength(content, 'utf8') > MAX_AGENTAPI_CONTENT_BYTES) {
        throw new Error(`Message exceeds Windows agentapi limit (${MAX_AGENTAPI_CONTENT_BYTES} bytes). Send a shorter summary or use bridge_handoff.`);
      }

      // M1 + R1: Sidecar-side policy authorization + pre-write recheck
      const wsInfo = await getConversationWorkspace(conversationId);
      let authorized = null;
      if (policyGate?.enabled) {
        authorized = policyGate.authorize({
          direction: params.same_project_only === true ? 'same_project' : 'to_antigravity',
          senderCwd: params.sender_cwd || null,
          recipientCwd: wsInfo.cwd,
        });
        policyGate.recheck(authorized);
      }

      // M2: Always separate positional args with `--`
      const args = ['send-message'];
      if (title) args.push(`--title=${title}`);
      args.push('--', conversationId, content);

      const res = await runAgentApi(args, 20000);
      if (res.exitCode !== 0 || res.timedOut) {
        throw new Error(
          res.stderr?.trim() || res.stdout?.trim() || res.spawnError || `agentapi send-message exited with ${res.exitCode}`,
        );
      }
      // Q5: Do NOT include agentapi stdout in receipts so message bodies are never copied into deliveries.json
      return {
        ok: true,
        transport: 'antigravity_sidecar_pipe',
        method: 'agentapi:send-message',
        conversation_id: conversationId,
        cwd: wsInfo.cwd,
      };
    }

    if (method === 'new_conversation') {
      // Low finding fix: under restricted policy, new_conversation cannot guarantee target workspace beforehand
      if (policyGate?.enabled) {
        throw new Error(
          'new_conversation is disabled while project policy is active because target workspace cannot be verified before creation. Message an existing authorized Antigravity conversation instead.',
        );
      }
      const prompt = String(params.prompt || '').trim();
      if (!prompt) throw new Error('prompt is required.');
      if (Buffer.byteLength(prompt, 'utf8') > MAX_AGENTAPI_CONTENT_BYTES) {
        throw new Error(`Prompt exceeds Windows agentapi limit (${MAX_AGENTAPI_CONTENT_BYTES} bytes).`);
      }
      const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim().slice(0, 120) : '';
      const model = typeof params.model === 'string' && params.model.trim() ? params.model.trim() : '';

      const args = ['new-conversation'];
      if (model) args.push(`--model=${model}`);
      if (title) args.push(`--title=${title}`);
      args.push('--', prompt);

      const res = await runAgentApi(args, 20000);
      if (res.exitCode !== 0 || res.timedOut) {
        throw new Error(
          res.stderr?.trim() || res.stdout?.trim() || res.spawnError || `agentapi new-conversation exited with ${res.exitCode}`,
        );
      }
      // Q5: Omit raw agentapi stdout from receipt
      return {
        ok: true,
        transport: 'antigravity_sidecar_pipe',
        method: 'agentapi:new-conversation',
      };
    }

    if (method === 'read_conversation') {
      const conversationId = validateConversationId(params.conversation_id);
      const wsInfo = await getConversationWorkspace(conversationId);
      // H6 + M1: Enforce same-project policy BEFORE opening transcript file
      if (policyGate?.enabled) {
        policyGate.checkSameProject({ senderCwd: params.sender_cwd || null, recipientCwd: wsInfo.cwd });
      }
      const maxMessages = Math.max(1, Math.min(Number(params.max_messages) || 20, 100));
      const transcriptPath = path.join(appDataDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');

      if (!fs.existsSync(transcriptPath)) {
        return {
          ok: false,
          conversation_id: conversationId,
          cwd: wsInfo.cwd,
          error: `Transcript file not found for conversation "${conversationId}".`,
        };
      }

      const tail = readJsonlTail(transcriptPath, { maxLines: Math.max(100, maxMessages * 6) });
      const messages = [];
      for (const line of tail.lines) {
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        const role = evt.role || evt.type || evt.author || null;
        let text = '';
        if (typeof evt.text === 'string') text = evt.text;
        else if (typeof evt.content === 'string') text = evt.content;
        else if (typeof evt.message === 'string') text = evt.message;
        else if (Array.isArray(evt.parts)) {
          text = evt.parts.map((p) => (typeof p === 'string' ? p : p?.text || '')).filter(Boolean).join('\n');
        } else if (Array.isArray(evt.content)) {
          text = evt.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).filter(Boolean).join('\n');
        }
        text = text.trim();
        if (text && role && /user|model|assistant|agent/i.test(String(role))) {
          messages.push({
            role: /user/i.test(String(role)) ? 'user' : 'assistant',
            timestamp: evt.timestamp || evt.createdAt || null,
            text,
          });
        }
      }

      return {
        ok: true,
        transport: 'antigravity_transcript_tail',
        conversation_id: conversationId,
        cwd: wsInfo.cwd,
        truncated: tail.truncated,
        messages: messages.slice(-maxMessages),
      };
    }

    throw new Error(`Unknown Sidecar Inbox RPC method: ${method}`);
  }

  const server = net.createServer((socket) => {
    let pending = Buffer.alloc(0);

    socket.on('error', () => {});

    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4) {
        const length = pending.readUInt32LE(0);
        if (length === 0 || length > MAX_FRAME_BYTES) {
          socket.destroy();
          return;
        }
        if (pending.length < length + 4) return;
        const payload = pending.subarray(4, length + 4);
        pending = pending.subarray(length + 4);

        let req;
        try {
          req = JSON.parse(payload.toString('utf8'));
        } catch {
          socket.write(encodeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }));
          continue;
        }

        const reqId = req?.id ?? null;
        handleRpc(req?.method, req?.params || {}, req?.auth || null)
          .then((result) => {
            if (!socket.destroyed) {
              socket.write(encodeFrame({ jsonrpc: '2.0', id: reqId, server_pid: process.pid, result }));
            }
          })
          .catch((err) => {
            if (!socket.destroyed) {
              socket.write(
                encodeFrame({
                  jsonrpc: '2.0',
                  id: reqId,
                  server_pid: process.pid,
                  error: { code: err?.code === 'UNAUTHORIZED' ? -32001 : -32000, message: err?.message || String(err) },
                }),
              );
            }
          });
      }
    });
  });

  async function start() {
    if (process.platform !== 'win32' && fs.existsSync(pipePath)) {
      try {
        fs.unlinkSync(pipePath);
      } catch {
        // ignore
      }
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(pipePath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    // Round 4 #2/#3: Restrict parent stateDir ACL FIRST (OI/CI) so agy-inbox.json inherits restricted ACL on creation
    ensurePrivateStateDir(path.dirname(registryPath));
    writeJsonAtomic(
      registryPath,
      {
        schemaVersion: 1,
        pipePath,
        token: authToken,
        pid: process.pid,
        startedAt: Date.now(),
      },
      { mode: 0o600 },
    );
    restrictFileAclToCurrentUser(registryPath);
    return { pipePath, registryPath, pid: process.pid };
  }

  async function close() {
    await new Promise((resolve) => server.close(() => resolve()));
    try {
      if (fs.existsSync(registryPath)) {
        const cur = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
        if (cur?.pid === process.pid && cur?.pipePath === pipePath) {
          fs.unlinkSync(registryPath);
        }
      }
    } catch {
      // ignore
    }
    if (process.platform !== 'win32' && fs.existsSync(pipePath)) {
      try {
        fs.unlinkSync(pipePath);
      } catch {
        // ignore
      }
    }
  }

  return { server, pipePath, authToken, registryPath, start, close, handleRpc };
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  const inbox = createAntigravitySidecarServer();
  inbox
    .start()
    .then(({ pipePath }) => {
      process.stderr.write(`[tri-agent-bridge] Authenticated Antigravity Sidecar Inbox listening on ${pipePath}\n`);
    })
    .catch((err) => {
      process.stderr.write(`[tri-agent-bridge] Sidecar Inbox startup failed: ${err?.stack || err}\n`);
      process.exit(1);
    });

  const shutdown = () => {
    inbox.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
