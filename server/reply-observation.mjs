import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertClaudeCmdWrapperLive } from './claude-transport.mjs';
import { locateSenderRollout } from './sender-evidence.mjs';

/**
 * Tracked reply observation & explicit completion proof (Phase 2 + R2/R4 hardening).
 * Ported from KeeVeeG/codex-claude-desktop-bridge 0.4.2 `lib/reply-observation.mjs` (MIT).
 *
 * Scope:
 * - Full tracked replies & explicit completion (`bridge_prepare_tracked_send`, `observe_reply`,
 *   `bridge_complete`, `bridge_wait_reply`) supported for natively verified Codex Desktop <-> Claude Desktop pairs.
 * - Includes R2 checks: `verifyPeerHeader` (Codex rollout session_meta + moved-task latest turn_context),
 *   `checkLiveRegistration` (Claude live session registry recheck), `endpoint` / `host.threadId` verification
 *   in `prepareScopedObservation`, and bounded `checkMessageReceived` (`received` status).
 */

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PROOF_WINDOW = 256 * 1024;
const MAX_SCAN = 1024 * 1024;
const MAX_LINE = 128 * 1024;
const DESKTOP_ORIGINATORS = Object.freeze(['Codex Desktop', 'codex_work_desktop']);
const DESKTOP_SOURCES = Object.freeze(['exec', 'vscode']);

export const BRIDGE_SERVER_NAMES = Object.freeze(['tri-agent-bridge', 'tri-agent-bridge_tri-agent-bridge']);

