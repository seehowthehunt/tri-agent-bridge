import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from './completion-store.mjs';

/**
 * Native one-time session proposal tickets (`request_card`, `check_session_ticket`, `bridge_card_probe`).
 * Ported from KeeVeeG/codex-claude-desktop-bridge 0.4.2 `lib/card-tickets.mjs` (MIT).
 *
 * Security invariants:
 * - Tickets are 256-bit random base64url strings; only SHA-256 hashes name state files.
 * - Write-once per (requester, request_id), immutable once written, 10-minute TTL.
 * - Never starts a session or clicks UI; check_session_ticket only returns `confirmed` with
 *   native `start_session` (`initiation: "own_initiative"`) instructions for 1-click user launch.
 */

const NS = { namespace: 'card-tickets' };
export const TICKET_TTL_MS = 10 * 60 * 1000;
const REFERENCE = /^[A-Za-z0-9_-]{43}$/;
export const CARD_MARK_LENGTH = 24;

export const ticketKey = (reference) => store.completionKey(`card-ticket\0${reference}`);
const requestKey = (requester, requestId) => store.completionKey(`card-request\0${requester.kind}:${requester.id}\0${requestId}`);

export const cardTitle = (title, reference) =>
  `${title} #${crypto.createHash('sha256').update(`card-title\0${reference}`).digest().subarray(0, 16).toString('base64url')}`;

const BOUNDARY_BYTES = 4096;
function boundaryHash(fd, offset) {
  const start = Math.max(0, offset - BOUNDARY_BYTES);
  const bytes = Buffer.alloc(offset - start);
  for (let read = 0; read < bytes.length; ) {
    const count = fs.readSync(fd, bytes, read, bytes.length - read, start + read);
    if (!count) return null;
    read += count;
  }
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function transcriptMark(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const boundary = boundaryHash(fd, stat.size);
    return boundary && { identity: `${stat.dev}:${stat.ino}`, offset: stat.size, boundary };
  } finally {
    fs.closeSync(fd);
  }
}

export function issueTicket(stateDir, ticket, guard) {
  const reference = crypto.randomBytes(32).toString('base64url');
  const key = ticketKey(reference);
  const record = { version: 1, ...ticket, requested_title: ticket.title, title: cardTitle(ticket.title, reference) };
  const claimed = store.writeOnce(stateDir, requestKey(ticket.requester, ticket.request_id), 'request', { version: 1, ticket: key }, { guard, ...NS });
  if (!claimed.created) {
    throw Object.assign(new Error('This request ID already has a ticket; use the one issued for it. No ticket was issued.'), {
      code: 'CARD_REQUEST_DUPLICATE',
    });
  }
  store.writeOnce(stateDir, key, 'ticket', record, { guard, ...NS });
  return { reference, title: record.title };
}

export function readTicket(stateDir, reference) {
  if (typeof reference !== 'string' || !REFERENCE.test(reference)) return null;
  const key = ticketKey(reference);
  const ticket = store.readRecord(stateDir, key, 'ticket', NS);
  if (!ticket) return null;
  return {
    key,
    ticket,
    bound: store.readRecord(stateDir, key, 'bound', NS),
    started: store.readRecord(stateDir, key, 'started', NS),
  };
}

export const startTicket = (stateDir, key, record, guard) => store.writeOnce(stateDir, key, 'started', record, { guard, ...NS });

function tailReader(file, sessionId, { maxBytes = 8 * 1024 * 1024 } = {}) {
  const rows = [];
  let position = null;
  let identity = null;
  let pending = Buffer.alloc(0);
  let skipHead = false;
  const fail = (reason) => {
    reader.failure = reason;
    return false;
  };
  const reader = {
    rows,
    failure: null,
    read() {
      let fd;
      try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      } catch (error) {
        return fail(`the transcript could not be opened (${error.code ?? error.message})`);
      }
      try {
        const stat = fs.fstatSync(fd);
        const key = `${stat.dev}:${stat.ino}`;
        if (position !== null && key !== identity) return fail('the transcript was replaced during the call');
        if (position !== null && stat.size < position) return fail('the transcript became shorter during the call');
        const start = position ?? Math.max(0, stat.size - maxBytes);
        const length = stat.size - start;
        const bytes = Buffer.alloc(length);
        for (let offset = 0; offset < length; ) {
          const count = fs.readSync(fd, bytes, offset, length - offset, start + offset);
          if (!count) return fail('a transcript read was cut short');
          offset += count;
        }
        if (position === null && start > 0) skipHead = true;
        let data = Buffer.concat([pending, bytes]);
        if (skipHead) {
          const end = data.indexOf(0x0a);
          data = end < 0 ? Buffer.alloc(0) : data.subarray(end + 1);
          skipHead = end < 0;
        }
        const last = data.lastIndexOf(0x0a);
        pending = last < 0 ? data : data.subarray(last + 1);
        const lines = last < 0 ? [] : data.subarray(0, last).toString('utf8').split('\n');
        position = stat.size;
        identity = key;
        for (const line of lines) {
          let row;
          try {
            row = JSON.parse(line);
          } catch {
            continue;
          }
          if (row && typeof row === 'object' && row.sessionId === sessionId && typeof row.uuid === 'string') {
            rows.push(row);
          }
        }
        return true;
      } finally {
        fs.closeSync(fd);
      }
    },
  };
  return reader;
}

