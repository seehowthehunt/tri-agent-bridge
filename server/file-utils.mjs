import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_STATE_DIR_ENV = 'TRI_BRIDGE_STATE_DIR';

let cachedWindowsSid = undefined;
let cachedWindowsDir = undefined;
const hardenedStateDirs = new Set();
const aclFailureCounts = new Map();
const MAX_ACL_RETRIES = 2;
const STATE_DIR_MARKER = '.tri-agent-bridge-state';

/**
 * Resolve Windows directory strictly from the kernel's \SystemRoot link (\\?\GLOBALROOT\SystemRoot),
 * NEVER from SystemRoot/windir environment variables (Round 4 #3, aligned with KeeVeeG).
 */
export function resolveKernelWindowsDirectory() {
  if (cachedWindowsDir !== undefined) return cachedWindowsDir;
  if (process.platform !== 'win32') {
    cachedWindowsDir = null;
    return null;
  }
  try {
    const resolved = fs.realpathSync.native('\\\\?\\GLOBALROOT\\SystemRoot');
    if (/^[A-Za-z]:\\/.test(resolved) && fs.statSync(path.join(resolved, 'System32')).isDirectory()) {
      cachedWindowsDir = resolved;
      return cachedWindowsDir;
    }
  } catch {
    // ignore
  }
  cachedWindowsDir = null;
  return null;
}

function getWindowsCurrentUserSid() {
  if (cachedWindowsSid !== undefined) return cachedWindowsSid;
  if (process.platform !== 'win32') {
    cachedWindowsSid = null;
    return null;
  }
  try {
    const winDir = resolveKernelWindowsDirectory();
    if (!winDir) {
      cachedWindowsSid = null;
      return null;
    }
    const whoami = path.join(winDir, 'System32', 'whoami.exe');
    const res = spawnSync(whoami, ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status === 0 && typeof res.stdout === 'string') {
      const m = /"(S-1-[0-9-]+)"/.exec(res.stdout);
      if (m) {
        cachedWindowsSid = m[1];
        return cachedWindowsSid;
      }
    }
  } catch {
    // ignore
  }
  cachedWindowsSid = null;
  return null;
}

/**
 * Round 4 #2/#3: Restrict a file or directory's Windows NTFS ACL to ONLY:
 * - Current user SID
 * - SYSTEM (*S-1-5-18)
 * - Administrators (*S-1-5-32-544)
 * Strips all inherited non-admin/sandbox ACEs (CodexSandboxUsers, BUILTIN\Users, Everyone).
 * Uses kernel-resolved SystemRoot (never SystemRoot env var).
 */
export function restrictFileAclToCurrentUser(targetPath, { isDirectory = false } = {}) {
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(targetPath, isDirectory ? 0o700 : 0o600);
      return true;
    } catch {
      return false;
    }
  }
  const winDir = resolveKernelWindowsDirectory();
  const sid = getWindowsCurrentUserSid();
  if (!winDir || !sid) return false;
  const icacls = path.join(winDir, 'System32', 'icacls.exe');
  const suffix = isDirectory ? '(OI)(CI)(F)' : '(F)';
  const resolvedTarget = path.resolve(targetPath);
  const res = spawnSync(
    icacls,
    [
      resolvedTarget,
      '/inheritance:r',
      '/grant:r',
      `*${sid}:${suffix}`,
      '/grant:r',
      `*S-1-5-18:${suffix}`,
      '/grant:r',
      `*S-1-5-32-544:${suffix}`,
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    },
  );
  if (res.status !== 0) return false;

  // Verify inheritance stripping actually took effect and clean up any explicit sandbox/shared ACEs.
  // Some Windows sandboxes exit 0 from icacls while silently ignoring /inheritance:r on %TEMP%.
  const sharedAceRe = /CodexSandboxUsers|BUILTIN\\Users|Everyone/i;
  const inspectOnce = () =>
    spawnSync(icacls, [resolvedTarget], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });

  let inspect = inspectOnce();
  if (inspect.status === 0 && typeof inspect.stdout === 'string' && sharedAceRe.test(inspect.stdout)) {
    const removals = [];
    if (/CodexSandboxUsers/i.test(inspect.stdout)) removals.push('/remove:g', 'CodexSandboxUsers');
    if (/BUILTIN\\Users/i.test(inspect.stdout)) removals.push('/remove:g', '*S-1-5-32-545');
    if (/Everyone/i.test(inspect.stdout)) removals.push('/remove:g', '*S-1-1-0');
    if (removals.length > 0) {
      spawnSync(icacls, [resolvedTarget, ...removals], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
      inspect = inspectOnce();
    }
    if (inspect.status !== 0 || typeof inspect.stdout !== 'string' || sharedAceRe.test(inspect.stdout)) {
      return false;
    }
  }
  return true;
}

