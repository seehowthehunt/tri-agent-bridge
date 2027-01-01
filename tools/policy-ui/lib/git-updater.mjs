// Hardened Git-based update checker & fast-forward updater for Tri-Bridge Policy Manager.
//
// Security invariants:
// - Uses execFileSync('git', [...]) directly (zero shell interpolation).
// - Hardcodes remote "origin" and branch "main", with strict `--ff-only` pull (never force-reset).
// - Refuses to pull when local working tree has uncommitted changes or when on a non-main branch.
// - Never modifies `projects.json`, `~/.claude.json`, or `~/.codex/config.toml`.
// - Gracefully degrades to GitHub Releases link when running from a standalone zip without `.git`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const GITHUB_REPO = 'seehowthehunt/tri-agent-bridge';
export const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases`;
export const GITHUB_LATEST_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;

export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function resolveBridgeRepoRoot(policyUiRoot) {
  const candidate = path.resolve(policyUiRoot, '..', '..');
  const hasGit = fs.existsSync(path.join(candidate, '.git'));
  const hasInstaller = fs.existsSync(path.join(candidate, 'scripts', 'install.mjs'));
  return {
    repoRoot: candidate,
    hasGitRepo: hasGit && hasInstaller,
  };
}

function runGit(repoRoot, args, { execFile = execFileSync, timeoutMs = 15_000 } = {}) {
  return String(
    execFile('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    }) || '',
  ).trim();
}

export async function fetchGithubReleaseInfo({
  currentVersion = '1.2.0',
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      current_version: currentVersion,
      release_url: GITHUB_RELEASES_URL,
      error: 'Fetch API is unavailable in this Node runtime.',
    };
  }
  try {
    const resp = await fetchImpl(GITHUB_LATEST_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `tri-bridge-policy-ui/${currentVersion}`,
      },
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!resp.ok) {
      const webResp = await fetchImpl(`${GITHUB_RELEASES_URL}/latest`, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': `tri-bridge-policy-ui/${currentVersion}` },
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      const loc = webResp?.headers?.get?.('location') || webResp?.url || '';
      const tagMatch = /\/releases\/tag\/([^/?#]+)/i.exec(loc);
      if (tagMatch) {
        const rawTag = decodeURIComponent(tagMatch[1]).trim();
        const latestVersion = rawTag.replace(/^v/i, '');
        const safeUrl = loc.startsWith(`https://github.com/${GITHUB_REPO}/`)
          ? loc
          : `${GITHUB_RELEASES_URL}/tag/${encodeURIComponent(rawTag)}`;
        return {
          ok: true,
          current_version: currentVersion,
          latest_version: latestVersion || currentVersion,
          tag_name: rawTag || `v${currentVersion}`,
          has_update: Boolean(latestVersion) && compareSemver(latestVersion, currentVersion) > 0,
          release_url: safeUrl,
          published_at: null,
          release_name: rawTag || null,
        };
      }
      return {
        ok: false,
        current_version: currentVersion,
        release_url: GITHUB_RELEASES_URL,
        error: `GitHub API returned HTTP ${resp.status}`,
      };
    }
    const data = await resp.json();
    const rawTag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
    const latestVersion = rawTag.replace(/^v/i, '');
    const rawUrl = typeof data?.html_url === 'string' ? data.html_url.trim() : '';
    const safeUrl = rawUrl.startsWith(`https://github.com/${GITHUB_REPO}/`) ? rawUrl : GITHUB_RELEASES_URL;
    return {
      ok: true,
      current_version: currentVersion,
      latest_version: latestVersion || currentVersion,
      tag_name: rawTag || `v${currentVersion}`,
      has_update: Boolean(latestVersion) && compareSemver(latestVersion, currentVersion) > 0,
      release_url: safeUrl,
      published_at: typeof data?.published_at === 'string' ? data.published_at : null,
      release_name: typeof data?.name === 'string' ? data.name.trim() : rawTag || null,
    };
  } catch (err) {
    return {
      ok: false,
      current_version: currentVersion,
      release_url: GITHUB_RELEASES_URL,
      error: err?.message || 'Unable to reach GitHub Releases API',
    };
  }
}

