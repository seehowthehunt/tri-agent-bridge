#!/usr/bin/env node
// Direct CLI with Mandatory Native Windows GUI Confirmation ("弹窗即审批").
// Works identically when invoked by Antigravity, Claude, Codex, or humans.
//
// HARD SECURITY INVARIANT:
// - There is NO `--yes`, `-y`, `--force`, or env-var bypass.
// - Every mutating command computes live canonical paths, NTFS identities, Git repositories, and
//   exact connectivity changes, then blocks on a native Windows TopMost GUI dialog where a human
//   must physically click "允许并生效" before PolicyStore.writeAtomic() is called.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { showNativeConfirmDialog } from '../lib/confirm-dialog.mjs';
import {
  buildPolicyEntry,
  createEmptyV2Policy,
  diffPolicies,
  directoryBinding,
  inspectPolicy,
  normalizePathKey,
  parseProjectPolicy,
  resolvePolicyPath,
  samePath,
  upgradeV1ToV2,
} from '../lib/policy-core.mjs';
import { PolicyStore } from '../lib/policy-store.mjs';

function canonicalOrResolved(rawPath) {
  try {
    return fs.realpathSync.native(rawPath);
  } catch {
    return path.resolve(rawPath);
  }
}

function matchesTargetPath(storedPath, targetPath) {
  return samePath(storedPath, targetPath) || samePath(storedPath, canonicalOrResolved(targetPath));
}

function baseName(p) {
  const clean = String(p || '').replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export function printHelp() {
  return `
Tri-Bridge Policy CLI（原生弹窗即审批 — 零额外 MCP、零提案箱）

只读查看（不弹窗）:
  group-list / status                     查看当前互通组与授权概览

变更命令（强制弹出 Windows 确认窗，无 --yes 跳过参数）:
  group-add <目录1> <目录2> [...]         新建互通组；或加 --group <组号> 加入已有组
  group-remove <目录1> [...] --group <N>  从互通组 #N 移除指定目录
  group-delete --group <N>                删除互通组 #N
  grant <目录> [--kind project|parent]    放行单项目或总工作区目录
  deny <目录> [--kind project|parent]     将目录加入禁止黑名单
  rebind <目录>                           重新绑定目录的 NTFS / Git 身份

通用选项:
  --policy <path>     指定 projects.json 路径（默认沿用 tri-agent-bridge 优先级）
  --from <name>       可选标注请求来源（antigravity / claude / codex / user）
  --reason <text>     可选变更说明，将展示在确认弹窗中
  --help              显示帮助

退出码:
  0 = 成功 / 用户已批准生效
  2 = 用户在弹窗中点击了“拒绝”或关闭了弹窗（未改动 projects.json）
  1 = 参数或校验错误
`.trim();
}

export function parseCliArgs(argv) {
  const args = [...argv];
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    return { command: 'help' };
  }
  const command = args.shift().toLowerCase();
  const opts = {
    command,
    paths: [],
    groupNumber: null,
    kind: 'project',
    policyFile: null,
    from: '',
    reason: '',
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--yes' || token === '-y' || token === '--force' || token === '-f') {
      throw new Error('安全红线：不支持 --yes / --force 静默跳过，必须由人类在屏幕弹窗中亲自确认。');
    } else if (token === '--group' || token === '-g') {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1) throw new Error('--group 必须是 >= 1 的整数（对应界面里的“互通组 #1、#2…”）');
      opts.groupNumber = n;
    } else if (token === '--kind') {
      const k = String(args[++i] || '').toLowerCase();
      if (!['project', 'parent'].includes(k)) throw new Error('--kind 仅支持 project 或 parent');
      opts.kind = k;
    } else if (token === '--policy') {
      opts.policyFile = args[++i];
    } else if (token === '--from') {
      opts.from = String(args[++i] || '').trim().slice(0, 40);
    } else if (token === '--reason') {
      opts.reason = String(args[++i] || '').trim().slice(0, 300);
    } else if (token.startsWith('-')) {
      throw new Error(`未知参数: ${token}`);
    } else {
      opts.paths.push(token);
    }
  }
  return opts;
}

