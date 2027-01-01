import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/**
 * Codex Desktop sender-mode evidence verifier (ported from KeeVeeG 0.4.2-local.1, MIT).
 * Includes `firstTurnSettingsAgree` fix so first-turn messages in a brand-new Codex chat
 * are verified without false `turn_inactive` rejections.
 *
 * Returns 'prompting' or 'bypass' (plus cheap `isCurrent()` stamp check) ONLY when the
 * active turn record under CODEX_HOME/sessions cryptographically/structurally matches.
 */

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const DESKTOP_ORIGINATORS = Object.freeze(['Codex Desktop', 'codex_work_desktop']);
export const DESKTOP_SOURCES = Object.freeze(['exec', 'vscode']);
const MAX_HEADER = 128 * 1024;
const READ_BLOCK = 1024 * 1024;
const DEFAULT_MAX_SCAN_BYTES = 1024 * 1024 * 1024; // 1 GiB (handles marathon turns with many 15 MiB compacted records)
const MIN_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_CONFIGURED_SCAN_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_PARSE_LINE_BYTES = 256 * 1024;
const MAX_SCAN_MS = 8000;
const DAY = 24 * 60 * 60 * 1000;
const SKIPPABLE_OVERSIZED_LINE_RE =
  /^\{\s*(?:"[a-zA-Z0-9_]+"\s*:\s*(?:"[^"\\]*"|\d+|true|false|null)\s*,\s*){0,4}"type"\s*:\s*"(compacted|response_item|token_usage_record)"\s*,/;

function resolveMaxScanBytes(env = process.env, overrideBytes = null) {
  if (Number.isFinite(overrideBytes) && overrideBytes > 0) return Math.trunc(overrideBytes);
  const rawMb = env?.TRI_BRIDGE_CODEX_MAX_SCAN_MB;
  if (rawMb !== undefined && rawMb !== '') {
    const mb = Number(rawMb);
    if (Number.isFinite(mb) && mb > 0) {
      return Math.max(MIN_SCAN_BYTES, Math.min(MAX_CONFIGURED_SCAN_BYTES, Math.trunc(mb * 1024 * 1024)));
    }
  }
  return DEFAULT_MAX_SCAN_BYTES;
}

const refuse = (message) => Object.assign(new Error(`${message} No message was sent.`), { code: 'SENDER_MODE_UNVERIFIED' });
const evidenceRefusal = (reason, message) => Object.assign(refuse(message), { reason });
const changedRefusal = (message) => Object.assign(refuse(message), { changed: true });
const pad = (value) => String(value).padStart(2, '0');
const samePath = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();
const inside = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
};

function sessionsRoot(env) {
  try {
    return fs.realpathSync.native(path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions'));
  } catch {
    throw refuse('The Codex sessions directory cannot be verified.');
  }
}

export function locateSenderRollout(threadId, env = process.env) {
  if (!UUID_V7.test(threadId)) {
    throw refuse('This Codex task ID does not carry a UUIDv7 creation time, so its record cannot be located.');
  }
  const created = parseInt(threadId.replaceAll('-', '').slice(0, 12), 16);
  const sessions = sessionsRoot(env);
  const suffix = `-${threadId.toLowerCase()}.jsonl`;
  const found = [];
  for (const offset of [-DAY, 0, DAY]) {
    const day = new Date(created + offset);
    const dir = path.join(sessions, String(day.getFullYear()), pad(day.getMonth() + 1), pad(day.getDate()));
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw refuse('A Codex session directory could not be read, so this task record cannot be verified unique.');
    }
    for (const name of names) {
      if (name.startsWith('rollout-') && name.toLowerCase().endsWith(suffix)) {
        found.push(path.join(dir, name));
      }
    }
  }
  if (found.length !== 1) {
    throw refuse(
      found.length
        ? 'More than one record claims this Codex task.'
        : 'This Codex task has no record of its own to verify.',
    );
  }
  return found[0];
}

function readAt(fd, length, position) {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const count = fs.readSync(fd, bytes, offset, length - offset, position + offset);
    if (!count) break;
    offset += count;
  }
  return bytes.subarray(0, offset);
}