const blocks = (row) => (Array.isArray(row?.message?.content) ? row.message.content : []);
const toolUseRow = (rows, id, toolNames, from = 0) => {
  for (let i = from; i < rows.length; i++) {
    const row = rows[i];
    if (row.type === 'assistant' && blocks(row).some((b) => b?.type === 'tool_use' && b.id === id && toolNames.includes(b.name))) {
      return row;
    }
  }
  return null;
};
const callsWithId = (rows, id) =>
  rows.reduce(
    (count, row) => count + (row.type === 'assistant' ? blocks(row).filter((b) => b?.type === 'tool_use' && b.id === id).length : 0),
    0,
  );

async function withCall(file, sessionId, id, toolNames, use, duplicate = null, diag = {}, waitMs = 1600) {
  const reader = tailReader(file, sessionId);
  const reads = Math.max(1, Math.round(waitMs / 100));
  for (let attempt = 0, seen = 0; ; attempt++) {
    if (!reader.read()) {
      diag.failure = reader.failure;
      return null;
    }
    const call = toolUseRow(reader.rows, id, toolNames, seen);
    if (call) return callsWithId(reader.rows, id) === 1 ? use(reader.rows, call) : duplicate;
    seen = reader.rows.length;
    if (attempt >= reads - 1) {
      diag.failure = 'the call row did not appear in the transcript within wait budget';
      return null;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function callOrigin(file, sessionId, toolUseId, toolNames) {
  if (typeof toolUseId !== 'string' || !toolUseId) return null;
  const names = Array.isArray(toolNames) ? toolNames : [toolNames];
  return withCall(file, sessionId, toolUseId, names, (rows, call) => {
    const byId = new Map(rows.map((r) => [r.uuid, r]));
    let row = call;
    for (let steps = 0; steps < 20000; steps++) {
      row = byId.get(row.parentUuid);
      if (!row) return null;
      if (row.type === 'user') {
        if (typeof row.turnOrigin === 'string') {
          return row.origin && typeof row.origin === 'object' ? { turnOrigin: row.turnOrigin, origin: row.origin } : null;
        }
        const content = blocks(row);
        if (!content.length || !content.every((b) => b?.type === 'tool_result')) return null;
      } else if (row.type === 'attachment') {
        if (row.attachment?.type === 'queued_command') return null;
      } else if (row.type !== 'assistant' && row.type !== 'system') {
        return null;
      }
    }
    return null;
  });
}

export async function callRecord(file, sessionId, toolUseId, toolNames) {
  if (typeof toolUseId !== 'string' || !toolUseId) return { recorded: false, reason: 'no host tool-use ID' };
  const names = Array.isArray(toolNames) ? toolNames : [toolNames];
  const found = await withCall(
    file,
    sessionId,
    toolUseId,
    names,
    (rows) => ({
      recorded: true,
      unfinished: !rows.some((r) => r.type === 'user' && blocks(r).some((b) => b?.type === 'tool_result' && b.tool_use_id === toolUseId)),
    }),
    { recorded: false, reason: 'more than one call carries this tool-use ID' },
  );
  return found ?? { recorded: false, reason: 'the call is not in the session records' };
}

export function accountFolders() {
  const home = os.userInfo().homedir;
  return { local: path.join(home, 'AppData', 'Local'), roaming: path.join(home, 'AppData', 'Roaming') };
}

export function defaultBridgeSettingsPath(policyFile = null) {
  if (typeof policyFile === 'string' && policyFile.trim()) {
    return path.join(path.dirname(path.resolve(policyFile)), 'bridge-settings.json');
  }
  return path.join(os.userInfo().homedir, '.config', 'GptClaudeBridge', 'bridge-settings.json');
}

export function resolveDefaultCardRoots(policyFile = null) {
  const { local, roaming } = accountFolders();
  const extensionRoots = [
    ...(() => {
      try {
        return fs
          .readdirSync(path.join(local, 'Claude-Data'), { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => path.join(local, 'Claude-Data', e.name, 'Claude Extensions'));
      } catch {
        return [];
      }
    })(),
    path.join(roaming, 'Claude', 'Claude Extensions'),
  ];
  return {
    extensionRoots,
    home: path.join(local, 'LocalCardBridge'),
    settingsFile: defaultBridgeSettingsPath(policyFile),
  };
}

function cardRoots(roots) {
  if (roots) {
    return {
      extensionRoots: Array.isArray(roots.extensionRoots) ? roots.extensionRoots : [],
      home: roots.home ?? null,
      settingsFile: roots.settingsFile ?? null,
    };
  }
  return resolveDefaultCardRoots();
}

const CARD_EXTENSION = 'local-card-desktop';
const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
const verifiedProgramCache = new Map();

function checkedFileHash(file) {
  const stat = fs.statSync(file, { bigint: true });
  if (!stat.isFile()) return null;
  const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const known = verifiedProgramCache.get(file);
  if (known?.key === key) return known.hash;
  const hash = sha256File(file);
  verifiedProgramCache.set(file, { key, hash });
  return hash;
}

/**
 * R4: Verify the installed Local Card Bridge Desktop extension inventory and runtime files
 * for `bridge_card_probe` (`card_program`), ported from KeeVeeG 0.4.2.
 */
export function installedCardProgram(roots = null) {
  const { extensionRoots, home } = cardRoots(roots);
  const installed = [];
  for (const root of extensionRoots) {
    let names = [];
    try {
      names = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(root, name, 'manifest.json'), 'utf8'));
        if (manifest?.name === CARD_EXTENSION) installed.push({ dir: path.join(root, name), version: manifest.version });
      } catch {
        // ignore unreadable manifest
      }
    }
  }
  if (installed.length !== 1) {
    return { reason: installed.length ? 'more than one card extension is installed' : 'the card extension is not installed' };
  }
  const { dir, version } = installed[0];
  let inventory;
  let key;
  try {
    const bytes = fs.readFileSync(path.join(dir, 'runtime-files.json'));
    key = crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
    inventory = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { reason: 'the installed card extension has no readable inventory' };
  }
  if (
    !Array.isArray(inventory) ||
    !inventory.length ||
    !inventory.every(
      (entry) =>
        typeof entry?.name === 'string' &&
        entry.name === path.basename(entry.name) &&
        !['.', '..', '.ready'].includes(entry.name) &&
        typeof entry.sha256 === 'string',
    ) ||
    !inventory.some((entry) => entry.name === 'CardBridge.exe')
  ) {
    return { reason: 'the installed card extension has an invalid inventory' };
  }
  if (!home) {
    return { reason: 'legacy card runtime directory is not configured' };
  }
  const runtime = path.join(home, 'runtime', key);
  try {
    if (fs.readFileSync(path.join(runtime, '.ready'), 'utf8').trim().toUpperCase() !== key) {
      return { reason: 'the card program for the installed version is not ready' };
    }
  } catch {
    return { reason: 'the card program for the installed version is not ready (start the extension once)' };
  }
  let present;
  try {
    present = fs.readdirSync(runtime, { withFileTypes: true });
  } catch {
    return { reason: "the card program's directory cannot be read" };
  }
  const listed = new Set(inventory.map((entry) => entry.name.toLowerCase()));
  const extra = present.find((entry) => entry.name !== '.ready' && (!entry.isFile() || !listed.has(entry.name.toLowerCase())));
  if (extra) {
    return { reason: `the card program's directory holds a file the installed extension does not list (${extra.name})` };
  }
  for (const entry of inventory) {
    let actual;
    try {
      actual = checkedFileHash(path.join(runtime, entry.name));
    } catch {
      actual = null;
    }
    if (actual !== entry.sha256.toUpperCase()) {
      return { reason: `the card program does not match the installed extension (${entry.name})` };
    }
  }
  return { command: path.join(runtime, 'CardBridge.exe'), home, version, extension: dir, inventory: key };
}

const MAX_BRIDGE_SETTINGS_BYTES = 64 * 1024;

function readSessionRequestSettings(roots = null) {
  const { settingsFile, home } = cardRoots(roots);

  if (settingsFile) {
    let stat = null;
    let missing = false;
    try {
      stat = fs.lstatSync(settingsFile, { bigint: true });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        missing = true;
      } else {
        return {
          source: 'bridge-settings',
          file: settingsFile,
          error: error?.code ?? 'unreadable',
          auto_start_cards: false,
          refusal: 'the tri-agent-bridge settings file could not be read',
        };
      }
    }

    if (!missing) {
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > BigInt(MAX_BRIDGE_SETTINGS_BYTES)) {
        return {
          source: 'bridge-settings',
          file: settingsFile,
          error: 'not_regular_file',
          auto_start_cards: false,
          refusal: 'the tri-agent-bridge settings file is not a regular file',
        };
      }
      try {
        const bytes = fs.readFileSync(settingsFile);
        const config = JSON.parse(bytes.toString('utf8'));
        const enabled = config?.auto_start_cards === true;
        return {
          source: 'bridge-settings',
          file: settingsFile,
          file_id: `${stat.dev}:${stat.ino}`,
          size: Number(stat.size),
          sha256_prefix: crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12),
          auto_start_cards: enabled,
          legacy_extension_required: false,
          refusal: enabled
            ? null
            : 'the tri-agent-bridge switch for Codex session requests (auto_start_cards) is off in bridge-settings.json',
        };
      } catch (error) {
        return {
          source: 'bridge-settings',
          file: settingsFile,
          error: error?.code ?? 'invalid_json',
          auto_start_cards: false,
          refusal: 'the tri-agent-bridge settings file could not be parsed',
        };
      }
    }
  }

  if (home) {
    const legacyFile = path.join(home, 'config.json');
    try {
      const stat = fs.lstatSync(legacyFile, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return {
          source: 'legacy-local-card-bridge',
          file: legacyFile,
          error: 'not_regular_file',
          auto_start_cards: false,
          refusal: 'the card extension settings file is not a regular file',
        };
      }
      const bytes = fs.readFileSync(legacyFile);
      const config = JSON.parse(bytes.toString('utf8'));
      const enabled = config?.auto_start_cards === true;
      return {
        source: 'legacy-local-card-bridge',
        file: legacyFile,
        file_id: `${stat.dev}:${stat.ino}`,
        size: Number(stat.size),
        sha256_prefix: crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12),
        auto_start_cards: enabled,
        legacyConfig: config,
        refusal: enabled ? null : 'the card extension switch for Codex session requests is off',
      };
    } catch (error) {
      return {
        source: settingsFile ? 'none' : 'legacy-local-card-bridge',
        file: settingsFile || legacyFile,
        error: error?.code ?? 'unreadable',
        auto_start_cards: false,
        refusal: settingsFile
          ? 'the session request switch is not enabled (enable auto_start_cards in Tri-Bridge Policy Manager / bridge-settings.json)'
          : 'the card extension settings could not be read',
      };
    }
  }

  return {
    source: 'none',
    file: settingsFile || null,
    error: 'ENOENT',
    auto_start_cards: false,
    refusal: 'the session request switch is not enabled (enable auto_start_cards in Tri-Bridge Policy Manager / bridge-settings.json)',
  };
}