export function computeCandidateForCommand(currentPolicy, opts, { env = process.env } = {}) {
  const base = currentPolicy ? structuredClone(currentPolicy) : createEmptyV2Policy();
  const working = base.version === 1 ? upgradeV1ToV2(base) : structuredClone(base);
  const resolvedDirs = [];

  const ensureProjectGrant = (rawPath) => {
    const dir = directoryBinding(rawPath);
    const existingIdx = working.grants.findIndex((g) => g.kind === 'project' && samePath(g.path, dir.path));
    if (existingIdx >= 0) {
      resolvedDirs.push({ path: working.grants[existingIdx].path, repo: working.grants[existingIdx].repository?.path || null });
      return working.grants[existingIdx].path;
    }
    const entry = buildPolicyEntry(dir.path, { kind: 'project', standalone: false, env });
    working.grants.push(entry);
    resolvedDirs.push({ path: entry.path, repo: entry.repository?.path || null });
    return entry.path;
  };

  let dialogTitle = '确认修改跨项目互联配置？';

  switch (opts.command) {
    case 'group-add': {
      if (opts.groupNumber !== null) {
        if (opts.paths.length < 1) throw new Error('加入已有互通组至少需要提供 1 个目录路径');
        const idx = opts.groupNumber - 1;
        if (idx < 0 || idx >= working.communicationGroups.length) {
          throw new Error(`互通组 #${opts.groupNumber} 不存在（当前共 ${working.communicationGroups.length} 个组）`);
        }
        const group = working.communicationGroups[idx];
        for (const p of opts.paths) {
          const canonical = ensureProjectGrant(p);
          if (!group.some((m) => samePath(m, canonical))) group.push(canonical);
        }
        dialogTitle = `允许将文件夹加入 互通组 #${opts.groupNumber}？`;
      } else {
        if (opts.paths.length < 2) throw new Error('新建互通组至少需要 2 个不同的目录路径');
        const members = [];
        const seen = new Set();
        for (const p of opts.paths) {
          const canonical = ensureProjectGrant(p);
          const key = normalizePathKey(canonical);
          if (!seen.has(key)) {
            seen.add(key);
            members.push(canonical);
          }
        }
        if (members.length < 2) throw new Error('去重后目录不足 2 个，无法建立跨项目互通组');
        working.communicationGroups.push(members);
        dialogTitle = `允许新建 互通组 #${working.communicationGroups.length}（跨项目互通）？`;
      }
      break;
    }
    case 'group-remove': {
      if (opts.groupNumber === null) throw new Error('group-remove 需要指定 --group <组号>');
      if (opts.paths.length < 1) throw new Error('group-remove 至少需要 1 个目录路径');
      const idx = opts.groupNumber - 1;
      if (idx < 0 || idx >= working.communicationGroups.length) {
        throw new Error(`互通组 #${opts.groupNumber} 不存在`);
      }
      working.communicationGroups[idx] = working.communicationGroups[idx].filter(
        (m) => !opts.paths.some((target) => matchesTargetPath(m, target)),
      );
      if (working.communicationGroups[idx].length === 0) {
        working.communicationGroups.splice(idx, 1);
      }
      for (const p of opts.paths) resolvedDirs.push({ path: canonicalOrResolved(p), repo: null });
      dialogTitle = `确认从 互通组 #${opts.groupNumber} 移出文件夹？`;
      break;
    }
    case 'group-delete': {
      if (opts.groupNumber === null) throw new Error('group-delete 需要指定 --group <组号>');
      const idx = opts.groupNumber - 1;
      if (idx < 0 || idx >= working.communicationGroups.length) {
        throw new Error(`互通组 #${opts.groupNumber} 不存在`);
      }
      for (const m of working.communicationGroups[idx]) resolvedDirs.push({ path: m, repo: null });
      working.communicationGroups.splice(idx, 1);
      dialogTitle = `确认删除 互通组 #${opts.groupNumber}？`;
      break;
    }
    case 'grant': {
      if (opts.paths.length !== 1) throw new Error('grant 需要提供 1 个目录路径');
      const entry = buildPolicyEntry(opts.paths[0], { kind: opts.kind, env });
      const idx = working.grants.findIndex((g) => g.kind === entry.kind && samePath(g.path, entry.path));
      if (idx >= 0) working.grants[idx] = entry;
      else working.grants.push(entry);
      resolvedDirs.push({ path: entry.path, repo: entry.repository?.path || null });
      dialogTitle = opts.kind === 'parent' ? '允许放行总工作区目录？' : '允许放行该项目目录？';
      break;
    }
    case 'deny': {
      if (opts.paths.length !== 1) throw new Error('deny 需要提供 1 个目录路径');
      const entry = buildPolicyEntry(opts.paths[0], { kind: opts.kind, includeRepository: opts.kind === 'project', env });
      const idx = working.denies.findIndex((d) => d.kind === entry.kind && samePath(d.path, entry.path));
      if (idx >= 0) working.denies[idx] = entry;
      else working.denies.push(entry);
      resolvedDirs.push({ path: entry.path, repo: entry.repository?.path || null });
      dialogTitle = '确认将目录加入禁止黑名单？';
      break;
    }
    case 'rebind': {
      if (opts.paths.length !== 1) throw new Error('rebind 需要提供 1 个目录路径');
      const idx = working.grants.findIndex((g) => matchesTargetPath(g.path, opts.paths[0]));
      if (idx < 0) throw new Error(`未在已放行列表中找到：${opts.paths[0]}`);
      const prev = working.grants[idx];
      const next = buildPolicyEntry(opts.paths[0], { kind: prev.kind, standalone: prev.standalone, env });
      working.grants[idx] = next;
      resolvedDirs.push({ path: next.path, repo: next.repository?.path || null });
      dialogTitle = '确认重新绑定目录 NTFS/Git 身份？';
      break;
    }
    default:
      throw new Error(`未知命令: ${opts.command}（运行 --help 查看可用命令）`);
  }

  const validated = parseProjectPolicy(working).policy;
  const diff = diffPolicies(base, validated, { env });
  return { dialogTitle, candidatePolicy: validated, diff, resolvedDirs };
}