function* tailRecords(fd, size, firstRecord, { maxScanBytes = DEFAULT_MAX_SCAN_BYTES, maxScanMs = MAX_SCAN_MS } = {}) {
  if (!size || readAt(fd, 1, size - 1)[0] !== 10) {
    throw evidenceRefusal('record_incomplete', 'The Codex task record is incomplete.');
  }
  let cursor = size - 1;
  const floor = Math.max(firstRecord, cursor - maxScanBytes);
  const deadline = performance.now() + maxScanMs;
  let parts = [];
  let length = 0;
  let oversized = false;
  let oversizedLastNonWs = 0;
  let oversizedNextHead = Buffer.alloc(0);

  const findLastNonWsByte = (buf) => {
    for (let k = buf.length - 1; k >= 0; k--) {
      const b = buf[k];
      if (b !== 32 && b !== 9 && b !== 13) return b;
    }
    return 0;
  };

  const resetLine = () => {
    parts = [];
    length = 0;
    oversized = false;
    oversizedLastNonWs = 0;
    oversizedNextHead = Buffer.alloc(0);
  };

  const appendTailPart = (slice) => {
    if (!slice.length) return;
    if (!oversized && length + slice.length <= MAX_PARSE_LINE_BYTES) {
      parts.push(slice);
      length += slice.length;
      return;
    }
    // Line exceeds MAX_PARSE_LINE_BYTES (e.g. a 15 MiB `compacted` or tool-output line):
    // drop middle payload bytes to avoid multi-MB allocations & V8 JSON.parse overhead,
    // retaining only the trailing non-whitespace byte and the earliest 512 bytes seen so far
    // so chunk-boundary splits right inside the JSON header still validate cleanly.
    if (!oversized) {
      for (const p of parts) {
        const b = findLastNonWsByte(p);
        if (b) {
          oversizedLastNonWs = b;
          break;
        }
      }
      const prevHead = parts.length ? Buffer.concat(parts.reverse(), length).subarray(0, 512) : Buffer.alloc(0);
      parts = [];
      oversized = true;
      oversizedNextHead = Buffer.concat([slice.subarray(0, Math.min(slice.length, 512)), prevHead]).subarray(0, 512);
    } else {
      oversizedNextHead = Buffer.concat([slice.subarray(0, Math.min(slice.length, 512)), oversizedNextHead]).subarray(0, 512);
    }
    if (!oversizedLastNonWs) {
      oversizedLastNonWs = findLastNonWsByte(slice);
    }
    length += slice.length;
  };

  const parse = (prefix) => {
    const totalLen = prefix.length + length;
    if (oversized || totalLen > MAX_PARSE_LINE_BYTES) {
      const lastByte = oversized
        ? oversizedLastNonWs || findLastNonWsByte(prefix)
        : (() => {
            for (const p of parts) {
              const b = findLastNonWsByte(p);
              if (b) return b;
            }
            return findLastNonWsByte(prefix);
          })();
      let headBuf = prefix.subarray(0, Math.min(prefix.length, 512));
      if (headBuf.length < 512) {
        const tailHead = oversized
          ? oversizedNextHead
          : parts.length
            ? Buffer.concat(parts.reverse(), length).subarray(0, 512)
            : Buffer.alloc(0);
        headBuf = Buffer.concat([headBuf, tailHead]).subarray(0, 512);
      }
      const headText = headBuf.toString('utf8');
      resetLine();
      const m = lastByte === 125 ? SKIPPABLE_OVERSIZED_LINE_RE.exec(headText) : null;
      if (!m) {
        throw evidenceRefusal('record_unreadable', 'The Codex task record has an unreadable or oversized lifecycle line.');
      }
      return { type: m[1], payload: null };
    }

    const bytes = parts.length ? Buffer.concat([prefix, ...parts.reverse()], totalLen) : prefix;
    resetLine();
    try {
      const row = JSON.parse(bytes.toString('utf8'));
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Invalid record');
      return row;
    } catch {
      throw evidenceRefusal('record_unreadable', 'The Codex task record has an unreadable line.');
    }
  };

  while (cursor > floor) {
    if (performance.now() > deadline) {
      throw evidenceRefusal('scan_budget_exceeded', 'The Codex current-turn evidence scan reached its time limit.');
    }
    const start = Math.max(floor, cursor - READ_BLOCK);
    const bytes = readAt(fd, cursor - start, start);
    if (bytes.length !== cursor - start) {
      throw changedRefusal('The Codex task record changed while its current turn was read.');
    }
    let right = bytes.length;
    for (let i = bytes.length - 1; i >= 0; i--) {
      if (bytes[i] !== 10) continue;
      yield parse(bytes.subarray(i + 1, right));
      right = i;
    }
    if (right) {
      appendTailPart(bytes.subarray(0, right));
    }
    cursor = start;
  }
  if (cursor > firstRecord) {
    const limitMb = Math.round(maxScanBytes / (1024 * 1024));
    throw evidenceRefusal(
      'scan_budget_exceeded',
      `The Codex current-turn evidence scan reached its ${limitMb} MiB limit.`,
    );
  }
  if (parts.length || oversized) yield parse(Buffer.alloc(0));
}

const securityKeys = ['cwd', 'approval_policy', 'approvals_reviewer', 'permission_profile'];
const securitySnapshot = (value) => securityKeys.map((key) => value?.[key]);

