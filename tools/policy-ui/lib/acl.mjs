// Windows NTFS ACL helper using kernel-resolved SystemRoot (never trusts SystemRoot env var).
// Ensures private directories (such as proposals/ and backups/) are restricted to current user + SYSTEM + Administrators.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cachedWindowsDir = undefined;
let cachedWindowsSid = undefined;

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

export function restrictAclToCurrentUser(targetPath, { isDirectory = false } = {}) {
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
  const res = spawnSync(
    icacls,
    [
      path.resolve(targetPath),
      '/inheritance:r',
      '/grant:r',
      `*${sid}:${suffix}`,
      `*S-1-5-18:${suffix}`,
      `*S-1-5-32-544:${suffix}`,
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    },
  );
  return res.status === 0;
}

export function ensurePrivateDirectory(dirPath) {
  const normalized = path.resolve(dirPath);
  const home = path.resolve(os.homedir());
  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (path.dirname(normalized) === normalized || same(normalized, home)) {
    throw new Error(`Refusing to harden root or home directory: ${normalized}`);
  }
  const existed = fs.existsSync(normalized);
  if (!existed) {
    fs.mkdirSync(normalized, { recursive: true, mode: 0o700 });
  }
  const stat = fs.lstatSync(normalized);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Private directory must be a regular directory (not a symlink): ${normalized}`);
  }
  if (!existed) {
    restrictAclToCurrentUser(normalized, { isDirectory: true });
  }
  return fs.realpathSync.native(normalized);
}
