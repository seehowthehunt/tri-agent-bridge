import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensurePrivateStateDir } from './file-utils.mjs';

/**
 * Write-once directory-rename store for tracked completions and card tickets.
 * Ported directly from KeeVeeG/codex-claude-desktop-bridge 0.4.2 `lib/completion-store.mjs` (MIT).
 *
 * Publication uses atomic directory rename (`<key>.<kind>` containing one `record.json`),
 * so concurrent writers can never overwrite an existing published record.
 */

const MAX_RECORD = 64 * 1024;
export const MAX_COMPLETION_TEXT = 16 * 1024;
const NAMESPACES = {
  completions: /^(expect|done|answer|prepared)$/,
  'card-tickets': /^(request|ticket|bound|started)$/,
};
const RECORD = 'record.json';

export const completionKey = (handle) => createHash('sha256').update(String(handle)).digest('hex');
export const textHash = (text) => createHash('sha256').update(String(text)).digest('hex');

function directory(stateDir, namespace) {
  ensurePrivateStateDir(stateDir);
  const dir = path.join(stateDir, namespace);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const real = fs.realpathSync.native(dir);
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(fs.realpathSync.native(stateDir), real) !== namespace) {
    throw new Error('The completion directory is not a plain directory of the bridge state.');
  }
  return real;
}

const recordPath = (stateDir, key, kind, namespace = 'completions') => {
  if (!/^[0-9a-f]{64}$/.test(key) || !NAMESPACES[namespace]?.test(kind)) {
    throw new Error('Invalid completion record name.');
  }
  return path.join(directory(stateDir, namespace), `${key}.${kind}`);
};

function writeFully(file, bytes) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    for (let offset = 0; offset < bytes.length; ) {
      const count = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!(count > 0)) throw new Error('The completion record could not be written.');
      offset += count;
    }
    fs.fsyncSync(fd);
    if (fs.fstatSync(fd).size !== bytes.length) throw new Error('The completion record was not written completely.');
  } finally {
    fs.closeSync(fd);
  }
}

export function writeOnce(stateDir, key, kind, record, { guard, namespace } = {}) {
  const final = recordPath(stateDir, key, kind, namespace);
  const bytes = Buffer.from(JSON.stringify(record));
  if (bytes.length > MAX_RECORD) throw new Error('Completion record too large.');
  const prepared = `${final}.${process.pid}.${randomUUID()}.tmp`;
  fs.mkdirSync(prepared, { mode: 0o700 });
  let published = false;
  try {
    writeFully(path.join(prepared, `${RECORD}.tmp`), bytes);
    fs.renameSync(path.join(prepared, `${RECORD}.tmp`), path.join(prepared, RECORD));
    guard?.();
    try {
      fs.renameSync(prepared, final);
      published = true;
    } catch (error) {
      if (!fs.existsSync(final)) throw error;
    }
  } finally {
    if (!published) fs.rmSync(prepared, { recursive: true, force: true });
  }
  if (published) return { created: true, record };
  const existing = readRecord(stateDir, key, kind, { namespace });
  if (!existing) throw new Error('The existing completion record is unreadable.');
  guard?.();
  return { created: false, record: existing };
}

export function readRecord(stateDir, key, kind, { namespace } = {}) {
  const final = recordPath(stateDir, key, kind, namespace);
  let entry;
  try {
    entry = fs.lstatSync(final);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const names = entry.isDirectory() && !entry.isSymbolicLink() ? fs.readdirSync(final) : null;
  if (!names || names.length !== 1 || names[0] !== RECORD) throw new Error('Unsafe completion record.');
  const file = path.join(final, RECORD);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_RECORD) {
    throw new Error('Unsafe completion record.');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (opened.ino !== stat.ino || opened.size !== stat.size || opened.nlink !== 1) {
      throw new Error('Completion record changed while it was read.');
    }
    const content = Buffer.alloc(opened.size);
    if (fs.readSync(fd, content, 0, content.length, 0) !== content.length) {
      throw new Error('Incomplete completion record.');
    }
    return JSON.parse(content.toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}