function firstTurnSettingsAgree(settings, context) {
  if (!settings || !context) return false;
  const shared = Object.keys(settings).filter((key) => Object.hasOwn(context, key));
  return securityKeys.every((key) => shared.includes(key)) && shared.every((key) => isDeepStrictEqual(settings[key], context[key]));
}

function currentTurn(fd, size, firstRecord, threadId, scanOptions = {}) {
  let context;
  let hasContext = false;
  let pendingSettings = null;
  let refreshSettings = null;
  let sawPreRefreshContext = false;
  let contextsAgree = true;
  let started = null;

  for (const { type, payload: q } of tailRecords(fd, size, firstRecord, scanOptions)) {
    if (started) {
      if (type === 'event_msg' && q?.type === 'thread_settings_applied') {
        if (q.thread_id !== threadId || !isDeepStrictEqual(q.thread_settings, refreshSettings)) {
          return { ended: true };
        }
        return { active: started.turn_id, context };
      }
      // Mid-turn same-settings refresh in a non-first turn (e.g. context compaction):
      // Permit ONLY when this turn already had an earlier pre-refresh turn_context for the exact same
      // turn_id whose security keys & sandbox_policy match the refreshed turn_context and refreshSettings.
      if (
        sawPreRefreshContext &&
        contextsAgree &&
        !pendingSettings &&
        context?.turn_id !== undefined &&
        context.turn_id === started.turn_id &&
        firstTurnSettingsAgree(refreshSettings, context)
      ) {
        return { active: started.turn_id, context };
      }
      return { ended: true };
    }
    const wasPendingSettings = Boolean(pendingSettings);
    if (pendingSettings) {
      if (
        type !== 'turn_context' ||
        securityKeys.some((key) => q?.[key] === undefined) ||
        !isDeepStrictEqual(securitySnapshot(pendingSettings), securitySnapshot(q)) ||
        (Object.hasOwn(pendingSettings, 'sandbox_policy') && !isDeepStrictEqual(pendingSettings.sandbox_policy, q?.sandbox_policy))
      ) {
        return { ended: true };
      }
      pendingSettings = null;
    }
    if (type === 'turn_context') {
      if (!hasContext) {
        context = q;
        hasContext = true;
      } else if (
        q?.turn_id !== context?.turn_id ||
        !isDeepStrictEqual(securitySnapshot(q), securitySnapshot(context)) ||
        !isDeepStrictEqual(q?.sandbox_policy, context?.sandbox_policy)
      ) {
        contextsAgree = false;
      }
      if (refreshSettings && !wasPendingSettings) {
        sawPreRefreshContext = true;
      }
    }
    if (type !== 'event_msg') continue;
    if (q?.type === 'thread_settings_applied') {
      if (q.thread_id !== threadId || securityKeys.some((key) => q.thread_settings?.[key] === undefined)) {
        return { ended: true };
      }
      if (refreshSettings && !isDeepStrictEqual(refreshSettings, q.thread_settings)) {
        return { ended: true };
      }
      refreshSettings = q.thread_settings;
      pendingSettings = q.thread_settings;
    }
    if (['task_started', 'turn_started'].includes(q?.type)) {
      if (refreshSettings) {
        if (!contextsAgree) return { ended: true };
        started = q;
        continue;
      }
      return { active: q.turn_id, context };
    }
    if (['task_complete', 'task_completed', 'turn_complete', 'turn_completed', 'turn_aborted', 'task_aborted'].includes(q?.type)) {
      return { ended: true };
    }
  }

  // First turn of a new chat (0.4.2 fix)
  if (started && firstTurnSettingsAgree(refreshSettings, context)) {
    return { active: started.turn_id, context };
  }
  return started ? { ended: true } : {};
}

function stampHolds(stamp) {
  try {
    const now = fs.lstatSync(stamp.real, { bigint: true });
    return (
      now.isFile() &&
      !now.isSymbolicLink() &&
      now.dev === stamp.dev &&
      now.ino === stamp.ino &&
      now.nlink === stamp.nlink &&
      now.size === stamp.size &&
      now.mtimeNs === stamp.mtimeNs &&
      now.ctimeNs === stamp.ctimeNs &&
      samePath(fs.realpathSync.native(stamp.file), stamp.real)
    );
  } catch {
    return false;
  }
}