export function cardStoreView(roots, cwd) {
  const state = readSessionRequestSettings(roots);
  if (state.error) {
    return {
      source: state.source,
      file: state.file,
      auto_start_cards: false,
      error: state.error,
    };
  }
  const base = {
    source: state.source,
    file: state.file,
    file_id: state.file_id,
    size: state.size,
    sha256_prefix: state.sha256_prefix,
    auto_start_cards: state.auto_start_cards,
  };
  if (state.source === 'bridge-settings') {
    return {
      ...base,
      legacy_extension_required: false,
    };
  }
  const same = (a, b) => typeof a === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const projects = state.legacyConfig?.projects ?? [];
  return {
    ...base,
    card_grants: projects.length,
    caller_directory_granted: Boolean(cwd) && projects.some((p) => same(p?.expected_cwd, cwd)),
  };
}

/**
 * Checks whether the user enabled "接受 Codex 建会话请求" (`auto_start_cards === true`)
 * in Tri-Bridge's own `bridge-settings.json` (preferred) or legacy Local Card Bridge Desktop `config.json`.
 */
export function sessionRequestRefusal(roots = null) {
  return readSessionRequestSettings(roots).refusal;
}

export const claudeTranscript = (env, sessionId, cwd) =>
  path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);

/**
 * Extract verified Codex requester IDs from a peer notice header in a Claude transcript turn origin.
 * Supports both KeeVeeG format and tri-agent-bridge format (with optional reply_expected / reply ref).
 */
export function codexNoticeIds(origin) {
  if (typeof origin?.body !== 'string') return null;
  const kvMatch = /^\[From Codex Desktop task "([^"]+)"; bridge message "([^"]+)"/.exec(origin.body);
  if (kvMatch && origin.from === `Codex task ${kvMatch[1]}`) {
    return { threadId: kvMatch[1], messageId: kvMatch[2] };
  }
  const triMatch = /^Origin: codex \(trust=verified,\s*id=([^,;\s)]+),\s*message_id=([^,;\s)]+)(?:[,;\s].*)?\)/.exec(origin.body);
  if (triMatch && typeof origin.from === 'string' && origin.from.startsWith('codex')) {
    return { threadId: triMatch[1], messageId: triMatch[2] };
  }
  return null;
}
