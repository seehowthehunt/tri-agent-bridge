// Safe policy file store: read with SHA-256 revision, automatic timestamped backups,
// optimistic concurrency lock, 256 KiB & schema verification, and atomic same-dir rename.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensurePrivateDirectory } from './acl.mjs';
import {
  MAX_POLICY_BYTES,
  createEmptyV2Policy,
  parseProjectPolicy,
  readRegularConfigFile,
} from './policy-core.mjs';

const BACKUP_NAME_RE = /^projects\.(\d{8}-\d{6}-\d{3})\.([a-z0-9-]+)\.([0-9a-f]{8})\.json$/;

function formatTimestamp(date = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-` +
    `${pad(date.getMilliseconds(), 3)}`
  );
}

function sanitizeReason(reason) {
  const cleaned = String(reason || 'manual')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return cleaned || 'manual';
}

function writeFileExclusiveSynced(filePath, contentBuffer) {
  const fd = fs.openSync(filePath, 'wx', 0o600);
  try {
    let offset = 0;
    while (offset < contentBuffer.length) {
      const written = fs.writeSync(fd, contentBuffer, offset, contentBuffer.length - offset, offset);
      if (!(written > 0)) throw new Error('Failed to write complete file bytes');
      offset += written;
    }
    fs.fsyncSync(fd);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (stat.size !== BigInt(contentBuffer.length) || stat.nlink !== 1n) {
      throw new Error('Written temporary file failed integrity check');
    }
  } finally {
    fs.closeSync(fd);
  }
}

export class PolicyStore {
  constructor(policyFile, { backupDir = null } = {}) {
    if (typeof policyFile !== 'string' || !path.isAbsolute(policyFile)) {
      throw new Error('Policy file path must be an absolute path');
    }
    this.policyFile = path.resolve(policyFile);
    this.policyDir = path.dirname(this.policyFile);
    this.backupDir = backupDir ? path.resolve(backupDir) : path.join(this.policyDir, 'backups');
  }

  readCurrent() {
    const raw = readRegularConfigFile(this.policyFile, { missing: true, label: 'Project policy' });
    if (raw === null) {
      return {
        exists: false,
        file: this.policyFile,
        policy: createEmptyV2Policy(),
        revision: null,
        raw: null,
        bytes: 0,
      };
    }
    const { policy, revision } = parseProjectPolicy(raw);
    return {
      exists: true,
      file: this.policyFile,
      policy,
      revision,
      raw,
      bytes: Buffer.byteLength(raw, 'utf8'),
    };
  }

  _assertSafeTargetBeforeWrite() {
    let stat;
    try {
      stat = fs.lstatSync(this.policyFile, { bigint: true });
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
      throw new Error('Refusing to overwrite symlink, hardlinked, or non-regular projects.json');
    }
    return stat;
  }

  _createBackupFromRaw(rawText, reason) {
    const dir = ensurePrivateDirectory(this.backupDir);
    const sha8 = crypto.createHash('sha256').update(rawText, 'utf8').digest('hex').slice(0, 8);
    const baseName = `projects.${formatTimestamp()}.${sanitizeReason(reason)}.${sha8}.json`;
    const backupPath = path.join(dir, baseName);
    const bytes = Buffer.from(rawText, 'utf8');
    writeFileExclusiveSynced(backupPath, bytes);
    return {
      id: baseName,
      path: backupPath,
      reason: sanitizeReason(reason),
      sha8,
      bytes: bytes.length,
      createdAt: new Date().toISOString(),
    };
  }

  writeAtomic(nextPolicy, { expectedRevision = undefined, reason = 'manual-save' } = {}) {
    // 1. Validate candidate policy schema and size strictly
    const serialized = `${JSON.stringify(nextPolicy, null, 2)}\n`;
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > MAX_POLICY_BYTES) {
      throw Object.assign(
        new Error(`Policy file exceeds maximum allowed size (${byteLength} > ${MAX_POLICY_BYTES} bytes)`),
        { code: 'POLICY_TOO_LARGE', statusCode: 400 },
      );
    }
    const { policy: validated, revision: nextRevision } = parseProjectPolicy(serialized);

    // 2. Ensure parent directory exists and is not a symlink
    fs.mkdirSync(this.policyDir, { recursive: true });
    const dirStat = fs.lstatSync(this.policyDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error('Policy parent directory is not a regular directory');
    }

    // 3. Check current file integrity & optimistic revision lock
    this._assertSafeTargetBeforeWrite();
    const current = this.readCurrent();
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw Object.assign(
        new Error('projects.json was modified externally since you loaded it. Refresh and review the latest changes before saving.'),
        {
          code: 'REVISION_CONFLICT',
          statusCode: 409,
          currentRevision: current.revision,
          expectedRevision,
        },
      );
    }

    // 4. Backup existing file BEFORE touching projects.json
    let backup = null;
    if (current.exists && current.raw !== null) {
      backup = this._createBackupFromRaw(current.raw, reason);
    }

    // 5. Write temp file in the SAME directory, fsync, and atomically rename into place
    const tmpName = `.projects.${process.pid}.${crypto.randomUUID()}.tmp`;
    const tmpPath = path.join(this.policyDir, tmpName);
    let committed = false;
    try {
      writeFileExclusiveSynced(tmpPath, Buffer.from(serialized, 'utf8'));
      fs.renameSync(tmpPath, this.policyFile);
      committed = true;
    } finally {
      if (!committed) {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    }

    // 6. Post-write verification via exact bridge reader
    const verified = this.readCurrent();
    if (verified.revision !== nextRevision) {
      throw new Error('Post-write verification failed: revision mismatch');
    }

    return {
      file: this.policyFile,
      policy: validated,
      revision: verified.revision,
      bytes: verified.bytes,
      backup,
    };
  }

  listBackups() {
    if (!fs.existsSync(this.backupDir)) return [];
    const stat = fs.lstatSync(this.backupDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
    const entries = fs.readdirSync(this.backupDir, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const match = BACKUP_NAME_RE.exec(entry.name);
      if (!match) continue;
      const fullPath = path.join(this.backupDir, entry.name);
      try {
        const fstat = fs.lstatSync(fullPath);
        const raw = readRegularConfigFile(fullPath, { label: `Backup ${entry.name}` });
        const { policy, revision } = parseProjectPolicy(raw);
        items.push({
          id: entry.name,
          timestamp: match[1],
          reason: match[2],
          sha8: match[3],
          revision,
          bytes: fstat.size,
          mtime: fstat.mtime.toISOString(),
          version: policy.version,
          grantsCount: policy.grants.length,
          deniesCount: policy.denies.length,
          groupsCount: policy.version === 2 ? policy.communicationGroups.length : (policy.communicationPairs ?? []).length,
        });
      } catch {
        // skip corrupted or unreadable backup entry
      }
    }
    items.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return items;
  }

  readBackup(backupId) {
    if (typeof backupId !== 'string' || !BACKUP_NAME_RE.test(backupId)) {
      throw Object.assign(new Error('Invalid backup ID'), { code: 'INVALID_BACKUP_ID', statusCode: 400 });
    }
    const fullPath = path.join(this.backupDir, backupId);
    const raw = readRegularConfigFile(fullPath, { label: `Backup ${backupId}` });
    const { policy, revision } = parseProjectPolicy(raw);
    return { id: backupId, file: fullPath, policy, revision, raw };
  }

  rollback(backupId, { expectedRevision = undefined } = {}) {
    const snapshot = this.readBackup(backupId);
    return this.writeAtomic(snapshot.policy, {
      expectedRevision,
      reason: `rollback-${snapshot.id.slice(9, 17)}`,
    });
  }
}
