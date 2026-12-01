// 100% KeeVeeG 0.4.2 v2 compatible project policy engine, directory/Git identity binder,
// live health inspector, connectivity matrix evaluator, structured diff engine, and v1->v2 migrator.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export const MAX_POLICY_BYTES = 256 * 1024;
export const MAX_TOTAL_ENTRIES = 512;
export const MAX_COMMUNICATION_GROUPS = 64;
export const MAX_GROUP_MEMBERS = 64;
export const MAX_COMMUNICATION_PAIRS = 64;
export const MAX_WORKTREES = 512;
export const COMMUNICATION_MODES = Object.freeze(['legacy', 'same-project', 'authorized-projects']);

export const PROJECT_POLICY_ENV = 'CODEX_CLAUDE_BRIDGE_PROJECT_POLICY';
export const TRI_POLICY_ENV = 'TRI_BRIDGE_PROJECT_POLICY';

export function defaultPolicyPath(homeDir = os.homedir()) {
  return path.join(homeDir, '.config', 'GptClaudeBridge', 'projects.json');
}

export function resolvePolicyPath(env = process.env, homeDir = os.homedir()) {
  const tri = env[TRI_POLICY_ENV];
  if (tri !== undefined && tri !== '') {
    return { file: path.resolve(tri), source: TRI_POLICY_ENV };
  }
  const legacy = env[PROJECT_POLICY_ENV];
  if (legacy !== undefined && legacy !== '') {
    return { file: path.resolve(legacy), source: PROJECT_POLICY_ENV };
  }
  return { file: defaultPolicyPath(homeDir), source: 'default' };
}

export function normalizePathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return path.relative(a, b) === '';
}

export function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

export const pairKey = (pair) =>
  pair
    .map((p) => normalizePathKey(p))
    .sort()
    .join('|');