function isDedicatedBridgeStateDir(dir, existedBefore) {
  const normalized = path.resolve(dir);
  const home = path.resolve(os.homedir());
  const samePath = (a, b) =>
    process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  // Never run /inheritance:r on drive roots, user home directory, or system directories
  if (path.dirname(normalized) === normalized || samePath(normalized, home)) return false;
  if (!existedBefore) return true;
  if (path.basename(normalized).toLowerCase() === 'tri-agent-bridge') return true;
  // Existing directory created earlier by the bridge (carries marker or bridge-only artifacts)
  for (const name of [STATE_DIR_MARKER, 'agy-inbox.json', 'deliveries.json', 'completions', 'card-tickets', 'grok']) {
    if (fs.existsSync(path.join(normalized, name))) return true;
  }
  return false;
}

/**
 * Create and ACL-harden a DEDICATED bridge state directory BEFORE any sensitive files
 * (agy-inbox.json, deliveries.json, completions/, card-tickets/) are created inside it.
 * Round 5 #2: Refuses to run `/inheritance:r` on non-dedicated directories (such as a user's
 * home folder or drive root) and caps failed ACL retries to avoid repeated icacls spawns.
 */
export function ensurePrivateStateDir(stateDir) {
  const dir = path.resolve(stateDir);
  const existedBefore = fs.existsSync(dir);
  if (existedBefore) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Bridge state path must be a real, non-symlink directory: "${dir}".`);
    }
  }
  if (!isDedicatedBridgeStateDir(dir, existedBefore)) {
    throw new Error(
      `Refusing to restrict ACL on non-dedicated directory "${dir}". Set TRI_BRIDGE_STATE_DIR to a dedicated "tri-agent-bridge" directory.`,
    );
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
  if (!hardenedStateDirs.has(key)) {
    const failures = aclFailureCounts.get(key) || 0;
    if (failures < MAX_ACL_RETRIES) {
      if (restrictFileAclToCurrentUser(dir, { isDirectory: true })) {
        hardenedStateDirs.add(key);
        aclFailureCounts.delete(key);
      } else {
        aclFailureCounts.set(key, failures + 1);
      }
    }
  }
  if (!existedBefore) {
    try {
      fs.writeFileSync(path.join(dir, STATE_DIR_MARKER), 'tri-agent-bridge\n', { flag: 'wx', mode: 0o600 });
    } catch {
      // ignore if already created concurrently
    }
  }
  return dir;
}

export function getStateDir(overrideDir = null) {
  if (overrideDir) return path.resolve(overrideDir);
  if (process.env[DEFAULT_STATE_DIR_ENV]) return path.resolve(process.env[DEFAULT_STATE_DIR_ENV]);
  return path.join(os.homedir(), '.local', 'share', 'tri-agent-bridge');
}

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(sleepBuffer, 0, 0, ms);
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

/**
 * Windows-safe strictly atomic file write (text or JSON).
 * Never degrades to non-atomic direct overwrite; retries Windows rename contention
 * up to deadline and cleans up temp files on failure.
 */
export function writeFileAtomic(filePath, content, { maxWaitMs = 1500, mode = 0o600 } = {}) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const dirStat = fs.lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error(`Refusing atomic write into symlinked/non-directory: ${dir}`);
  }
  if (fs.existsSync(resolved)) {
    const existingStat = fs.lstatSync(resolved);
    if (!existingStat.isFile() || existingStat.isSymbolicLink()) {
      throw new Error(`Refusing atomic overwrite of symlinked/non-regular file: ${resolved}`);
    }
  }

  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpFile = `${resolved}.${process.pid}.${nonce}.tmp`;

  try {
    fs.writeFileSync(tmpFile, content, { encoding: 'utf8', flag: 'wx', mode });
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      try {
        fs.renameSync(tmpFile, resolved);
        return resolved;
      } catch (err) {
        const retryable =
          process.platform === 'win32' && err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (!retryable || Date.now() >= deadline) {
          throw err;
        }
        sleepSync(Math.min(25, Math.max(5, deadline - Date.now())));
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup failure
    }
  }
}

export function writeJsonAtomic(filePath, data, { indent = 2, maxWaitMs = 1500, mode = 0o600 } = {}) {
  return writeFileAtomic(filePath, `${JSON.stringify(data, null, indent)}\n`, { maxWaitMs, mode });
}

/**
 * Cross-process advisory file lock with dead-PID stale recovery.
 * Never steals a lock held by a still-living process unless older than hardStaleMs.
 */
export function withFileLock(lockFilePath, fn, { timeoutMs = 3000, staleMs = 15000, hardStaleMs = 120000 } = {}) {
  const resolved = path.resolve(lockFilePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  let fd = null;

  while (fd === null) {
    try {
      fd = fs.openSync(resolved, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const stat = fs.lstatSync(resolved);
        const age = Date.now() - stat.mtimeMs;
        let holderAlive = false;
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size < 4096) {
          try {
            const info = JSON.parse(fs.readFileSync(resolved, 'utf8'));
            holderAlive = isProcessAlive(info?.pid);
          } catch {
            holderAlive = false;
          }
        }
        if ((!holderAlive && age > 500) || age > hardStaleMs || (!holderAlive && age > staleMs)) {
          fs.unlinkSync(resolved);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock file: ${resolved}`);
      }
      sleepSync(15);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(resolved);
    } catch {
      // ignore
    }
  }
}

