import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensurePrivateStateDir, getStateDir, withFileLock, writeJsonAtomic } from './file-utils.mjs';

const RESERVED_KEYS = new Set(['prototype', '__proto__', ...Object.getOwnPropertyNames(Object.prototype)]);
const MESSAGE_ID_RE = /^[a-zA-Z0-9_-]{1,100}$/;
const MAX_DELIVERIES = 500;
const MAX_LEDGER_BYTES = 2 * 1024 * 1024;

export function validateMessageId(id) {
  if (id === undefined || id === null || id === '') return null;
  const s = String(id);
  if (!MESSAGE_ID_RE.test(s) || RESERVED_KEYS.has(s)) {
    throw new Error(
      `Invalid message_id "${s}". Must match ^[a-zA-Z0-9_-]{1,100}$ and not be a reserved JS property name.`,
    );
  }
  return s;
}

export function computeDeliveryFingerprint({ senderScope, targetApp, targetId, text }) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ senderScope, targetApp, targetId, text }))
    .digest('hex');
}

/**
 * Cross-process locked, Windows-safe idempotent delivery ledger (M5 hardened).
 * - Fails CLOSED if deliveries.json is corrupt, symlinked, or oversized (never wipes history).
 * - Strictly scoped by verified `senderScope` for both deduplication and bridge_status listing.
 */
export class DeliveryStore {
  constructor(filePath = null) {
    this.filePath = filePath ? path.resolve(filePath) : path.join(getStateDir(), 'deliveries.json');
    this.lockPath = `${this.filePath}.lock`;
  }

  _readAllStrict() {
    let stat;
    try {
      stat = fs.lstatSync(this.filePath);
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_LEDGER_BYTES) {
      throw new Error('Delivery ledger file is non-regular, symlinked, or exceeds size limit.');
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (err) {
      throw new Error(`Delivery ledger is corrupted and cannot be parsed (${err.message}). Refusing to overwrite.`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error('Delivery ledger root must be a JSON array. Refusing to overwrite.');
    }
    return parsed;
  }

  _writeAllUnsafe(items) {
    ensurePrivateStateDir(path.dirname(this.filePath));
    writeJsonAtomic(this.filePath, items.slice(0, MAX_DELIVERIES), { mode: 0o600 });
  }

  begin({ messageId, senderScope, targetApp, targetId, text }) {
    if (!senderScope || typeof senderScope !== 'string') {
      throw new Error('DeliveryStore.begin requires a verified senderScope.');
    }
    const validId = validateMessageId(messageId);
    const id = validId || `msg-${crypto.randomUUID()}`;
    const fingerprint = computeDeliveryFingerprint({ senderScope, targetApp, targetId, text });
    const compositeKey = `${senderScope}\0${targetApp}\0${targetId}\0${id}`;
    const now = new Date().toISOString();

    ensurePrivateStateDir(path.dirname(this.filePath));
    return withFileLock(this.lockPath, () => {
      const all = this._readAllStrict();
      const existing = all.find((d) => d.composite_key === compositeKey);

      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new Error(`Idempotency conflict: message_id "${id}" was already used with a different message body.`);
        }
        if (existing.status === 'submitted') {
          return { action: 'replay', record: existing };
        }
        if (existing.status === 'uncertain') {
          throw new Error(
            `Delivery for message_id "${id}" is in "uncertain" state. Inspect the target conversation before retrying with a new message_id.`,
          );
        }
        if (existing.status === 'sending') {
          throw new Error(`Delivery for message_id "${id}" is already in progress.`);
        }
        if (existing.status === 'failed') {
          throw new Error(
            `Delivery for message_id "${id}" previously failed (${existing.error || 'unknown error'}). Inspect the target and use a fresh message_id to retry.`,
          );
        }
      }

      const record = {
        id,
        composite_key: compositeKey,
        sender_scope: senderScope,
        target_app: targetApp,
        target_id: targetId,
        fingerprint,
        status: 'sending',
        receipt: null,
        error: null,
        created_at: now,
        updated_at: now,
      };
      all.unshift(record);
      this._writeAllUnsafe(all);
      return { action: 'proceed', record };
    });
  }

  finish(compositeKey, { status, receipt = null, error = null }) {
    ensurePrivateStateDir(path.dirname(this.filePath));
    return withFileLock(this.lockPath, () => {
      const all = this._readAllStrict();
      const rec = all.find((d) => d.composite_key === compositeKey);
      if (!rec) return null;
      rec.status = status;
      rec.receipt = receipt;
      rec.error = error;
      rec.updated_at = new Date().toISOString();
      this._writeAllUnsafe(all);
      return rec;
    });
  }

  /**
   * Look up deliveries for ONE verified senderScope and exact messageId (ledger isolation).
   */
  findForSender({ senderScope, messageId, recipientId = undefined } = {}) {
    if (!senderScope || typeof senderScope !== 'string') {
      throw new Error('DeliveryStore.findForSender requires a verified senderScope.');
    }
    return this._readAllStrict()
      .filter(
        (d) =>
          d.sender_scope === senderScope &&
          d.id === messageId &&
          (recipientId === undefined || d.target_id === recipientId),
      )
      .map(({ composite_key: _drop, ...safe }) => safe);
  }

  /**
   * List deliveries strictly filtered to the verified caller's `senderScope` (M5).
   */
  list({ senderScope, limit = 20, targetApp = null, status = null } = {}) {
    if (!senderScope || typeof senderScope !== 'string') {
      throw new Error('DeliveryStore.list requires a verified senderScope.');
    }
    let items = this._readAllStrict().filter((i) => i.sender_scope === senderScope);
    if (targetApp) items = items.filter((i) => i.target_app === targetApp);
    if (status) items = items.filter((i) => i.status === status);
    return items
      .slice(0, Math.max(1, Math.min(Number(limit) || 20, 100)))
      .map(({ composite_key: _drop, ...safe }) => safe);
  }
}
