import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildPolicyEntry } from '../lib/policy-core.mjs';
import { PolicyStore } from '../lib/policy-store.mjs';
import { readProjectPolicy } from '../../../server/project-policy.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tbpm-store-'));
}

test('PolicyStore: atomic write, optimistic revision locking, automatic backup, and safe rollback', () => {
  const root = makeTempDir();
  try {
    const projA = path.join(root, 'projA');
    const projB = path.join(root, 'projB');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    const policyFile = path.join(root, 'config', 'projects.json');
    const store = new PolicyStore(policyFile);

    // Initial missing state
    const initial = store.readCurrent();
    assert.equal(initial.exists, false);
    assert.equal(initial.revision, null);

    // First write creates file without prior backup
    const policy1 = {
      version: 2,
      grants: [buildPolicyEntry(projA)],
      denies: [],
      communicationGroups: [],
    };
    const w1 = store.writeAtomic(policy1, { expectedRevision: null, reason: 'initial-setup' });
    assert.equal(w1.backup, null);
    assert.ok(w1.revision);

    // Verify file satisfies nlink === 1 and tri-agent-bridge reader
    const stat = fs.lstatSync(policyFile, { bigint: true });
    assert.equal(stat.isSymbolicLink(), false);
    assert.equal(stat.nlink, 1n);
    assert.equal(readProjectPolicy(policyFile).policy.grants.length, 1);

    // Stale expectedRevision must throw REVISION_CONFLICT
    assert.throws(
      () => store.writeAtomic(policy1, { expectedRevision: 'stale-hash', reason: 'should-fail' }),
      (err) => err.code === 'REVISION_CONFLICT' && err.statusCode === 409,
    );

    // Second write must backup policy1 before writing policy2
    const entryA = buildPolicyEntry(projA);
    const entryB = buildPolicyEntry(projB);
    const policy2 = {
      version: 2,
      grants: [entryA, entryB],
      denies: [],
      communicationGroups: [[entryA.path, entryB.path]],
    };
    const w2 = store.writeAtomic(policy2, { expectedRevision: w1.revision, reason: 'add-projB' });
    assert.ok(w2.backup, 'Second write must create a backup of policy1');
    assert.equal(store.listBackups().length, 1);

    // Rollback to backup1 must restore policy1 AND create a backup of policy2 first
    const rolled = store.rollback(w2.backup.id, { expectedRevision: w2.revision });
    assert.equal(rolled.policy.grants.length, 1);
    assert.equal(rolled.policy.communicationGroups.length, 0);
    assert.ok(rolled.backup, 'Rollback must also back up current state before restoring');
    assert.equal(store.listBackups().length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PolicyStore: rejects invalid schema and oversized (>256 KiB) policy before writing', () => {
  const root = makeTempDir();
  try {
    const policyFile = path.join(root, 'projects.json');
    const store = new PolicyStore(policyFile);

    assert.throws(
      () => store.writeAtomic({ version: 2, grants: [], denies: [], communicationMode: 'legacy', communicationGroups: [] }),
      /version 2 uses communication groups/i,
    );
    assert.equal(fs.existsSync(policyFile), false);

    // Oversized policy (> 256 KiB)
    const hugePath = path.join(root, 'x'.repeat(2000));
    const hugeGrants = Array.from({ length: 160 }, (_, i) => ({
      kind: 'project',
      path: `${hugePath}-${i}`,
      identity: '1:2:3',
    }));
    assert.throws(
      () => store.writeAtomic({ version: 2, grants: hugeGrants, denies: [], communicationGroups: [] }),
      /exceeds maximum allowed size/i,
    );
    assert.equal(fs.existsSync(policyFile), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
