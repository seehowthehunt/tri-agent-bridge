import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DeliveryStore } from '../server/delivery-store.mjs';

test('DeliveryStore: idempotency, conflict rejection, sender-scoped list, and fail-closed on corrupt ledger', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-delivery-'));
  const file = path.join(dir, 'state', 'deliveries.json');
  const store = new DeliveryStore(file);

  const b1 = store.begin({
    messageId: 'msg-1',
    senderScope: 'claude:sess-1',
    targetApp: 'codex',
    targetId: 'thread-A',
    text: 'hello codex',
  });
  assert.equal(b1.action, 'proceed');

  // Concurrent in-progress send with same id must throw
  assert.throws(
    () =>
      store.begin({
        messageId: 'msg-1',
        senderScope: 'claude:sess-1',
        targetApp: 'codex',
        targetId: 'thread-A',
        text: 'hello codex',
      }),
    /already in progress/i,
  );

  store.finish(b1.record.composite_key, { status: 'submitted', receipt: { ok: true } });

  // Exact replay returns cached receipt
  const replay = store.begin({
    messageId: 'msg-1',
    senderScope: 'claude:sess-1',
    targetApp: 'codex',
    targetId: 'thread-A',
    text: 'hello codex',
  });
  assert.equal(replay.action, 'replay');

  // Different body under same id throws conflict
  assert.throws(
    () =>
      store.begin({
        messageId: 'msg-1',
        senderScope: 'claude:sess-1',
        targetApp: 'codex',
        targetId: 'thread-A',
        text: 'tampered',
      }),
    /conflict/i,
  );

  // Another sender has isolated bridge_status list (M5)
  const b2 = store.begin({
    messageId: 'msg-1',
    senderScope: 'codex:thread-9',
    targetApp: 'claude',
    targetId: 'sess-1',
    text: 'hello claude',
  });
  store.finish(b2.record.composite_key, { status: 'uncertain', error: 'timeout' });

  assert.equal(store.list({ senderScope: 'claude:sess-1' }).length, 1);
  assert.equal(store.list({ senderScope: 'codex:thread-9' }).length, 1);
  assert.equal(store.list({ senderScope: 'claude:other' }).length, 0);

  // Uncertain delivery refuses blind retry
  assert.throws(
    () =>
      store.begin({
        messageId: 'msg-1',
        senderScope: 'codex:thread-9',
        targetApp: 'claude',
        targetId: 'sess-1',
        text: 'hello claude',
      }),
    /uncertain/i,
  );

  // Corrupt ledger fails closed instead of silently wiping (M5)
  fs.writeFileSync(file, '{ broken json', 'utf8');
  assert.throws(() => store.list({ senderScope: 'claude:sess-1' }), /corrupted/i);
  assert.throws(
    () =>
      store.begin({
        messageId: 'msg-new',
        senderScope: 'claude:sess-1',
        targetApp: 'codex',
        targetId: 'thread-A',
        text: 'hi',
      }),
    /corrupted/i,
  );

  const leftover = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
  assert.deepEqual(leftover, []);
  fs.rmSync(dir, { recursive: true, force: true });
});