export async function inspectGitAndReleaseUpdate({
  policyUiRoot,
  currentVersion = '1.2.0',
  fetchImpl = globalThis.fetch,
  execFile = execFileSync,
} = {}) {
  const { repoRoot, hasGitRepo } = resolveBridgeRepoRoot(policyUiRoot);
  const release = await fetchGithubReleaseInfo({ currentVersion, fetchImpl });

  if (!hasGitRepo) {
    return {
      ...release,
      mode: 'release_zip',
      git_available: false,
      can_apply_git: false,
      can_apply_release: Boolean(release.ok && release.has_update),
    };
  }

  try {
    const branch = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { execFile });
    const localCommit = runGit(repoRoot, ['rev-parse', '--short', 'HEAD'], { execFile });
    const dirtyOutput = runGit(repoRoot, ['status', '--porcelain'], { execFile });
    const isClean = dirtyOutput.length === 0;

    runGit(repoRoot, ['fetch', 'origin', 'main', '--quiet'], { execFile, timeoutMs: 20_000 });
    const remoteCommit = runGit(repoRoot, ['rev-parse', '--short', 'origin/main'], { execFile });
    const behindRaw = runGit(repoRoot, ['rev-list', '--count', 'HEAD..origin/main'], { execFile });
    const commitsBehind = Number.parseInt(behindRaw, 10) || 0;
    const incomingRaw =
      commitsBehind > 0
        ? runGit(repoRoot, ['log', '-n', '5', '--pretty=format:%h %s', 'HEAD..origin/main'], { execFile })
        : '';
    const incomingCommits = incomingRaw ? incomingRaw.split(/\r?\n/).filter(Boolean) : [];

    const hasUpdate = commitsBehind > 0 || Boolean(release.ok && release.has_update);
    const canApplyGit = branch === 'main' && isClean && commitsBehind > 0;
    const blockReason =
      branch !== 'main'
        ? `Current Git branch is "${branch}" (must be on "main" to auto-update).`
        : !isClean
          ? 'Local repository has uncommitted changes; commit or stash them before applying Git update.'
          : null;

    return {
      ok: true,
      mode: 'git',
      git_available: true,
      repo_root: repoRoot,
      branch,
      local_commit: localCommit,
      remote_commit: remoteCommit,
      commits_behind: commitsBehind,
      incoming_commits: incomingCommits,
      working_tree_clean: isClean,
      can_apply_git: canApplyGit,
      block_reason: blockReason,
      current_version: currentVersion,
      latest_version: release.ok ? release.latest_version : currentVersion,
      tag_name: release.ok ? release.tag_name : `v${currentVersion}`,
      has_update: hasUpdate,
      release_url: release.release_url || GITHUB_RELEASES_URL,
      published_at: release.ok ? release.published_at : null,
    };
  } catch (err) {
    return {
      ...release,
      mode: 'git_fallback',
      git_available: true,
      can_apply_git: false,
      git_error: err?.stderr ? String(err.stderr).trim() : err?.message || 'Git fetch failed',
    };
  }
}

export function detectInstalledBridgeTargets(homeDir = os.homedir()) {
  const targets = [];
  if (fs.existsSync(path.join(homeDir, '.gemini', 'config', 'plugins', 'tri-agent-bridge', 'plugin.json'))) {
    targets.push('antigravity');
  }
  const cursorMcp = path.join(homeDir, '.cursor', 'mcp.json');
  if (fs.existsSync(cursorMcp)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cursorMcp, 'utf8'));
      if (parsed?.mcpServers?.['tri-agent-bridge']) targets.push('grok');
    } catch {
      // ignore
    }
  }
  return targets;
}