const unavailable = (reason = 'unavailable') => {
  const err = new Error('Reply evidence unavailable for this receipt.');
  err.code = 'REPLY_EVIDENCE_UNAVAILABLE';
  err.reason = reason;
  throw err;
};
const samePath = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && path.isAbsolute(a) && path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const claudeTranscript = (env, session, cwd) =>
  path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${session}.jsonl`);

const validPeers = (peers) =>
  peers &&
  UUID.test(peers.claude?.id) &&
  UUID.test(peers.codex?.id) &&
  [peers.claude.cwd, peers.codex.cwd].every((cwd) => typeof cwd === 'string' && path.isAbsolute(cwd));

function readBytes(fd, n, at) {
  const b = Buffer.alloc(n);
  if (fs.readSync(fd, b, 0, n, at) !== n) unavailable();
  return b;
}

function withFile(file, fn) {
  if (!path.isAbsolute(file) || !samePath(fs.realpathSync.native(file), file)) unavailable();
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) unavailable();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const s = fs.fstatSync(fd, { bigint: true });
    const id = [s.dev, s.ino, s.birthtimeNs].join(':');
    if (!s.isFile() || s.nlink !== 1n || before.dev !== s.dev || before.ino !== s.ino || s.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      unavailable();
    }
    const result = fn(fd, Number(s.size), id);
    const after = fs.lstatSync(file, { bigint: true });
    if (
      !after.isFile() ||
      after.nlink !== 1n ||
      after.dev !== s.dev ||
      after.ino !== s.ino ||
      after.size < s.size ||
      (after.size === s.size && after.mtimeNs !== s.mtimeNs) ||
      !samePath(fs.realpathSync.native(file), file)
    ) {
      unavailable();
    }
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * R2: Verify Codex Desktop rollout session_meta header (and moved-task latest native turn_context.cwd).
 */
export function verifyPeerHeader(fd, size, codex) {
  const head = readBytes(fd, Math.min(size, MAX_LINE), 0);
  const end = head.indexOf(10);
  if (end < 0) unavailable();
  const row = JSON.parse(head.subarray(0, end).toString('utf8'));
  if (
    row.type !== 'session_meta' ||
    row.payload?.id !== codex.id ||
    !DESKTOP_ORIGINATORS.includes(row.payload.originator) ||
    !DESKTOP_SOURCES.includes(row.payload.source) ||
    row.payload.forked_from_id ||
    typeof row.payload.cwd !== 'string' ||
    !path.isAbsolute(row.payload.cwd)
  ) {
    unavailable();
  }
  if (samePath(row.payload.cwd, codex.cwd)) return;
  if (row.payload.source !== 'vscode') unavailable();

  const before = fs.fstatSync(fd, { bigint: true });
  if (before.size !== BigInt(size)) unavailable();
  const at = Math.max(0, size - MAX_SCAN);
  const tail = readBytes(fd, size - at, at);
  if (tail.at(-1) !== 10) unavailable();
  const first = at ? tail.indexOf(10) + 1 : end + 1;
  let turn;
  let cwd;
  for (const line of tail.subarray(first).toString('utf8').trimEnd().split('\n')) {
    if (!line) continue;
    const { type, payload } = JSON.parse(line);
    if (type === 'session_meta') unavailable();
    if (type === 'event_msg' && ['task_started', 'turn_started', 'thread_settings_applied'].includes(payload?.type)) {
      turn = payload.type === 'thread_settings_applied' ? undefined : payload.turn_id;
      cwd = undefined;
    } else if (type === 'turn_context') {
      cwd = UUID.test(turn) && payload?.turn_id === turn ? payload.cwd : undefined;
    }
  }
  const after = fs.fstatSync(fd, { bigint: true });
  if (
    after.size !== before.size ||
    after.ctimeNs !== before.ctimeNs ||
    after.mtimeNs !== before.mtimeNs ||
    typeof cwd !== 'string' ||
    !samePath(cwd, codex.cwd)
  ) {
    unavailable();
  }
}

/**
 * R2: Cheap live registration recheck of a Claude Desktop session's `<pid>.json` before completion or disclosure.
 */
export function checkLiveRegistration(config, endpoint, expected) {
  if (!endpoint || !Number.isSafeInteger(endpoint.pid) || endpoint.pid <= 0) unavailable();
  const dir =
    config.registryDir || path.join(config.env?.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');
  let verifiedRow = null;
  withFile(path.join(dir, `${endpoint.pid}.json`), (fd, size) => {
    if (size < 1 || size > 16384) unavailable();
    const row = JSON.parse(readBytes(fd, size, 0).toString('utf8'));
    const expId = expected?.id ?? endpoint.session_id ?? endpoint.sessionId;
    const expCwd = expected?.cwd ?? endpoint.cwd;
    if (
      row.sessionId !== expId ||
      row.pid !== endpoint.pid ||
      row.entrypoint !== 'claude-desktop' ||
      !samePath(row.cwd, expCwd) ||
      (row.procStart ?? row.procStartFt) !== endpoint.procStart ||
      row.pidDomain !== endpoint.pidDomain ||
      typeof row.messagingSocketPath !== 'string' ||
      typeof endpoint.socketPath !== 'string' ||
      row.messagingSocketPath.toLowerCase() !== endpoint.socketPath.toLowerCase()
    ) {
      unavailable();
    }
    verifiedRow = row;
  });

  if (endpoint.cmdWrapper) {
    try {
      assertClaudeCmdWrapperLive(endpoint.cmdWrapper, verifiedRow, {
        platform: config.platform ?? process.platform,
        windowsDir: config.windowsDir ?? null,
        inspectParentProcess: config.inspectParentProcess ?? null,
        expectedExecPath: config.expectedExecPath ?? process.execPath,
        expectedScriptPath: config.expectedScriptPath,
        expectedArgs: config.expectedArgs ?? process.argv.slice(2),
        selfStartTime: config.selfStartTime,
      });
    } catch {
      unavailable();
    }
  }
}

function boundary(fd, offset) {
  const len = Math.min(offset, 512);
  const tail = readBytes(fd, len, offset - len);
  if (offset && tail.at(-1) !== 10) unavailable();
  return sha(tail);
}

/**
 * Capture recipient transcript watermark & fresh reply handle before writing a tracked send.
 * R2: Verifies Claude Desktop endpoint, Codex host.threadId, and Codex rollout session_meta via verifyPeerHeader.
 */
export function prepareScopedObservation(env, route, peers, endpoint = null, host = null) {
  const endpointSessionId = endpoint?.session_id ?? endpoint?.sessionId;
  if (
    !validPeers(peers) ||
    route.from.kind === route.to.kind ||
    route[route.from.kind === 'codex' ? 'from' : 'to'].id !== peers.codex.id ||
    route[route.from.kind === 'claude' ? 'from' : 'to'].id !== peers.claude.id
  ) {
    unavailable('invalid_peers');
  }
  if (
    route.to.kind === 'claude' &&
    (endpoint?.entrypoint !== 'claude-desktop' || endpointSessionId !== peers.claude.id || !samePath(endpoint.cwd, peers.claude.cwd))
  ) {
    unavailable('endpoint_mismatch');
  }
  if (route.to.kind === 'codex' && host?.threadId !== route.to.id) {
    unavailable('host_unresolved');
  }
  const kind = route.to.kind;
  const file = kind === 'claude' ? claudeTranscript(env, peers.claude.id, peers.claude.cwd) : locateSenderRollout(peers.codex.id, env);
  const recorded = {
    claude: { id: peers.claude.id, cwd: peers.claude.cwd },
    codex: { id: peers.codex.id, cwd: peers.codex.cwd },
  };
  return withFile(file, (fd, size, fileId) => {
    if (kind === 'codex') verifyPeerHeader(fd, size, recorded.codex);
    return {
      version: 2,
      handle: 1,
      peers: recorded,
      file,
      fileId,
      offset: size,
      boundary: boundary(fd, size),
      reference: randomUUID(),
    };
  });
}

export function handleNote(mark) {
  return mark?.version === 2 && mark.handle === 1 ? `; reply ref "${mark.reference}"` : '';
}

export function recipientPosition(env, expectation) {
  const peers = expectation.peers;
  if (!validPeers(peers)) unavailable();
  const file =
    expectation.route.to.kind === 'claude'
      ? claudeTranscript(env, peers.claude.id, peers.claude.cwd)
      : locateSenderRollout(peers.codex.id, env);
  return withFile(file, (fd, size, fileId) => ({ file, fileId, offset: size }));
}

const sameKeys = (value, keys) =>
  value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === [...keys].sort().join();
const exactArguments = (value, handle, text) => sameKeys(value, ['reply_ref', 'text']) && value.reply_ref === handle && value.text === text;
const acknowledges = (value, record, done) =>
  value &&
  typeof value === 'object' &&
  value.status === 'completed' &&
  value.message_id === record.id &&
  value.text_sha === done.text_sha &&
  typeof value.idempotent === 'boolean';
const tryParse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * R4: Bounded fail-closed check of whether the exact tracked message has arrived in the recipient's transcript
 * (enables `bridge_wait_reply` to distinguish `received` vs `pending` without disclosing any unverified text).
 */
export function checkMessageReceived(env, record, mark) {
  try {
    const peers = mark?.peers;
    if (mark?.version !== 2 || mark.handle !== 1 || !validPeers(peers) || typeof mark.file !== 'string' || !Number.isSafeInteger(mark.offset)) {
      return false;
    }
    const kind = record.route?.to?.kind;
    const expected = kind === 'claude' ? claudeTranscript(env, peers.claude.id, peers.claude.cwd) : locateSenderRollout(peers.codex.id, env);
    if (!samePath(expected, mark.file)) return false;

    return withFile(expected, (fd, size, fileId) => {
      if (fileId !== mark.fileId || size <= mark.offset) return false;
      if (kind === 'codex') verifyPeerHeader(fd, size, peers.codex);
      if (boundary(fd, mark.offset) !== mark.boundary) return false;
      const end = Math.min(size, mark.offset + MAX_SCAN);
      const text = readBytes(fd, end - mark.offset, mark.offset).toString('utf8');
      const last = text.lastIndexOf('\n');
      if (last < 0) return false;
      const lines = text.slice(0, last).split('\n');

      if (kind === 'claude') {
        const wire = record.receipt?.written_id || record.receipt?.messageId;
        const own = (row) =>
          row.sessionId === peers.claude.id && samePath(row.cwd, peers.claude.cwd) && row.isSidechain === false && !row.agentId;
        for (const line of lines) {
          const row = tryParse(line);
          if (!row || !own(row)) continue;
          if (wire && row.uuid === wire && row.type === 'user' && row.isMeta === true) {
            const content = typeof row.message?.content === 'string' ? row.message.content : '';
            if (content.includes(mark.reference)) return true;
          }
          const queued = row.type === 'attachment' && row.attachment?.type === 'queued_command' ? row.attachment : null;
          if (queued && wire && queued.source_uuid === wire && queued.origin?.kind === 'peer' && queued.origin?.msg_id === wire) {
            return true;
          }
        }
        return false;
      }

      if (kind === 'codex') {
        const expectedSourceTag = `<source_thread_id>${peers.codex.id}</source_thread_id>`;
        for (const line of lines) {
          const row = tryParse(line);
          const p = row?.payload;
          // Q5: Match Codex Desktop's actual <codex_delegation> payload inside function_call_output
          if (
            row?.type === 'response_item' &&
            p?.type === 'function_call_output' &&
            p.namespace === 'codex_app' &&
            p.name === 'send_message_to_thread' &&
            typeof p.output === 'string' &&
            p.output.includes('<codex_delegation>') &&
            p.output.includes(expectedSourceTag) &&
            p.output.includes(mark.reference) &&
            p.output.includes(record.id)
          ) {
            return true;
          }
        }
      }
      return false;
    });
  } catch {
    return false;
  }
}

/**
 * Prove an explicit `bridge_complete` completion inside the recipient's own host transcript (±256 KiB window).
 */
export function proveCompletion(env, record, handle, done) {
  const mark = record.receipt?.reply_observation;
  const peers = mark?.peers;
  if (mark?.version !== 2 || mark.handle !== 1 || !validPeers(peers)) unavailable();
  const kind = record.route.to.kind;
  const expected =
    kind === 'claude' ? claudeTranscript(env, peers.claude.id, peers.claude.cwd) : locateSenderRollout(peers.codex.id, env);
  const evidence = done?.evidence;
  if (!evidence || !samePath(evidence.file, expected) || !Number.isSafeInteger(evidence.offset) || evidence.offset < 0) {
    unavailable();
  }
  const rows = withFile(expected, (fd, size, id) => {
    if (id !== evidence.fileId || size < evidence.offset) unavailable();
    const start = Math.max(0, evidence.offset - PROOF_WINDOW);
    const end = Math.min(size, evidence.offset + PROOF_WINDOW);
    const bytes = readBytes(fd, end - start, start);
    const text = bytes.toString('utf8');
    const first = start ? text.indexOf('\n') + 1 : 0;
    const last = text.lastIndexOf('\n');
    if (last < first) return [];
    return text
      .slice(first, last)
      .split('\n')
      .map((line) => tryParse(line))
      .filter(Boolean);
  });

  if (kind === 'codex') {
    if (typeof done.turn_id !== 'string' || !done.turn_id) unavailable();
    return rows.some((row) => {
      const p = row.payload;
      const item = p?.item;
      return (
        row.type === 'event_msg' &&
        p?.type === 'item_completed' &&
        p.thread_id === peers.codex.id &&
        p.turn_id === done.turn_id &&
        item?.type === 'McpToolCall' &&
        typeof item.id === 'string' &&
        item.id.length > 0 &&
        BRIDGE_SERVER_NAMES.includes(item.server) &&
        item.tool === 'bridge_complete' &&
        item.status === 'completed' &&
        exactArguments(item.arguments, handle, done.text) &&
        item.result &&
        typeof item.result === 'object' &&
        item.result.isError !== true &&
        acknowledges(item.result.structuredContent, record, done)
      );
    });
  }

  const claudeTools = new Set(BRIDGE_SERVER_NAMES.map((s) => `mcp__${s}__bridge_complete`));
  const own = (row) =>
    row.sessionId === peers.claude.id && samePath(row.cwd, peers.claude.cwd) && row.isSidechain === false && !row.agentId;
  const calls = new Map();
  for (const row of rows) {
    if (!own(row) || !UUID.test(row.uuid)) continue;
    if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
      for (const part of row.message.content) {
        if (part.type === 'tool_use' && claudeTools.has(part.name) && typeof part.id === 'string' && part.id && exactArguments(part.input, handle, done.text)) {
          calls.set(part.id, row.uuid);
        }
      }
    }
    if (row.type === 'user' && Array.isArray(row.message?.content)) {
      for (const part of row.message.content) {
        if (part.type !== 'tool_result' || !calls.has(part.tool_use_id) || part.is_error === true) continue;
        const call = calls.get(part.tool_use_id);
        if (!UUID.test(row.parentUuid) || row.parentUuid !== call || row.sourceToolAssistantUUID !== call) continue;
        const texts = Array.isArray(part.content)
          ? part.content.filter((item) => item?.type === 'text').map((item) => item.text)
          : [part.content];
        if (texts.length && typeof texts[0] === 'string' && acknowledges(tryParse(texts[0]), record, done)) return true;
      }
    }
  }
  return false;
}
