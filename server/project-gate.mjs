// Read-only 3-way project policy gate compatible with KeeVeeG 0.4.2 / GptClaudeBridge projects.json.
// Adapted from KeeVeeG/codex-claude-desktop-bridge `lib/project-gate.mjs` (MIT).
//
// Security invariants (H2, H6, M1, M3, R1, R2, N5, N7):
// - Policy precedence: TRI_BRIDGE_PROJECT_POLICY > CODEX_CLAUDE_BRIDGE_PROJECT_POLICY > ~/.config/GptClaudeBridge/projects.json.
// - Fails closed if policy file is configured/present but unreadable/invalid, OR if no policy file exists unless
//   TRI_BRIDGE_ALLOW_OPEN=1 is explicitly set by the user outside MCP.
// - Never mutates policy files.
// - Full KeeVeeG 0.4.2 filesystem & Git config fingerprint (upward .git walk, worktree registry, global/system/include configs)
//   and `possiblyGranted` pre-filter to avoid unnecessary Git spawns during discovery.
// - Supports `observer()` (with `.idle()`), `withheld()`, `receiptPolicyMismatch()`, and `same_project` strict direction.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createProjectScope, readProjectPolicy } from './project-policy.mjs';
import { captureProjectScope, crossProjectMessaging, recheckProjectScope } from './project-scope.mjs';

const observationBlocked = (error) =>
  Object.assign(
    new Error(`${String(error?.message ?? error).replace(/\s*No (?:message was sent|action was taken)\.?$/, '').trim()} Answer withheld; nothing was resent.`, { cause: error }),
    { code: error?.code || 'PROJECT_SCOPE_UNAUTHORIZED' },
  );

export const PROJECT_POLICY_ENV = 'CODEX_CLAUDE_BRIDGE_PROJECT_POLICY';
export const TRI_POLICY_ENV = 'TRI_BRIDGE_PROJECT_POLICY';
export const ALLOW_OPEN_ENV = 'TRI_BRIDGE_ALLOW_OPEN';

const VALID_DIRECTIONS = new Set(['to_claude', 'to_codex', 'to_antigravity', 'to_grok', 'same_project']);

const MAX_FINGERPRINT_FILE = 64 * 1024;
const MAX_CONFIG_FILE = 1024 * 1024;
const MAX_INCLUDE_DEPTH = 10;

const refuse = (message, code, cause) =>
  Object.assign(new Error(`${message} No action was taken.`, cause ? { cause } : undefined), { code });
const scoped = (error, fallback = 'PROJECT_SCOPE_UNAUTHORIZED') =>
  String(error?.code ?? '').startsWith('PROJECT_')
    ? error
    : refuse(String(error?.message ?? error).replace(/\s*No (?:message was sent|action was taken)\.?$/, ''), fallback, error);
const uncoverable = (detail) =>
  Object.assign(new Error(`Git configuration cannot be verified for project authorization: ${detail}. No action was taken.`), {
    code: 'PROJECT_SCOPE_UNVERIFIED',
  });

const binding = (value) =>
  value && {
    path: value.path,
    identity: value.identity,
    repository: value.repository ? { path: value.repository.path, identity: value.repository.identity } : null,
  };
const sameBinding = (a, b) => Boolean(a && b) && path.relative(a.path, b.path) === '' && a.identity === b.identity;
const sameEndpoint = (a, b) =>
  sameBinding(a, b) && Boolean(a.repository) === Boolean(b.repository) && (!a.repository || sameBinding(a.repository, b.repository));

export const samePolicyFile = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  (process.platform === 'win32'
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b));

export function defaultGptClaudePolicyPath(homeDir = os.homedir()) {
  return path.join(homeDir, '.config', 'GptClaudeBridge', 'projects.json');
}

export function resolvePolicyPath(env = process.env, homeDir = os.homedir()) {
  const explicit = env[TRI_POLICY_ENV] || env[PROJECT_POLICY_ENV];
  if (explicit !== undefined && explicit !== '') {
    return { file: explicit, explicit: true };
  }
  const fallback = defaultGptClaudePolicyPath(homeDir);
  if (fs.existsSync(fallback)) {
    return { file: fallback, explicit: false };
  }
  return { file: null, explicit: false };
}