export async function applyReleaseZipUpdate({
  policyUiRoot,
  currentVersion = '1.2.0',
  fetchImpl = globalThis.fetch,
  execFile = execFileSync,
  timeoutMs = 30_000,
} = {}) {
  const release = await fetchGithubReleaseInfo({ currentVersion, fetchImpl });
  if (!release.ok) {
    throw Object.assign(new Error(release.error || 'Unable to check GitHub Releases.'), { statusCode: 502 });
  }
  if (!release.has_update) {
    return {
      ok: true,
      mode: 'release_zip',
      updated: false,
      before_version: currentVersion,
      after_version: release.latest_version || currentVersion,
      restart_hint: 'Already at the latest GitHub Release.',
    };
  }

  const tag = String(release.tag_name || '').trim();
  if (!/^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]+)?$/.test(tag)) {
    throw Object.assign(new Error(`Invalid release tag "${tag}".`), { statusCode: 400 });
  }

  const zipUrl = `https://github.com/${GITHUB_REPO}/releases/download/${encodeURIComponent(tag)}/tri-bridge-policy-ui-win64.zip`;
  const resp = await fetchImpl(zipUrl, {
    headers: { 'User-Agent': `tri-bridge-policy-ui/${currentVersion}` },
    redirect: 'follow',
    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  if (!resp.ok) {
    throw Object.assign(new Error(`Failed to download ${zipUrl} (HTTP ${resp.status}).`), { statusCode: 502 });
  }
  const bytes = Buffer.from(await resp.arrayBuffer());
  if (bytes.length < 1024 || bytes.length > 25 * 1024 * 1024) {
    throw Object.assign(new Error(`Downloaded release zip size (${bytes.length} bytes) is out of safe bounds.`), { statusCode: 502 });
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tbpm-release-update-'));
  const zipPath = path.join(tmpRoot, 'policy-ui.zip');
  const extractDir = path.join(tmpRoot, 'extracted');
  try {
    fs.writeFileSync(zipPath, bytes);
    fs.mkdirSync(extractDir, { recursive: true });
    if (process.platform === 'win32') {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force',
          zipPath,
          extractDir,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 25_000, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } else {
      execFile('unzip', ['-qo', zipPath, '-d', extractDir], {
        encoding: 'utf8',
        timeout: 25_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }

    const nested = path.join(extractDir, 'tri-bridge-policy-ui');
    const sourceRoot = fs.existsSync(path.join(nested, 'package.json')) ? nested : extractDir;
    if (
      !fs.existsSync(path.join(sourceRoot, 'package.json')) ||
      !fs.existsSync(path.join(sourceRoot, 'server', 'http-server.mjs'))
    ) {
      throw Object.assign(new Error('Downloaded archive is missing expected Policy UI files.'), { statusCode: 502 });
    }

    const skipped = [];
    const copyRecursive = (src, dst) => {
      fs.mkdirSync(dst, { recursive: true });
      for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, entry.name);
        const d = path.join(dst, entry.name);
        if (entry.isDirectory()) {
          copyRecursive(s, d);
        } else if (entry.isFile()) {
          try {
            fs.copyFileSync(s, d);
          } catch (err) {
            // Running TriBridgePolicyManager.exe may be locked on Windows; JS/HTML/CSS updates still succeed
            if (entry.name.toLowerCase().endsWith('.exe') && (err?.code === 'EBUSY' || err?.code === 'EPERM')) {
              skipped.push(entry.name);
            } else {
              throw err;
            }
          }
        }
      }
    };
    copyRecursive(sourceRoot, path.resolve(policyUiRoot));

    return {
      ok: true,
      mode: 'release_zip',
      updated: true,
      before_version: currentVersion,
      after_version: release.latest_version || tag.replace(/^v/i, ''),
      tag_name: tag,
      skipped_locked_files: skipped,
      restart_hint: 'Updated from GitHub Release zip. Reopen the Policy UI window to load the latest version.',
    };
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export async function applyAutoUpdate({
  policyUiRoot,
  currentVersion = '1.2.0',
  syncBridge = true,
  homeDir = os.homedir(),
  fetchImpl = globalThis.fetch,
  execFile = execFileSync,
  nodeExe = process.execPath,
} = {}) {
  const { hasGitRepo } = resolveBridgeRepoRoot(policyUiRoot);
  if (hasGitRepo) {
    return applyGitUpdate({ policyUiRoot, syncBridge, homeDir, execFile, nodeExe });
  }
  return applyReleaseZipUpdate({ policyUiRoot, currentVersion, fetchImpl, execFile });
}

export function applyGitUpdate({
  policyUiRoot,
  syncBridge = true,
  homeDir = os.homedir(),
  execFile = execFileSync,
  nodeExe = process.execPath,
} = {}) {
  const { repoRoot, hasGitRepo } = resolveBridgeRepoRoot(policyUiRoot);
  if (!hasGitRepo) {
    throw Object.assign(new Error('Standalone package detected (no .git directory). Download the latest zip from GitHub Releases.'), {
      statusCode: 400,
      code: 'NO_GIT_REPO',
    });
  }

  const branch = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { execFile });
  if (branch !== 'main') {
    throw Object.assign(new Error(`Refusing Git auto-update on non-main branch "${branch}". Switch to "main" first.`), {
      statusCode: 409,
      code: 'NON_MAIN_BRANCH',
    });
  }

  const dirty = runGit(repoRoot, ['status', '--porcelain'], { execFile });
  if (dirty.length > 0) {
    throw Object.assign(new Error('Local repository has uncommitted changes. Commit or stash them before updating.'), {
      statusCode: 409,
      code: 'WORKING_TREE_DIRTY',
    });
  }

  const beforeCommit = runGit(repoRoot, ['rev-parse', '--short', 'HEAD'], { execFile });
  runGit(repoRoot, ['fetch', 'origin', 'main', '--quiet'], { execFile, timeoutMs: 20_000 });
  const pullOutput = runGit(repoRoot, ['pull', '--ff-only', 'origin', 'main'], { execFile, timeoutMs: 25_000 });
  const afterCommit = runGit(repoRoot, ['rev-parse', '--short', 'HEAD'], { execFile });

  let newVersion = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    newVersion = pkg?.version || null;
  } catch {
    // ignore
  }

  const syncedTargets = [];
  if (syncBridge && beforeCommit !== afterCommit) {
    const installScript = path.join(repoRoot, 'scripts', 'install.mjs');
    const targets = detectInstalledBridgeTargets(homeDir);
    for (const target of targets) {
      execFile(nodeExe, [installScript, '--target', target], {
        cwd: repoRoot,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      syncedTargets.push(target);
    }
  }

  return {
    ok: true,
    updated: beforeCommit !== afterCommit,
    before_commit: beforeCommit,
    after_commit: afterCommit,
    new_version: newVersion,
    pull_output: pullOutput,
    synced_targets: syncedTargets,
    restart_hint:
      beforeCommit !== afterCommit
        ? 'Updated from origin/main. Reopen the Policy UI window (and restart Antigravity/Codex/Grok Build if bridge runtime changed) to load the latest files.'
        : 'Already at the latest origin/main commit.',
  };
}