export function readRegularConfigFile(
  file,
  { maxBytes = MAX_POLICY_BYTES, missing = false, encoding = 'utf8', label = 'Project policy' } = {},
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
  if (!valid(entry)) throw new Error(`${label}: refusing linked or nonregular file, or exceeded size limit (${maxBytes} bytes)`);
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
  if (typeof input !== 'string' || !input.trim() || !path.isAbsolute(input)) {
    throw new Error('Project paths must be absolute directories');
  }
  const resolved = fs.realpathSync.native(input);
  const stat = fs.statSync(resolved, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Project path is not a directory');
  return { path: resolved, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs ?? stat.birthtimeMs}` };
}

export function repositoryBinding(
  cwd,
  { git = 'git', env = process.env, strict = false, exec = execFileSync, worktreeLists = null } = {},
) {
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
    if (samePath(common.path, path.join(top.path, '.git'))) {
      // Also collect worktrees if any linked worktrees exist
      let worktrees;
      try {
        const listKey = normalizePathKey(common.path);
        const listing = worktreeLists?.get(listKey) ?? String(run(['worktree', 'list', '--porcelain', '-z']));
        worktreeLists?.set(listKey, listing);
        const roots = listing
          .split('\0')
          .filter((field) => field.startsWith('worktree '))
          .map((field) => field.slice(9));
        if (roots.length > 1) {
          worktrees = roots.flatMap((root) => {
            try {
              return [directoryBinding(root)];
            } catch {
              return [];
            }
          });
        }
      } catch {
        // single repo without worktree list
      }
      return worktrees ? { common, primary: top, top, worktrees } : { common, primary: top, top };
    }
    const listKey = normalizePathKey(common.path);
    const listing = worktreeLists?.get(listKey) ?? String(run(['worktree', 'list', '--porcelain', '-z']));
    worktreeLists?.set(listKey, listing);
    const worktrees = listing
      .split('\0')
      .filter((field) => field.startsWith('worktree '))
      .map((field) => field.slice(9));
    if (
      !worktrees.some((root) => {
        try {
          return samePath(directoryBinding(root).path, top.path);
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

export function buildPolicyEntry(inputPath, { kind = 'project', standalone = undefined, includeRepository = true, env = process.env } = {}) {
  if (!['project', 'parent'].includes(kind)) {
    throw new Error(`Invalid entry kind: ${kind}`);
  }
  const dir = directoryBinding(inputPath);
  const entry = {
    kind,
    path: dir.path,
    identity: dir.identity,
  };
  if (standalone === false) {
    if (kind !== 'project') throw new Error('standalone: false is only valid for kind: "project"');
    entry.standalone = false;
  }
  if (includeRepository && kind === 'project') {
    const repo = repositoryBinding(dir.path, { env });
    if (repo) {
      entry.repository = repo.common;
      if (repo.worktrees && repo.worktrees.length > 0) {
        entry.worktrees = repo.worktrees.slice(0, MAX_WORKTREES);
      }
    }
  }
  return entry;
}

function validateBinding(binding) {
  if (!binding || typeof binding.path !== 'string' || !path.isAbsolute(binding.path) || typeof binding.identity !== 'string' || !binding.identity) {
    throw new Error('Invalid stored directory identity');
  }
}

function validatePathList(list, max, label) {
  if (!Array.isArray(list) || list.length > max || list.some((p) => typeof p !== 'string' || !path.isAbsolute(p) || p.length > 32768)) {
    throw new Error(`Invalid project policy ${label}`);
  }
}

export function parseProjectPolicy(raw) {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const policy = typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw);
  if (!policy || typeof policy !== 'object' || ![1, 2].includes(policy.version) || !Array.isArray(policy.grants) || !Array.isArray(policy.denies) || policy.grants.length + policy.denies.length > MAX_TOTAL_ENTRIES) {
    throw new Error('Invalid project policy schema');
  }
  if (policy.version === 2) {
    if (policy.communicationMode !== undefined || policy.communicationPairs !== undefined) {
      throw new Error('Invalid project policy: version 2 uses communication groups');
    }
    if (!Array.isArray(policy.communicationGroups) || policy.communicationGroups.length > MAX_COMMUNICATION_GROUPS) {
      throw new Error('Invalid project policy communication groups');
    }
    policy.communicationGroups.forEach((group) => validatePathList(group, MAX_GROUP_MEMBERS, 'communication group'));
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
      if (samePath(pair[0], pair[1])) throw new Error('A communication pair must name two different projects');
      if (keys.has(pairKey(pair))) throw new Error('Duplicate project policy communication pair');
      keys.add(pairKey(pair));
    }
  }
  for (const entry of [...policy.grants, ...policy.denies]) {
    if (!['project', 'parent'].includes(entry.kind)) throw new Error('Invalid project policy entry kind');
    validateBinding(entry);
    if (entry.repository) validateBinding(entry.repository);
    if (entry.worktrees !== undefined) {
      if (!entry.repository || !Array.isArray(entry.worktrees) || entry.worktrees.length > MAX_WORKTREES) {
        throw new Error('Invalid stored worktree identities');
      }
      entry.worktrees.forEach(validateBinding);
    }
  }
  return { policy, revision: createHash('sha256').update(text).digest('hex') };
}

export function createEmptyV2Policy() {
  return {
    version: 2,
    grants: [],
    denies: [],
    communicationGroups: [],
  };
}

export function upgradeV1ToV2(v1Policy) {
  const { policy } = parseProjectPolicy(v1Policy);
  if (policy.version === 2) return structuredClone(policy);
  const groups = [];
  const seen = new Set();
  for (const pair of policy.communicationPairs ?? []) {
    const key = pairKey(pair);
    if (!seen.has(key)) {
      seen.add(key);
      groups.push([...pair]);
    }
  }
  const next = {
    version: 2,
    grants: structuredClone(policy.grants),
    denies: structuredClone(policy.denies),
    communicationGroups: groups,
  };
  parseProjectPolicy(next);
  return next;
}

function isBindingCurrent(binding) {
  try {
    const now = directoryBinding(binding.path);
    return samePath(now.path, binding.path) && now.identity === binding.identity;
  } catch {
    return false;
  }
}

const sameBinding = (a, b) => Boolean(a && b && samePath(a.path, b.path) && a.identity === b.identity);

function entryMatchesLive(entry, deny, directory, repoFn) {
  if (deny && (inside(entry.path, directory.path) || entry.worktrees?.some((root) => inside(root.path, directory.path)))) {
    return true;
  }
  if (!deny && isBindingCurrent(entry) && inside(entry.path, directory.path) && (!entry.repository || sameBinding(entry.repository, repoFn()?.common))) {
    return true;
  }
  const actual = repoFn();
  if (!actual) return false;
  if (entry.repository && (deny ? samePath(entry.repository.path, actual.common.path) : isBindingCurrent(entry.repository) && sameBinding(entry.repository, actual.common))) {
    return true;
  }
  return entry.kind === 'parent' && (deny || isBindingCurrent(entry)) && inside(entry.path, actual.primary.path);
}

export function inspectDirectory(inputPath, { env = process.env } = {}) {
  const result = {
    input: inputPath,
    exists: false,
    isDirectory: false,
    path: null,
    identity: null,
    repository: null,
    worktrees: [],
    error: null,
  };
  try {
    const binding = directoryBinding(inputPath);
    result.exists = true;
    result.isDirectory = true;
    result.path = binding.path;
    result.identity = binding.identity;
    const repo = repositoryBinding(binding.path, { env });
    if (repo) {
      result.repository = repo.common;
      result.primary = repo.primary;
      result.worktrees = repo.worktrees ?? [];
    }
  } catch (error) {
    result.error = error.message;
    try {
      const stat = fs.lstatSync(inputPath);
      result.exists = true;
      result.isDirectory = stat.isDirectory();
    } catch {
      result.exists = false;
    }
  }
  return result;
}

export function inspectPolicy(policy, { env = process.env } = {}) {
  const worktreeLists = new Map();
  const probeCache = new Map();

  const probePath = (targetPath) => {
    const key = normalizePathKey(targetPath);
    if (!probeCache.has(key)) {
      let val;
      try {
        const directory = directoryBinding(targetPath);
        let repo;
        const repoFn = () => (repo === undefined ? (repo = repositoryBinding(directory.path, { env, worktreeLists })) : repo);
        val = { ok: true, directory, repoFn };
      } catch (error) {
        val = { ok: false, error };
      }
      probeCache.set(key, val);
    }
    return probeCache.get(key);
  };

  const inspectEntry = (entry, isDeny) => {
    const probed = probePath(entry.path);
    let status = 'healthy';
    let detail = '目录与身份校验通过';
    let liveIdentity = null;
    let liveRepository = null;
    let repoStatus = entry.repository ? 'healthy' : 'none';

    if (!probed.ok) {
      status = 'missing';
      detail = probed.error?.code === 'ENOENT' ? '目录不存在或已移动' : probed.error?.message || '目录不可访问';
      if (entry.repository) repoStatus = 'missing';
    } else {
      liveIdentity = probed.directory.identity;
      const actualRepo = probed.repoFn();
      liveRepository = actualRepo?.common ?? null;
      if (!samePath(probed.directory.path, entry.path) || probed.directory.identity !== entry.identity) {
        status = 'drifted';
        detail = 'NTFS 目录身份已变化（目录被重建/迁移），需重新绑定';
      }
      if (entry.repository) {
        if (!liveRepository) {
          repoStatus = 'missing';
          if (status === 'healthy') {
            status = 'drifted';
            detail = 'Git 仓库已不存在，需重新绑定';
          }
        } else if (!sameBinding(entry.repository, liveRepository)) {
          repoStatus = 'drifted';
          if (status === 'healthy') {
            status = 'drifted';
            detail = 'Git 仓库身份已变化，需重新绑定';
          }
        }
      } else if (entry.kind === 'project' && liveRepository) {
        repoStatus = 'untracked';
      }
    }

    let deniedBy = null;
    if (!isDeny && probed.ok) {
      const blocking = policy.denies.find((d) => entryMatchesLive(d, true, probed.directory, probed.repoFn));
      if (blocking) {
        deniedBy = blocking.path;
        status = 'denied';
        detail = `已被禁止列表拦截：${blocking.path}`;
      }
    }

    return {
      entry,
      status,
      detail,
      liveIdentity,
      liveRepository,
      repoStatus,
      deniedBy,
      displayName: path.basename(entry.path) || entry.path,
    };
  };

  const grants = policy.grants.map((entry, index) => ({ index, ...inspectEntry(entry, false) }));
  const denies = policy.denies.map((entry, index) => ({ index, ...inspectEntry(entry, true) }));

  const groups = (policy.version === 2 ? policy.communicationGroups : []).map((members, index) => {
    const memberStates = members.map((memberPath) => {
      const matchedGrant = grants.find((g) => g.entry.kind === 'project' && samePath(g.entry.path, memberPath));
      let status = 'healthy';
      let detail = '已授权并可参与互通';
      if (!matchedGrant) {
        status = 'ungranted';
        detail = '缺少对应的 kind: "project" 授权，运行时无法互通';
      } else if (matchedGrant.status === 'denied') {
        status = 'denied';
        detail = matchedGrant.detail;
      } else if (matchedGrant.status !== 'healthy') {
        status = matchedGrant.status;
        detail = matchedGrant.detail;
      }
      return {
        path: memberPath,
        displayName: path.basename(memberPath) || memberPath,
        status,
        detail,
        hasGrant: Boolean(matchedGrant),
        standalone: matchedGrant ? matchedGrant.entry.standalone !== false : null,
      };
    });
    const healthyCount = memberStates.filter((m) => m.status === 'healthy').length;
    return {
      index,
      members: memberStates,
      healthyCount,
      warnings:
        memberStates.length < 2
          ? ['组内不足 2 个项目，暂不产生跨项目互通']
          : memberStates.filter((m) => m.status !== 'healthy').map((m) => `${m.displayName}: ${m.detail}`),
    };
  });

  const matrix = computeConnectivityMatrix(policy, { env, probePath, inspectedGrants: grants });

  return {
    version: policy.version,
    communicationMode: policy.version === 2 ? 'groups' : policy.communicationMode ?? 'legacy',
    grants,
    denies,
    groups,
    matrix,
    summary: {
      grantCount: grants.length,
      denyCount: denies.length,
      groupCount: groups.length,
      healthyGrants: grants.filter((g) => g.status === 'healthy').length,
      driftedGrants: grants.filter((g) => g.status === 'drifted').length,
      missingGrants: grants.filter((g) => g.status === 'missing').length,
      deniedGrants: grants.filter((g) => g.status === 'denied').length,
      activeCrossProjectPairs: matrix.activeCrossProjectPairs,
    },
  };
}

export function computeConnectivityMatrix(policy, { env = process.env, probePath = null, inspectedGrants = null } = {}) {
  const worktreeLists = new Map();
  const localCache = new Map();
  const probe =
    probePath ||
    ((targetPath) => {
      const key = normalizePathKey(targetPath);
      if (!localCache.has(key)) {
        let val;
        try {
          const directory = directoryBinding(targetPath);
          let repo;
          const repoFn = () => (repo === undefined ? (repo = repositoryBinding(directory.path, { env, worktreeLists })) : repo);
          val = { ok: true, directory, repoFn };
        } catch (error) {
          val = { ok: false, error };
        }
        localCache.set(key, val);
      }
      return localCache.get(key);
    });

  // Collect all unique project nodes (grants + group members + denies)
  const nodesByKey = new Map();
  const addNode = (p, meta = {}) => {
    const key = normalizePathKey(p);
    if (!nodesByKey.has(key)) {
      nodesByKey.set(key, {
        key,
        path: p,
        displayName: path.basename(p) || p,
        kind: meta.kind || 'project',
        standalone: meta.standalone,
        inGrants: Boolean(meta.inGrants),
        inDenies: Boolean(meta.inDenies),
      });
    } else {
      const existing = nodesByKey.get(key);
      if (meta.inGrants) {
        existing.inGrants = true;
        existing.kind = meta.kind || existing.kind;
        existing.standalone = meta.standalone;
      }
      if (meta.inDenies) existing.inDenies = true;
    }
  };

  for (const g of policy.grants) {
    addNode(g.path, { kind: g.kind, standalone: g.standalone !== false, inGrants: true });
  }
  if (policy.version === 2) {
    for (const group of policy.communicationGroups) {
      for (const member of group) addNode(member, {});
    }
  } else {
    for (const pair of policy.communicationPairs ?? []) {
      for (const member of pair) addNode(member, {});
    }
  }
  for (const d of policy.denies) {
    addNode(d.path, { kind: d.kind, inDenies: true });
  }

  const nodes = [...nodesByKey.values()];

  const evalEndpoint = (node) => {
    const probed = probe(node.path);
    if (!probed.ok) {
      return { ok: false, status: 'missing', reason: `目录不可访问：${probed.error?.message || node.path}` };
    }
    const denied = policy.denies.find((d) => entryMatchesLive(d, true, probed.directory, probed.repoFn));
    if (denied) {
      return { ok: false, status: 'denied', reason: `已被禁止规则阻断 (${denied.path})`, directory: probed.directory, repo: probed.repoFn() };
    }
    const grant = policy.grants.find((g) => entryMatchesLive(g, false, probed.directory, probed.repoFn));
    if (!grant) {
      const staleGrant = policy.grants.find((g) => samePath(g.path, probed.directory.path));
      if (staleGrant) {
        return { ok: false, status: 'drifted', reason: '目录或 Git 身份已漂移，需重新绑定', directory: probed.directory, repo: probed.repoFn() };
      }
      return { ok: false, status: 'ungranted', reason: '未在 grants 中授权', directory: probed.directory, repo: probed.repoFn() };
    }
    const matchesProjectGrant = (memberPath) =>
      policy.grants.some((g) => g.kind === 'project' && samePath(g.path, memberPath) && entryMatchesLive(g, false, probed.directory, probed.repoFn));
    return {
      ok: true,
      status: 'healthy',
      directory: probed.directory,
      repo: probed.repoFn(),
      grant,
      matchesProjectGrant,
    };
  };

  const evaluated = nodes.map((node) => {
    const ev = evalEndpoint(node);
    const inspected = inspectedGrants?.find((g) => samePath(g.entry.path, node.path));
    return { ...node, state: ev.status, stateReason: ev.reason || (inspected?.detail ?? '正常'), eval: ev };
  });

  const cells = [];
  let activeCrossProjectPairs = 0;

  for (let i = 0; i < evaluated.length; i++) {
    const row = [];
    for (let j = 0; j < evaluated.length; j++) {
      const a = evaluated[i];
      const b = evaluated[j];
      const rel = evaluatePairRelation(policy, a, b);
      if (j > i && (rel.level === 'group' || rel.level === 'mode_all')) {
        activeCrossProjectPairs += 1;
      }
      row.push(rel);
    }
    cells.push(row);
  }

  return {
    nodes: evaluated.map(({ eval: _e, ...rest }) => rest),
    cells,
    activeCrossProjectPairs,
  };
}

function evaluatePairRelation(policy, a, b) {
  if (!a.eval.ok || !b.eval.ok) {
    const blockedSide = !a.eval.ok ? a : b;
    const level = blockedSide.eval.status === 'denied' ? 'denied' : blockedSide.eval.status === 'drifted' ? 'drifted' : 'blocked';
    return {
      allowed: false,
      sameProjectAllowed: false,
      level,
      label: level === 'denied' ? '已禁止' : level === 'drifted' ? '身份失效' : '未授权',
      reason: `${blockedSide.displayName}: ${blockedSide.eval.reason}`,
      groups: [],
    };
  }

  const sameDir = sameBinding(a.eval.directory, b.eval.directory);
  const sameRepo = Boolean(a.eval.repo?.common && b.eval.repo?.common && sameBinding(a.eval.repo.common, b.eval.repo.common));

  if (sameDir) {
    return {
      allowed: true,
      sameProjectAllowed: true,
      level: 'self',
      label: '同项目',
      reason: '同一目录，允许三端消息及同项目读/交接',
      groups: [],
    };
  }
  if (sameRepo) {
    return {
      allowed: true,
      sameProjectAllowed: true,
      level: 'same_repo',
      label: '同仓库',
      reason: `共享同一 Git 仓库 (${a.eval.repo.common.path})，按同项目放行`,
      groups: [],
    };
  }

  if (policy.version === 2) {
    const matchedGroups = [];
    policy.communicationGroups.forEach((group, idx) => {
      if (group.some((m) => a.eval.matchesProjectGrant(m)) && group.some((m) => b.eval.matchesProjectGrant(m))) {
        matchedGroups.push(idx);
      }
    });
    if (matchedGroups.length > 0) {
      return {
        allowed: true,
        sameProjectAllowed: false,
        level: 'group',
        label: `组 #${matchedGroups.map((g) => g + 1).join(',#')}`,
        reason: `通过互通组 #${matchedGroups.map((g) => g + 1).join('、#')} 允许跨项目发送（read_*/handoff 仍限同项目）`,
        groups: matchedGroups,
      };
    }
    return {
      allowed: false,
      sameProjectAllowed: false,
      level: 'isolated',
      label: '隔离',
      reason: '双方均已授权，但不在同一互通组，禁止跨项目通信',
      groups: [],
    };
  }

  // v1 fallback evaluation
  const mode = policy.communicationMode ?? 'legacy';
  if (mode === 'authorized-projects') {
    return {
      allowed: true,
      sameProjectAllowed: false,
      level: 'mode_all',
      label: 'v1全通',
      reason: 'v1 authorized-projects 模式允许已授权项目互通',
      groups: [],
    };
  }
  if (mode === 'legacy') {
    const matched = (policy.communicationPairs ?? []).some(
      ([x, y]) =>
        (a.eval.matchesProjectGrant(x) && b.eval.matchesProjectGrant(y)) ||
        (a.eval.matchesProjectGrant(y) && b.eval.matchesProjectGrant(x)),
    );
    if (matched) {
      return {
        allowed: true,
        sameProjectAllowed: false,
        level: 'group',
        label: 'v1配对',
        reason: '通过 v1 communicationPairs 允许跨项目通信',
        groups: [],
      };
    }
  }
  return {
    allowed: false,
    sameProjectAllowed: false,
    level: 'isolated',
    label: '隔离',
    reason: '未配置跨项目互通规则',
    groups: [],
  };
}