function readRecordMode({
  file,
  threadId,
  metadata,
  env,
  projectCwd,
  locatedDesktop = false,
  originators = DESKTOP_ORIGINATORS,
  sources = DESKTOP_SOURCES,
  maxScanBytes = null,
}) {
  let turn = metadata?.['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try {
      turn = JSON.parse(turn);
    } catch {
      turn = null;
    }
  }
  if (!UUID.test(threadId) || turn?.thread_id !== threadId || !UUID.test(turn?.turn_id)) {
    throw refuse('Missing trusted Codex task or turn identity.');
  }
  if (typeof projectCwd !== 'string' || !path.isAbsolute(projectCwd)) {
    throw refuse('The Codex task project is unknown.');
  }
  const sessions = sessionsRoot(env);
  let real;
  let entry;
  try {
    entry = fs.lstatSync(file, { bigint: true });
    real = fs.realpathSync.native(file);
  } catch {
    throw refuse('The Codex task record cannot be read.');
  }
  if (
    !entry.isFile() ||
    entry.isSymbolicLink() ||
    entry.nlink !== 1n ||
    !samePath(real, path.resolve(file)) ||
    !inside(sessions, real) ||
    !path.basename(real).toLowerCase().endsWith(`-${threadId.toLowerCase()}.jsonl`)
  ) {
    throw refuse('The Codex task record is not a plain file of this task under the sessions directory.');
  }

  const fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.dev !== entry.dev ||
      stat.ino !== entry.ino ||
      stat.size !== entry.size ||
      stat.mtimeNs !== entry.mtimeNs ||
      stat.size > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw changedRefusal('The Codex task record changed while it was opened.');
    }
    const size = Number(stat.size);
    const head = readAt(fd, Math.min(size, MAX_HEADER), 0);
    const end = head.indexOf(10);
    if (end < 0) throw refuse('The Codex task record has no complete header.');
    let header;
    try {
      header = JSON.parse(head.subarray(0, end));
    } catch {
      throw refuse('The Codex task record header is unreadable.');
    }
    const p = header?.payload;
    if (
      header?.type !== 'session_meta' ||
      p?.id !== threadId ||
      !originators.includes(p.originator) ||
      !sources.includes(p.source) ||
      p.forked_from_id ||
      typeof p.cwd !== 'string' ||
      !path.isAbsolute(p.cwd)
    ) {
      throw refuse('The Codex task record does not match this Desktop task.');
    }
    if (!(locatedDesktop && p.source === 'vscode') && !samePath(p.cwd, projectCwd)) {
      throw refuse('The original Codex task project does not match the expected project.');
    }
    const { active, context, ended } = currentTurn(fd, size, end + 1, threadId, {
      maxScanBytes: resolveMaxScanBytes(env, maxScanBytes),
    });
    const after = fs.fstatSync(fd, { bigint: true });
    let now;
    try {
      now = fs.lstatSync(real, { bigint: true });
    } catch {
      now = null;
    }
    const unchanged = (v) => v && v.dev === stat.dev && v.ino === stat.ino && v.size === stat.size && v.mtimeNs === stat.mtimeNs;
    if (!unchanged(after) || !unchanged(now) || !samePath(fs.realpathSync.native(file), real)) {
      throw changedRefusal('The Codex task record changed while it was read.');
    }
    const stamp = { file, real, dev: now.dev, ino: now.ino, nlink: now.nlink, size: now.size, mtimeNs: now.mtimeNs, ctimeNs: now.ctimeNs };
    const result = (mode) => ({ mode, stamp });
    if (ended) throw evidenceRefusal('turn_inactive', 'The Codex turn has ended, was aborted, or its settings changed.');
    if (!active) throw evidenceRefusal('turn_evidence_missing', 'The current Codex turn start was not found in its record.');
    if (active !== turn.turn_id || context?.turn_id !== active) {
      throw evidenceRefusal('turn_identity_mismatch', 'The current Codex turn could not be verified against its latest start and context.');
    }
    if (typeof context.cwd !== 'string' || !samePath(context.cwd, projectCwd)) {
      throw refuse("The verified Codex turn is outside the task's project.");
    }
    if (
      ['user', 'auto_review'].includes(context.approvals_reviewer) &&
      context.permission_profile?.type === 'managed' &&
      ['read-only', 'workspace-write'].includes(context.sandbox_policy?.type) &&
      ['on-request', 'on-failure', 'untrusted'].includes(context.approval_policy)
    ) {
      return result('prompting');
    }
    if (
      context.permission_profile?.type === 'disabled' &&
      context.sandbox_policy?.type === 'danger-full-access' &&
      context.approvals_reviewer === 'user' &&
      context.approval_policy === 'never'
    ) {
      return result('bypass');
    }
    throw refuse('Unsupported Codex sender permission evidence.');
  } finally {
    fs.closeSync(fd);
  }
}

export function senderRecordEvidence(request) {
  let first;
  try {
    first = readRecordMode(request);
  } catch (err) {
    if (!err.changed) throw err;
    first = readRecordMode(request);
  }
  return { mode: first.mode, isCurrent: () => stampHolds(first.stamp) };
}

export function codexSenderEvidence({ metadata, threadId, env = process.env, projectCwd }) {
  return senderRecordEvidence({
    file: locateSenderRollout(threadId, env),
    threadId,
    metadata,
    env,
    projectCwd,
    locatedDesktop: true,
  });
}