function readBounded(file, limit = MAX_FINGERPRINT_FILE) {
  const fd = fs.openSync(file, 'r');
  try {
    const data = Buffer.alloc(limit + 1);
    let offset = 0;
    for (let count; offset < data.length && (count = fs.readSync(fd, data, offset, data.length - offset, offset)); ) {
      offset += count;
    }
    return offset > limit ? null : data.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

function entryKey(file, { content = false, listing = false } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(file, { bigint: true });
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : `error:${error.code}`;
  }
  const kind = stat.isSymbolicLink() ? 'l' : stat.isDirectory() ? 'd' : stat.isFile() ? 'f' : 'o';
  let key = `${kind}:${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  try {
    if (kind === 'l') key += `:${fs.readlinkSync(file)}`;
    if (kind === 'f') key += `:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    if (kind === 'f' && content) {
      const bytes = readBounded(file);
      key += bytes ? `:${createHash('sha256').update(bytes).digest('hex')}` : ':large';
    }
    if (kind === 'd' && listing) key += `:${stat.mtimeNs}:${fs.readdirSync(file).sort().join('/')}`;
  } catch (error) {
    key += `:error:${error.code}`;
  }
  return key;
}

function pointer(file, base) {
  try {
    const bytes = readBounded(file, 4096);
    if (!bytes) return null;
    const text = bytes.toString('utf8').trim();
    const target = text.startsWith('gitdir:') ? text.slice(7).trim() : text;
    return target ? path.resolve(base, target) : null;
  } catch {
    return null;
  }
}

function configIncludes(file, text, home) {
  const found = [];
  let including = false;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    const section = /^\[([^\]]*)\]\s*(.*)$/.exec(line);
    if (section) {
      const name = /^\s*([A-Za-z0-9-]+)/.exec(section[1])?.[1]?.toLowerCase();
      including = name === 'include' || name === 'includeif';
      line = section[2].trim();
      if (!line) continue;
    }
    if (!including || !line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.endsWith('\\')) throw uncoverable(`a continued line in an include section of ${file}`);
    const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
    if (!entry) throw uncoverable(`an unreadable line in an include section of ${file}`);
    if (entry[1].toLowerCase() !== 'path') continue;
    let value = '';
    let quoted = false;
    const rest = entry[2] ?? '';
    for (let i = 0; i < rest.length; i++) {
      const char = rest[i];
      if (char === '"') {
        quoted = !quoted;
        continue;
      }
      if (char === '\\') {
        const next = rest[++i];
        if (next === undefined) throw uncoverable(`an include path escape in ${file}`);
        value += next === 'n' ? '\n' : next === 't' ? '\t' : next;
        continue;
      }
      if (!quoted && (char === '#' || char === ';')) break;
      value += char;
    }
    if (quoted) throw uncoverable(`an unterminated include path in ${file}`);
    value = value.trim();
    if (!value) continue;
    if (value.startsWith('%(')) throw uncoverable(`an include path with a %(…) prefix in ${file}`);
    found.push(
      value.startsWith('~/') || value.startsWith('~\\')
        ? path.join(home, value.slice(2))
        : path.isAbsolute(value)
          ? value
          : path.resolve(path.dirname(file), value),
    );
  }
  return found;
}

function configInputs(file, add, home, depth = 0) {
  if (depth > MAX_INCLUDE_DEPTH) throw uncoverable(`includes nested deeper than ${MAX_INCLUDE_DEPTH} from ${file}`);
  if (add.rows.has(`config:${file}`)) return;
  let bytes;
  try {
    bytes = readBounded(file, MAX_CONFIG_FILE);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      add(`config:${file}`, entryKey(file));
      return;
    }
    throw uncoverable(`${file} is unreadable (${error.code})`);
  }
  if (!bytes) throw uncoverable(`${file} is larger than ${MAX_CONFIG_FILE} bytes`);
  add(`config:${file}`, `${entryKey(file)}:${createHash('sha256').update(bytes).digest('hex')}`);
  for (const included of configIncludes(file, bytes.toString('utf8'), home)) {
    configInputs(included, add, home, depth + 1);
  }
}