function formatDialogDetails(opts, resolvedDirs, diff, policyFile) {
  const lines = [];
  if (opts.reason) {
    lines.push(`说明：${opts.reason}`);
    lines.push('');
  }
  lines.push('【实时核验的真实目录路径】');
  for (const item of resolvedDirs) {
    lines.push(`  • ${item.path}${item.repo ? `  [Git: ${item.repo}]` : ''}`);
  }
  lines.push('');
  lines.push('【本次连通范围变化】');
  const plus = diff.connectivityDelta?.newlyConnected || [];
  const minus = diff.connectivityDelta?.newlyDisconnected || [];
  if (plus.length === 0 && minus.length === 0) {
    lines.push('  • 不新增也不减少跨项目互通对（仅更新放行/绑定/结构）');
  } else {
    for (const c of plus) lines.push(`  + 新增跨项目互通：${baseName(c.a)}  ↔  ${baseName(c.b)}`);
    for (const d of minus) lines.push(`  - 断开跨项目互通：${baseName(d.a)}  ↔  ${baseName(d.b)}`);
  }
  lines.push('');
  lines.push(`目标策略文件：${policyFile}`);
  return lines.join('\r\n');
}

export async function runPolicyCli(argv, { env = process.env, confirmFn = showNativeConfirmDialog } = {}) {
  const opts = parseCliArgs(argv);
  if (opts.command === 'help') {
    return { exitCode: 0, text: printHelp() };
  }

  const targetFile = opts.policyFile ? path.resolve(opts.policyFile) : resolvePolicyPath(env).file;
  const store = new PolicyStore(targetFile);
  const current = store.readCurrent();

  // Read-only commands (no popup needed)
  if (opts.command === 'status' || opts.command === 'group-list' || opts.command === 'list') {
    const inspected = inspectPolicy(current.policy, { env });
    const out = {
      policy_file: targetFile,
      exists: current.exists,
      version: current.policy.version,
      groups: current.policy.version === 2
        ? current.policy.communicationGroups.map((members, idx) => ({ group: idx + 1, members }))
        : [],
      grants: inspected.grants.map((g) => ({ path: g.entry.path, kind: g.entry.kind, status: g.status })),
      denies: inspected.denies.map((d) => ({ path: d.entry.path, kind: d.entry.kind })),
      active_cross_project_pairs: inspected.summary.activeCrossProjectPairs,
    };
    return { exitCode: 0, json: out };
  }

  // Mutating command -> build candidate, verify schema & real paths, then MANDATORY native GUI confirmation
  const { dialogTitle, candidatePolicy, diff, resolvedDirs } = computeCandidateForCommand(current.policy, opts, { env });
  if (!diff.hasChanges && current.exists) {
    return {
      exitCode: 0,
      json: {
        status: 'no_changes',
        message: '目标配置已经满足当前状态，无需修改 projects.json。',
        policy_file: targetFile,
      },
    };
  }

  const subtitle = opts.from
    ? `请求来源（自报）：${opts.from} — 请核对下方真实路径后决定是否放行`
    : '请核对下方真实路径与互通变化，点击“允许并生效”才会写入 projects.json';
  const details = formatDialogDetails(opts, resolvedDirs, diff, targetFile);

  const decision = await confirmFn({ title: dialogTitle, subtitle, details });
  if (!decision?.approved) {
    if (decision?.reason === 'hidden_desktop') {
      return {
        exitCode: 2,
        json: {
          status: 'hidden_desktop',
          desktop: decision.desktop || 'unknown',
          policy_modified: false,
          message:
            `当前命令运行在隔离隐藏桌面 (${decision.desktop || 'non-Default'}) 中，无法弹出用户可见的授权确认框（已快速中止，不等待超时）。` +
            '请在普通桌面终端执行此命令，或直接双击 TriBridgePolicyManager.exe 在图形界面中修改。',
        },
      };
    }
    return {
      exitCode: 2,
      json: {
        status: decision?.reason === 'timeout' ? 'timeout' : 'rejected',
        policy_modified: false,
        message: '用户拒绝了本次权限修改请求（或确认超时），projects.json 未作任何改动。',
      },
    };
  }

  // Human explicitly clicked Approve -> backup + atomic write
  const written = store.writeAtomic(candidatePolicy, {
    expectedRevision: current.revision,
    reason: opts.from ? `popup-${opts.from}` : `popup-${opts.command}`,
  });

  return {
    exitCode: 0,
    json: {
      status: 'approved',
      policy_modified: true,
      policy_file: written.file,
      revision: written.revision,
      backup_id: written.backup?.id ?? null,
      groups: written.policy.version === 2
        ? written.policy.communicationGroups.map((members, idx) => ({ group: idx + 1, members }))
        : [],
      connectivity_delta: diff.connectivityDelta,
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const result = await runPolicyCli(process.argv.slice(2));
    if (result.text) console.log(result.text);
    else if (result.json) console.log(JSON.stringify(result.json, null, 2));
    process.exit(result.exitCode);
  } catch (error) {
    console.error(JSON.stringify({ status: 'error', error: error.message }, null, 2));
    process.exit(1);
  }
}
