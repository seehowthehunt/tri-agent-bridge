// Read-only project policy parser and directory/repository identity verifier.
// Adapted from KeeVeeG/codex-claude-desktop-bridge 0.4.2 (vendored from
// @minhspark/codex-mcp-bridge 1.22.3, MIT License, Copyright (c) 2026 Bui Dang Minh & KeeVeeG).
//
// Security invariant (H2): This bridge NEVER writes, previews, or mutates projects.json.
// Policy files must only be edited by the user outside MCP.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const MAX_BYTES = 256 * 1024;
const inside = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};
const equal = (a, b) => path.relative(a, b) === '';

export function readRegularConfigFile(
  file,
  { maxBytes = MAX_BYTES, missing = false, encoding = 'utf8', label = 'Configuration' } = {},
) {
  let entry;
  try {
    entry = fs.lstatSync(file, { bigint: true });
  } catch (error) {
    if (missing && error.code === 'ENOENT') return null;
    throw error;
  }
  const valid = (stat) => stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.size <= BigInt(maxBytes);
  const matches = (left, right) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink'].every((f) => left[f] === right[f]);
  if (!valid(entry)) throw new Error(`${label}: refusing linked or nonregular file, or exceeded size limit`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!valid(before) || !matches(entry, before)) throw new Error(`${label} changed during access`);
    const data = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(file, { bigint: true });
    if (offset !== Number(before.size) || !valid(after) || !valid(current) || !matches(before, after) || !matches(after, current)) {
      throw new Error(`${label} changed during access`);
    }
    const bytes = data.subarray(0, offset);
    return encoding === null ? bytes : bytes.toString(encoding);
  } finally {
    fs.closeSync(fd);
  }
}