const gitPrefixes = new Map();
function gitPrefix(env) {
  const search = String(env.PATH ?? env.Path ?? '');
  if (!gitPrefixes.has(search)) {
    let prefix = null;
    lookup: for (const dir of search.split(';').filter(Boolean)) {
      for (const name of ['git.com', 'git.exe']) {
        try {
          const candidate = path.join(dir, name);
          if (!fs.statSync(candidate).isFile()) continue;
          prefix = path.dirname(path.dirname(fs.realpathSync.native(candidate)));
        } catch {
          continue;
        }
        break lookup;
      }
    }
    gitPrefixes.set(search, prefix);
  }
  return gitPrefixes.get(search);
}

function systemConfigs(env) {
  if (process.platform !== 'win32') return ['/etc/gitconfig'];
  const files = [];
  const prefix = gitPrefix(env);
  if (prefix) files.push(path.join(prefix, 'etc', 'gitconfig'), path.join(prefix, 'mingw64', 'etc', 'gitconfig'));
  const data = env.ProgramData || env.PROGRAMDATA;
  if (data) files.push(path.join(data, 'Git', 'config'));
  return files;
}

function endpointInputs(cwd, add, home) {
  let real;
  try {
    real = fs.realpathSync.native(cwd);
  } catch (error) {
    add(`cwd:${cwd}`, `error:${error.code}`);
    return;
  }
  add(`cwd:${cwd}`, real);

  let common = null;
  let linked = false;
  for (let dir = real; ; dir = path.dirname(dir)) {
    add(dir, () => entryKey(dir));
    const marker = path.join(dir, '.git');
    add(marker, () => entryKey(marker, { content: true }));
    let kind = add.rows.get(marker)[0];
    if (kind === 'l') {
      try {
        const target = fs.realpathSync.native(marker);
        add(`target:${marker}`, () => entryKey(target, { content: true }));
        kind = add.rows.get(`target:${marker}`)[0];
      } catch {
        kind = 'e';
      }
    }
    if (kind === 'd') {
      common = marker;
      break;
    }
    if (kind !== 'm') {
      const gitdir = kind === 'f' ? pointer(marker, dir) : null;
      if (gitdir) {
        linked = true;
        add(gitdir, () => entryKey(gitdir));
        for (const name of ['commondir', 'gitdir']) {
          add(path.join(gitdir, name), () => entryKey(path.join(gitdir, name), { content: true }));
        }
        configInputs(path.join(gitdir, 'config.worktree'), add, home);
        common = pointer(path.join(gitdir, 'commondir'), gitdir) ?? gitdir;
      }
      break;
    }
    if (path.dirname(dir) === dir) break;
  }
  if (!common) return;
  add(common, () => entryKey(common));
  configInputs(path.join(common, 'config'), add, home);
  add(path.dirname(common), () => entryKey(path.dirname(common)));
  if (!linked) return;
  const registry = path.join(common, 'worktrees');
  if (!add(registry, () => entryKey(registry, { listing: true }))) return;
  let names = [];
  try {
    names = fs.readdirSync(registry);
  } catch {
    // ignore
  }
  for (const name of names) {
    const back = path.join(registry, name, 'gitdir');
    add(back, () => entryKey(back));
    const checkout = pointer(back, path.join(registry, name));
    if (checkout) add(path.dirname(checkout), () => entryKey(path.dirname(checkout)));
  }
}