/**
 * Read the tail of a potentially huge JSONL file in 256 KiB chunks without loading
 * the entire file into RAM. Safely handles UTF-8 multi-byte boundaries.
 */
export function readJsonlTail(
  filePath,
  {
    maxLines = 200,
    chunkBytes = 256 * 1024,
    maxTotalBytes = 4 * 1024 * 1024,
  } = {},
) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('Refusing to read non-regular or symlinked JSONL file.');
  }
  const fileSize = stat.size;
  if (fileSize === 0) {
    return { lines: [], truncated: false, bytesRead: 0, fileSize: 0 };
  }

  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const chunks = [];
    let totalRead = 0;
    let position = fileSize;
    let newlineCount = 0;

    while (position > 0 && totalRead < maxTotalBytes) {
      const toRead = Math.min(chunkBytes, position, maxTotalBytes - totalRead);
      position -= toRead;
      const buf = Buffer.allocUnsafe(toRead);
      const n = fs.readSync(fd, buf, 0, toRead, position);
      const slice = n === toRead ? buf : buf.subarray(0, n);
      chunks.unshift(slice);
      totalRead += n;

      for (let i = 0; i < slice.length; i++) {
        if (slice[i] === 0x0a) newlineCount++;
      }
      if (newlineCount >= maxLines + 4) break;
    }

    const combined = Buffer.concat(chunks);
    const hitStartOfFile = position === 0;
    let startOffset = 0;
    if (!hitStartOfFile) {
      const firstNewline = combined.indexOf(0x0a);
      if (firstNewline >= 0) startOffset = firstNewline + 1;
    }

    const text = combined.subarray(startOffset).toString('utf8');
    const allLines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const lines = allLines.length > maxLines ? allLines.slice(-maxLines) : allLines;

    return {
      lines,
      truncated: !hitStartOfFile || allLines.length > maxLines,
      bytesRead: totalRead,
      fileSize,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function readFirstJsonlLine(filePath, maxBytes = 65536) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    if (n <= 0) return null;
    const slice = buf.subarray(0, n);
    const nl = slice.indexOf(0x0a);
    const lineBuf = nl >= 0 ? slice.subarray(0, nl) : slice;
    const text = lineBuf.toString('utf8').trim();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  } finally {
    fs.closeSync(fd);
  }
}