export function directoryBinding(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input)) throw new Error('Project paths must be absolute directories');
  const resolved = fs.realpathSync.native(input);
  const stat = fs.statSync(resolved, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Project path is not a directory');
  return { path: resolved, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs ?? stat.birthtimeMs}` };
}

export function repositoryBinding(cwd, { git = 'git', env = process.env, strict = false, exec = execFileSync, worktreeLists = null } = {}) {
  let marker = false;
  for (let root = cwd; ; root = path.dirname(root)) {
    try {
      fs.lstatSync(path.join(root, '.git'));
      marker = true;
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (path.dirname(root) === root) break;
  }
  if (!marker) return null;
  const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_/i.test(key)));
  const run = (args) =>
    exec(git, ['--no-optional-locks', '-C', cwd, ...args], {
      env: gitEnv,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  try {
    const lines = String(run(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'])).split(/\r?\n/);
    while (lines.length && !lines.at(-1).trim()) lines.pop();
    if (lines.length !== 2 || !lines[0].trim() || !lines[1].trim()) throw new Error('Unexpected git rev-parse output');
    const top = directoryBinding(lines[0].trim());
    const common = directoryBinding(lines[1].trim());
    if (equal(common.path, path.join(top.path, '.git'))) return { common, primary: top, top };
    const listKey = process.platform === 'win32' ? common.path.toLowerCase() : common.path;
    const listing = worktreeLists?.get(listKey) ?? String(run(['worktree', 'list', '--porcelain', '-z']));
    worktreeLists?.set(listKey, listing);
    const worktrees = listing
      .split('\0')
      .filter((field) => field.startsWith('worktree '))
      .map((field) => field.slice(9));
    if (
      !worktrees.some((root) => {
        try {
          return equal(directoryBinding(root).path, top.path);
        } catch {
          return false;
        }
      })
    ) {
      throw new Error('Git worktree is not registered');
    }
    const primary = directoryBinding(worktrees[0]);
    return {
      common,
      primary,
      top,
      worktrees: worktrees.flatMap((root) => {
        try {
          return [directoryBinding(root)];
        } catch {
          return [];
        }
      }),
    };
  } catch (cause) {
    if (strict) throw new Error('Git repository identity could not be verified', { cause });
    return null;
  }
}

function validateBinding(binding) {
  if (!binding || typeof binding.path !== 'string' || !path.isAbsolute(binding.path) || typeof binding.identity !== 'string' || !binding.identity) {
    throw new Error('Invalid stored directory identity');
  }
}

export function readProjectPolicy(file) {
  if (!path.isAbsolute(file)) throw new Error('The project policy path must be an absolute file path');
  const raw = readRegularConfigFile(file, { label: 'Project policy' });
  return parseProjectPolicy(raw);
}

export const COMMUNICATION_MODES = Object.freeze(['legacy', 'same-project', 'authorized-projects']);
export const communicationMode = (policy) => (policy.version === 2 ? 'groups' : policy.communicationMode ?? 'legacy');
export const MAX_COMMUNICATION_GROUPS = 64;
export const communicationGroups = (policy) => (policy.version === 2 ? policy.communicationGroups : []);
export const MAX_COMMUNICATION_PAIRS = 64;
export const pairKey = (pair) =>
  pair
    .map((p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)))
    .sort()
    .join('|');
export const communicationPairs = (policy) => policy.communicationPairs ?? [];

function validatePathList(list, max, label) {
  if (!Array.isArray(list) || list.length > max || list.some((p) => typeof p !== 'string' || !path.isAbsolute(p) || p.length > 32768)) {
    throw new Error(`Invalid project policy ${label}`);
  }
}

export function parseProjectPolicy(raw) {
  const policy = JSON.parse(raw);
  if (![1, 2].includes(policy.version) || !Array.isArray(policy.grants) || !Array.isArray(policy.denies) || policy.grants.length + policy.denies.length > 512) {
    throw new Error('Invalid project policy schema');
  }
  if (policy.version === 2) {
    if (policy.communicationMode !== undefined || policy.communicationPairs !== undefined) {
      throw new Error('Invalid project policy: version 2 uses communication groups');
    }
    if (!Array.isArray(policy.communicationGroups) || policy.communicationGroups.length > MAX_COMMUNICATION_GROUPS) {
      throw new Error('Invalid project policy communication groups');
    }
    policy.communicationGroups.forEach((group) => validatePathList(group, 64, 'communication group'));
    if (policy.inactiveLegacyPairs !== undefined) {
      if (!Array.isArray(policy.inactiveLegacyPairs) || policy.inactiveLegacyPairs.length > 64) {
        throw new Error('Invalid project policy inactive pairs');
      }
      policy.inactiveLegacyPairs.forEach((pair) => validatePathList(pair, 2, 'inactive pair'));
    }
  }
  for (const entry of policy.grants) {
    if (entry.standalone !== undefined && (entry.standalone !== false || entry.kind !== 'project' || policy.version !== 2)) {
      throw new Error('Invalid project policy grant source');
    }
  }
  if (policy.communicationMode !== undefined && !COMMUNICATION_MODES.includes(policy.communicationMode)) {
    throw new Error('Invalid project policy communication mode');
  }
  if (policy.communicationPairs !== undefined) {
    const pairs = policy.communicationPairs;
    if (!Array.isArray(pairs) || pairs.length > MAX_COMMUNICATION_PAIRS) throw new Error('Invalid project policy communication pairs');
    const keys = new Set();
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length !== 2 || pair.some((p) => typeof p !== 'string' || !path.isAbsolute(p))) {
        throw new Error('Invalid project policy communication pair');
      }
      if (equal(pair[0], pair[1])) throw new Error('A communication pair must name two different projects');
      if (keys.has(pairKey(pair))) throw new Error('Duplicate project policy communication pair');
      keys.add(pairKey(pair));
    }
  }
  for (const entry of [...policy.grants, ...policy.denies]) {
    if (!['project', 'parent'].includes(entry.kind)) throw new Error('Invalid project policy entry kind');
    validateBinding(entry);
    if (entry.repository) validateBinding(entry.repository);
    if (entry.worktrees !== undefined) {
      if (!entry.repository || !Array.isArray(entry.worktrees) || entry.worktrees.length > 512) {
        throw new Error('Invalid stored worktree identities');
      }
      entry.worktrees.forEach(validateBinding);
    }
  }
  return { policy, revision: createHash('sha256').update(raw).digest('hex') };
}

function current(binding) {
  try {
    const now = directoryBinding(binding.path);
    return equal(now.path, binding.path) && now.identity === binding.identity;
  } catch {
    return false;
  }
}

const sameRepository = (a, b) => a && b && equal(a.path, b.path) && a.identity === b.identity;

function entryMatches(entry, deny, directory, repository) {
  if (deny && (inside(entry.path, directory.path) || entry.worktrees?.some((root) => inside(root.path, directory.path)))) return true;
  if (!deny && current(entry) && inside(entry.path, directory.path) && (!entry.repository || sameRepository(entry.repository, repository()?.common))) {
    return true;
  }
  const actual = repository();
  if (!actual) return false;
  if (entry.repository && (deny ? equal(entry.repository.path, actual.common.path) : current(entry.repository) && sameRepository(entry.repository, actual.common))) {
    return true;
  }
  return entry.kind === 'parent' && (deny || current(entry)) && inside(entry.path, actual.primary.path);
}

export function pathProbe(options = {}) {
  const cache = new Map();
  options = { ...options, worktreeLists: new Map() };
  return (candidate) => {
    const key = process.platform === 'win32' ? path.resolve(candidate).toLowerCase() : path.resolve(candidate);
    if (!cache.has(key)) {
      let value;
      try {
        const directory = directoryBinding(candidate);
        let repo;
        value = {
          directory,
          repository: () => (repo === undefined ? (repo = repositoryBinding(directory.path, { ...options, strict: true })) : repo),
        };
      } catch (error) {
        value = { error };
      }
      cache.set(key, value);
    }
    return cache.get(key);
  };
}

export function createProjectScope(file, options = {}) {
  const evaluate = (candidate, loaded = readProjectPolicy(file), probe = null) => {
    const { policy, revision } = loaded;
    let directory;
    let repository;
    if (probe) {
      const endpoint = probe(candidate);
      if (endpoint.error) throw endpoint.error;
      ({ directory, repository } = endpoint);
    } else {
      directory = directoryBinding(candidate);
      let repo;
      repository = () => (repo === undefined ? (repo = repositoryBinding(directory.path, { ...options, strict: true })) : repo);
    }
    const matches = (entry, deny = false) => entryMatches(entry, deny, directory, repository);
    return { policy, revision, directory, repository, matches };
  };

  const inspect = (candidate, probe = null) => {
    const { policy, revision, directory, repository, matches } = evaluate(candidate, undefined, probe);
    if (policy.denies.some((entry) => matches(entry, true))) {
      throw new Error(`Project access was revoked: ${directory.path}. Explicitly reauthorize this project before sending.`);
    }
    const grant = policy.grants.find((entry) => matches(entry));
    if (!grant) {
      throw new Error(`Project is not authorized: ${directory.path}. Authorize this project in projects.json outside MCP.`);
    }
    const actual = repository();
    return {
      ...directory,
      repository: actual?.common ?? null,
      revision,
      authorizedBy: { kind: grant.kind, path: grant.path },
    };
  };

  const capture = (candidate, label = 'Working directory', { probe = null } = {}) => {
    try {
      return Object.freeze(inspect(candidate, probe));
    } catch (error) {
      throw new Error(`${label}: ${error.message}`, { cause: error });
    }
  };

  const pairMember = (side, member) =>
    side.policy.grants.some((entry) => entry.kind === 'project' && equal(entry.path, member) && side.matches(entry));

  return Object.freeze({
    enabled: true,
    mode: 'project-policy',
    file,
    get roots() {
      return readProjectPolicy(file).policy.grants.map((entry) => entry.path);
    },
    communicationMode: () => communicationMode(readProjectPolicy(file).policy),
    communicationPair(senderCwd, recipientCwd, { probe = null } = {}) {
      const loaded = readProjectPolicy(file);
      const pairs = communicationPairs(loaded.policy);
      if (communicationMode(loaded.policy) !== 'legacy' || pairs.length === 0) return null;
      const sender = evaluate(senderCwd, loaded, probe);
      const recipient = evaluate(recipientCwd, loaded, probe);
      return pairs.find(([a, b]) => (pairMember(sender, a) && pairMember(recipient, b)) || (pairMember(sender, b) && pairMember(recipient, a))) ?? null;
    },
    communicationGroup(senderCwd, recipientCwd, { probe = null } = {}) {
      const loaded = readProjectPolicy(file);
      const groups = communicationGroups(loaded.policy);
      if (!groups.length) return null;
      const sender = evaluate(senderCwd, loaded, probe);
      const recipient = evaluate(recipientCwd, loaded, probe);
      return groups.find((group) => group.some((m) => pairMember(sender, m)) && group.some((m) => pairMember(recipient, m))) ?? null;
    },
    newProbe: () => pathProbe(options),
    capture,
  });
}