export function fingerprint(file, cwds, env = process.env) {
  const rows = new Map();
  const add = (name, value) => {
    if (rows.has(name)) return false;
    rows.set(name, typeof value === 'function' ? value() : value);
    return true;
  };
  add.rows = rows;
  add('policy', entryKey(file, { content: true }));
  try {
    const { policy } = readProjectPolicy(file);
    for (const entry of [...policy.grants, ...policy.denies]) {
      add(entry.path, entryKey(entry.path));
      if (entry.repository) add(entry.repository.path, entryKey(entry.repository.path));
    }
  } catch (error) {
    add('policy-read', `error:${String(error.message).slice(0, 80)}`);
  }
  const homes = [...new Set([env.HOME, env.USERPROFILE, os.homedir()].filter(Boolean))];
  for (const cwd of cwds) {
    if (typeof cwd === 'string' && path.isAbsolute(cwd)) endpointInputs(cwd, add, homes[0]);
  }
  for (const home of homes) configInputs(path.join(home, '.gitconfig'), add, home);
  const xdg = env.XDG_CONFIG_HOME || (homes[0] && path.join(homes[0], '.config'));
  if (xdg) configInputs(path.join(xdg, 'git', 'config'), add, homes[0]);
  for (const system of systemConfigs(env)) configInputs(system, add, homes[0]);
  return [...rows].map(([name, value]) => `${name}=${value}`).join('\n');
}

const within = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};

export function possiblyGranted(grants, cwd) {
  let real;
  try {
    real = fs.realpathSync.native(cwd);
  } catch {
    return false;
  }
  if (grants.some((entry) => within(entry.path, real))) return true;
  for (let dir = real; ; dir = path.dirname(dir)) {
    const marker = path.join(dir, '.git');
    let stat;
    try {
      stat = fs.lstatSync(marker);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return true;
      if (path.dirname(dir) === dir) return false;
      continue;
    }
    let common;
    try {
      if (stat.isDirectory()) {
        common = fs.realpathSync.native(marker);
      } else if (stat.isFile()) {
        const gitdir = pointer(marker, dir);
        if (!gitdir) return true;
        const shared = path.join(gitdir, 'commondir');
        common = fs.realpathSync.native(fs.existsSync(shared) ? pointer(shared, gitdir) : gitdir);
      } else {
        return true;
      }
    } catch {
      return true;
    }
    if (path.basename(common).toLowerCase() !== '.git') return true;
    const primary = path.dirname(common);
    return grants.some(
      (entry) =>
        (entry.repository && path.relative(entry.repository.path, common) === '') ||
        (entry.kind === 'parent' && within(entry.path, primary)),
    );
  }
}

/**
 * Create the unified read-only project gate.
 * - If a policy path is configured or ~/.config/GptClaudeBridge/projects.json exists: enforces it strictly (fail-closed on error).
 * - If NO policy file exists anywhere: fails closed unless TRI_BRIDGE_ALLOW_OPEN=1 is explicitly set.
 */