export function diffPolicies(beforePolicy, afterPolicy, { env = process.env } = {}) {
  const before = beforePolicy ?? createEmptyV2Policy();
  const after = afterPolicy ?? createEmptyV2Policy();

  const indexEntries = (list) => {
    const map = new Map();
    for (const item of list) map.set(`${item.kind}:${normalizePathKey(item.path)}`, item);
    return map;
  };

  const diffEntryList = (oldList, newList) => {
    const oldMap = indexEntries(oldList);
    const newMap = indexEntries(newList);
    const added = [];
    const removed = [];
    const changed = [];
    for (const [k, v] of newMap) {
      if (!oldMap.has(k)) {
        added.push(v);
      } else if (JSON.stringify(oldMap.get(k)) !== JSON.stringify(v)) {
        changed.push({ before: oldMap.get(k), after: v });
      }
    }
    for (const [k, v] of oldMap) {
      if (!newMap.has(k)) removed.push(v);
    }
    return { added, removed, changed };
  };

  const grants = diffEntryList(before.grants ?? [], after.grants ?? []);
  const denies = diffEntryList(before.denies ?? [], after.denies ?? []);

  const oldGroups = before.version === 2 ? before.communicationGroups ?? [] : [];
  const newGroups = after.version === 2 ? after.communicationGroups ?? [] : [];
  const groups = {
    beforeCount: oldGroups.length,
    afterCount: newGroups.length,
    changed: JSON.stringify(oldGroups) !== JSON.stringify(newGroups),
    before: oldGroups,
    after: newGroups,
  };

  // Compute connectivity delta
  const beforeMatrix = computeConnectivityMatrix(before, { env });
  const afterMatrix = computeConnectivityMatrix(after, { env });

  const extractAllowedCrossPairs = (matrix) => {
    const pairs = new Map();
    for (let i = 0; i < matrix.nodes.length; i++) {
      for (let j = i + 1; j < matrix.nodes.length; j++) {
        const cell = matrix.cells[i][j];
        if (cell.allowed && cell.level !== 'self' && cell.level !== 'same_repo') {
          const a = matrix.nodes[i].path;
          const b = matrix.nodes[j].path;
          pairs.set(pairKey([a, b]), { a, b, label: cell.label, reason: cell.reason });
        }
      }
    }
    return pairs;
  };

  const beforePairs = extractAllowedCrossPairs(beforeMatrix);
  const afterPairs = extractAllowedCrossPairs(afterMatrix);

  const newlyConnected = [];
  const newlyDisconnected = [];
  for (const [k, v] of afterPairs) {
    if (!beforePairs.has(k)) newlyConnected.push(v);
  }
  for (const [k, v] of beforePairs) {
    if (!afterPairs.has(k)) newlyDisconnected.push(v);
  }

  const versionChanged = before.version !== after.version;
  const hasChanges =
    versionChanged ||
    grants.added.length > 0 ||
    grants.removed.length > 0 ||
    grants.changed.length > 0 ||
    denies.added.length > 0 ||
    denies.removed.length > 0 ||
    denies.changed.length > 0 ||
    groups.changed ||
    JSON.stringify(before) !== JSON.stringify(after);

  return {
    hasChanges,
    versionChanged,
    beforeVersion: before.version,
    afterVersion: after.version,
    grants,
    denies,
    groups,
    connectivityDelta: {
      newlyConnected,
      newlyDisconnected,
    },
    beforeJson: JSON.stringify(before, null, 2),
    afterJson: JSON.stringify(after, null, 2),
  };
}
