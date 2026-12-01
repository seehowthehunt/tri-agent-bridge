import fs from 'node:fs';
import { posix } from 'node:path';

export const WIN_PIPE_ROOT = '\\\\.\\pipe\\';

/**
 * Canonicalize local IPC addresses (Windows Named Pipes or Unix domain sockets)
 * without probing or following filesystem links.
 * Adapted from KeeVeeG/codex-claude-desktop-bridge (MIT).
 */
export function canonicalLocalSocket(socketPath, platform = process.platform) {
  if (typeof socketPath !== 'string' || !socketPath || /[\r\n\0]/.test(socketPath)) return null;
  if (platform === 'win32') {
    const match = /^[\\/]{2}[.?][\\/]pipe[\\/](?:(LOCAL)[\\/])?([^\\/]+)$/i.exec(socketPath);
    if (!match || ['.', '..'].includes(match[2]) || /[. ]$/.test(match[2])) return null;
    if (socketPath.startsWith('\\\\?\\') && socketPath.includes('/')) return null;
    const name = `${match[1] ? 'LOCAL\\' : ''}${match[2]}`.replace(/[A-Z]/g, (c) => c.toLowerCase());
    return `${WIN_PIPE_ROOT}${name}`;
  }
  const maxBytes = platform === 'darwin' ? 103 : platform === 'linux' ? 107 : 0;
  if (!maxBytes || !posix.isAbsolute(socketPath) || Buffer.byteLength(socketPath, 'utf8') > maxBytes ||
      posix.resolve(socketPath) !== socketPath || socketPath.endsWith('/')) {
    return null;
  }
  return socketPath;
}

/**
 * Enumerate currently live Windows Named Pipe names (lowercased) in ~1ms.
 */
export function listLiveWindowsPipes() {
  const names = new Set();
  const dir = fs.opendirSync(WIN_PIPE_ROOT);
  try {
    for (let entry; (entry = dir.readSync()); ) {
      names.add(entry.name.replace(/[A-Z]/g, (c) => c.toLowerCase()));
    }
  } finally {
    dir.closeSync();
  }
  return names;
}

/**
 * Fast O(1)-feel local IPC endpoint presence check (<2ms on Windows).
 * Returns true (present), false (definitely absent), or undefined (unable to probe).
 */
export function isLocalSocketPresent(socketPath, cachedPipes = null, platform = process.platform) {
  const canonical = canonicalLocalSocket(socketPath, platform);
  if (!canonical) return false;
  try {
    if (platform !== 'win32') {
      return fs.lstatSync(canonical).isSocket();
    }
    const name = canonical.slice(WIN_PIPE_ROOT.length);
    if (name.includes('\\') || /[^\x20-\x7e]/.test(name)) return undefined;
    const pipes = cachedPipes || listLiveWindowsPipes();
    return pipes.has(name);
  } catch (err) {
    if (platform !== 'win32' && err?.code === 'ENOENT') return false;
    return undefined;
  }
}