export function createProjectGate(env = process.env, options = {}) {
  const resolved = options.policyFile
    ? { file: options.policyFile, explicit: true }
    : resolvePolicyPath(env, options.homeDir);
  const { file, explicit } = resolved;

  if (!file) {
    if (env[ALLOW_OPEN_ENV] === '1') {
      const noPolicyCardErr = () =>
        refuse(
          'Card requests require a configured projects.json policy file (not available in open mode).',
          'PROJECT_POLICY_MISSING',
        );
      return Object.freeze({
        enabled: false,
        openExplicit: true,
        file: null,
        authorize: ({ direction, senderCwd, recipientCwd }) => ({
          open: true,
          direction,
          senderCwd,
          recipientCwd,
        }),
        recheck: (expected) => expected,
        observer: () => {
          const fn = () => {};
          fn.idle = () => {};
          return fn;
        },
        evidence: (authorized) => ({ open: true, direction: authorized?.direction || null }),
        withheld: (error) => observationBlocked(scoped(error)),
        cardRequest: () => {
          throw noPolicyCardErr();
        },
        recheckCard: () => {
          throw noPolicyCardErr();
        },
        cardEvidence: () => {
          throw noPolicyCardErr();
        },
        visible: ({ recipientCwds }) => new Set(recipientCwds.filter(Boolean)),
        checkSameProject: ({ senderCwd, recipientCwd }) => ({ open: true, senderCwd, recipientCwd }),
        summary: () => ({
          enabled: false,
          mode: 'open (explicit via TRI_BRIDGE_ALLOW_OPEN=1)',
          file: null,
        }),
      });
    }
    const missingErr = () =>
      refuse(
        `No project policy file found (set ${PROJECT_POLICY_ENV} or create ~/.config/GptClaudeBridge/projects.json; refusing default open mode).`,
        'PROJECT_POLICY_MISSING',
      );
    // Hot-detect newly created default projects.json without requiring client restart.
    // Still fails closed whenever the file does not exist.
    let dynamicGate = null;
    const resolveDynamicGate = () => {
      if (dynamicGate) return dynamicGate;
      if (explicit) return null;
      const fallback = defaultGptClaudePolicyPath(options.homeDir);
      if (fs.existsSync(fallback)) {
        dynamicGate = createProjectGate(env, { ...options, policyFile: fallback });
        return dynamicGate;
      }
      return null;
    };
    return Object.freeze({
      enabled: true,
      get file() {
        return resolveDynamicGate()?.file ?? null;
      },
      authorize: (request) => {
        const active = resolveDynamicGate();
        if (!active) throw missingErr();
        return active.authorize(request);
      },
      recheck: (expected) => {
        const active = resolveDynamicGate();
        if (!active) throw missingErr();
        return active.recheck(expected);
      },
      observer: (expected) => {
        const active = resolveDynamicGate();
        if (!active) throw missingErr();
        return active.observer(expected);
      },
      evidence: (authorized) => {
        const active = resolveDynamicGate();
        if (!active) throw missingErr();
        return active.evidence(authorized);
      },
      withheld: (error) => {
        const active = resolveDynamicGate();
        return active ? active.withheld(error) : observationBlocked(scoped(error));
      },
      cardRequest: (request) => {
        const active = resolveDynamicGate();
        if (!active) throw missingErr();
        return active.cardRequest(request);
      },
      recheckCard: (expected) => {
        const active = resolveDynamicGate();
        if (!active) throw missingErr();
        return active.recheckCard(expected);
      },
      cardEvidence: (authorized) => {
        const active = resolveDynamicGate();
        if (!active) throw missingErr();
        return active.cardEvidence(authorized);
      },
      visible: (args) => {
        const active = resolveDynamicGate();
        return active ? active.visible(args) : new Set();
      },
      checkSameProject: (args) => {
        const active = resolveDynamicGate();
        if (!active) throw missingErr();
        return active.checkSameProject(args);
      },
      summary: () => {
        const active = resolveDynamicGate();
        if (active) return active.summary();
        return {
          enabled: true,
          file: null,
          error: 'No project policy file configured; failing closed.',
        };
      },
    });
  }

  if (!path.isAbsolute(file)) {
    throw refuse('Project policy path must be an absolute file path.', 'PROJECT_POLICY_INVALID');
  }

  const roots = createProjectScope(file, { env, ...options });

  function evaluateOnce({ direction, senderCwd, recipientCwd }, probe = roots.newProbe()) {
    if (!VALID_DIRECTIONS.has(direction)) {
      throw refuse('Unknown direction for project authorization.', 'PROJECT_SCOPE_UNVERIFIED');
    }
    for (const [label, cwd] of [
      ['sender', senderCwd],
      ['recipient', recipientCwd],
    ]) {
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
        throw refuse(`The ${label} working directory is unknown, so project authorization cannot be verified.`, 'PROJECT_SCOPE_UNVERIFIED');
      }
    }

    try {
      const sender = roots.capture(senderCwd, 'Sender working directory', { probe });
      const recipient = roots.capture(recipientCwd, 'Destination working directory', { probe });

      if (direction === 'same_project') {
        const scope = captureProjectScope(senderCwd, recipientCwd, {});
        return { policy_file: file, direction, senderCwd, recipientCwd, sender, recipient, scope };
      }

      const scope = captureProjectScope(senderCwd, recipientCwd, {
        crossProject: crossProjectMessaging(roots, { probe }),
      });
      return { policy_file: file, direction, senderCwd, recipientCwd, sender, recipient, scope };
    } catch (error) {
      throw scoped(error);
    }
  }

  function evaluate(request) {
    const cwds = [request?.senderCwd, request?.recipientCwd];
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = fingerprint(file, cwds, env);
      const result = evaluateOnce(request);
      const after = fingerprint(file, cwds, env);
      if (before === after) return { result, fingerprint: after };
    }
    throw refuse('The project policy or a project directory changed while authorization was being checked.', 'PROJECT_SCOPE_CHANGED');
  }

  function recheckFull(expected) {
    if (!expected?.sender || !expected?.recipient) {
      throw refuse('Missing recorded project authorization for pre-write recheck.', 'PROJECT_SCOPE_UNVERIFIED');
    }
    if (expected.policy_file !== undefined && !samePolicyFile(expected.policy_file, file)) {
      throw refuse('Authorized under a different project policy file.', 'PROJECT_POLICY_CHANGED');
    }
    const checked = evaluate(expected);
    const current = checked.result;
    for (const side of ['sender', 'recipient']) {
      if (!sameEndpoint(binding(expected[side]), binding(current[side]))) {
        throw refuse(`The ${side} project directory or repository changed after authorization.`, 'PROJECT_SCOPE_CHANGED');
      }
    }
    if (expected.scope) {
      try {
        recheckProjectScope(expected.scope, current.scope);
      } catch (error) {
        throw scoped(error, 'PROJECT_SCOPE_CHANGED');
      }
    }
    return checked;
  }

  function cardOnce({ requesterCwd, targetCwd }, probe = roots.newProbe()) {
    for (const [label, cwd] of [
      ['requester', requesterCwd],
      ['target', targetCwd],
    ]) {
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
        throw refuse(`The card ${label} working directory is unknown, so project authorization cannot be verified.`, 'PROJECT_SCOPE_UNVERIFIED');
      }
    }
    try {
      const requester = roots.capture(requesterCwd, 'Codex requester working directory', { probe });
      const target = roots.capture(targetCwd, 'Claude target working directory', { probe });
      const pairOrGroup = (a, b) => {
        if (roots.mode !== 'project-policy') return null;
        if (roots.communicationMode() === 'groups') {
          const group = roots.communicationGroup(a.path, b.path, { probe });
          return group ? { mode: 'card-group', rule: 'group', group: [...group] } : null;
        }
        const pair = roots.communicationPair(a.path, b.path, { probe });
        return pair ? { mode: 'card-pair', rule: 'pair', pair: [...pair] } : null;
      };
      let scope;
      try {
        scope = captureProjectScope(requesterCwd, targetCwd, { crossProject: pairOrGroup });
      } catch (error) {
        if (error.code !== 'PROJECT_SCOPE_MISMATCH') throw error;
        throw refuse(
          'The requesting Codex task and the Claude target are neither in one project nor in one communication group (or listed v1 pair).',
          'PROJECT_SCOPE_MISMATCH',
        );
      }
      return { policy_file: file, requesterCwd, targetCwd, requester, target, scope };
    } catch (error) {
      throw scoped(error);
    }
  }

  function cardEvaluate(request) {
    const cwds = [request?.requesterCwd, request?.targetCwd];
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = fingerprint(file, cwds, env);
      const result = cardOnce(request);
      if (fingerprint(file, cwds, env) === before) return { result };
    }
    throw refuse('The project policy or a project directory changed while the card request was being checked.', 'PROJECT_SCOPE_CHANGED');
  }

  function recheckCard(expected) {
    if (!expected?.requester || !expected?.target) {
      throw refuse('The card request has no recorded project authorization.', 'PROJECT_SCOPE_UNVERIFIED');
    }
    if (!samePolicyFile(expected.policy_file, file)) {
      throw refuse('The card request was authorized under a different project policy file.', 'PROJECT_POLICY_CHANGED');
    }
    const current = cardEvaluate(expected).result;
    for (const side of ['requester', 'target']) {
      if (!sameEndpoint(binding(expected[side]), binding(current[side]))) {
        throw refuse(`The card ${side} project directory or repository changed after authorization.`, 'PROJECT_SCOPE_CHANGED');
      }
    }
    try {
      recheckProjectScope(expected.scope, current.scope);
    } catch (error) {
      throw scoped(error, 'PROJECT_SCOPE_CHANGED');
    }
    return current;
  }

  return Object.freeze({
    enabled: true,
    file,
    authorize: (request) => evaluateOnce(request),
    recheck: (expected) => recheckFull(expected).result,
    observer(expected) {
      const cwds = [expected?.senderCwd, expected?.recipientCwd];
      let policyMark = entryKey(file, { content: true });
      let last = recheckFull(expected).fingerprint;
      const beforeRead = () => {
        const mark = entryKey(file, { content: true });
        if (fingerprint(file, cwds, env) !== last) last = recheckFull(expected).fingerprint;
        policyMark = mark;
      };
      beforeRead.idle = () => {
        if (entryKey(file, { content: true }) !== policyMark) beforeRead();
      };
      return beforeRead;
    },
    evidence: (authorized) => ({
      policy_file: file,
      direction: authorized.direction,
      senderCwd: authorized.senderCwd,
      recipientCwd: authorized.recipientCwd,
      sender: binding(authorized.sender),
      recipient: binding(authorized.recipient),
      ...(authorized.scope ? { scope: authorized.scope } : {}),
    }),
    withheld: (error) => observationBlocked(scoped(error)),
    cardRequest: (request) => cardEvaluate(request).result,
    recheckCard,
    cardEvidence: (authorized) => ({
      policy_file: file,
      requesterCwd: authorized.requesterCwd,
      targetCwd: authorized.targetCwd,
      requester: binding(authorized.requester),
      target: binding(authorized.target),
      scope: authorized.scope,
    }),
    checkSameProject: ({ senderCwd, recipientCwd }) =>
      evaluate({ direction: 'same_project', senderCwd, recipientCwd }).result,
    visible({ direction, senderCwd, recipientCwds }) {
      let grants;
      try {
        grants = readProjectPolicy(file).policy.grants;
      } catch {
        return new Set();
      }
      if (typeof senderCwd !== 'string' || !path.isAbsolute(senderCwd)) return new Set();
      // R2: Pre-filter candidates with possiblyGranted (files only, no Git spawn) before full check
      const candidates = [...new Set(recipientCwds.filter((c) => typeof c === 'string' && path.isAbsolute(c)))].filter(
        (cwd) => possiblyGranted(grants, cwd),
      );
      if (!candidates.length) return new Set();
      const cwds = [senderCwd, ...candidates];
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = fingerprint(file, cwds, env);
        const probe = roots.newProbe();
        const allowed = new Set(
          candidates.filter((recipientCwd) => {
            try {
              evaluateOnce({ direction, senderCwd, recipientCwd }, probe);
              return true;
            } catch {
              return false;
            }
          }),
        );
        if (fingerprint(file, cwds, env) === before) return allowed;
      }
      throw Object.assign(
        new Error('The project policy or a project directory changed while listing conversations. Nothing was disclosed.'),
        { code: 'PROJECT_SCOPE_CHANGED' },
      );
    },
    summary() {
      try {
        const { policy, revision } = readProjectPolicy(file);
        return {
          enabled: true,
          file,
          revision,
          version: policy.version,
          communication_mode: policy.version === 2 ? 'groups' : policy.communicationMode ?? 'legacy',
          grants: policy.grants.length,
          denies: policy.denies.length,
          ...(policy.version === 2 ? { groups: policy.communicationGroups.length } : { pairs: (policy.communicationPairs ?? []).length }),
          read_only: true,
        };
      } catch (error) {
        return {
          enabled: true,
          file,
          read_only: true,
          error: String(error.message).slice(0, 300),
        };
      }
    },
  });
}

export function receiptPolicyMismatch(scope, gate) {
  if (!scope && (!gate || !gate.enabled)) return null;
  if (!scope) return 'The message was sent before project policy was enabled, so its reply cannot be verified. Nothing was disclosed.';
  if (!gate || !gate.enabled || !gate.file) {
    return `The message was sent under project policy ${scope.policy_file ?? '(unrecorded file)'}, which this bridge has not enabled; its reply stays withheld until that policy is enabled again. Nothing was disclosed.`;
  }
  if (!samePolicyFile(scope.policy_file, gate.file)) {
    return 'The message was sent under a different project policy file; its reply stays withheld until that policy is enabled again. Nothing was disclosed.';
  }
  return null;
}
