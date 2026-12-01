import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildPolicyEntry,
  computeConnectivityMatrix,
  diffPolicies,
  inspectPolicy,
  parseProjectPolicy,
  upgradeV1ToV2,
} from '../lib/policy-core.mjs';
import { createProjectGate } from '../../../server/project-gate.mjs';
import { readProjectPolicy } from '../../../server/project-policy.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tbpm-core-'));
}

test('policy-core: generated v2 policy is 100% compatible with tri-agent-bridge project-policy & project-gate', () => {
  const root = makeTempDir();
  try {
    const projA = path.join(root, 'projA');
    const projB = path.join(root, 'projB');
    const projC = path.join(root, 'projC');
    const projDenied = path.join(root, 'projDenied');
    [projA, projB, projC, projDenied].forEach((d) => fs.mkdirSync(d, { recursive: true }));

    // Initialize a real Git repo in projA to verify repositoryBinding parity
    execFileSync('git', ['init', '-q'], { cwd: projA, windowsHide: true });

    const grantA = buildPolicyEntry(projA, { kind: 'project' });
    const grantB = buildPolicyEntry(projB, { kind: 'project', standalone: false });
    const grantC = buildPolicyEntry(projC, { kind: 'project' });
    const denyD = buildPolicyEntry(projDenied, { kind: 'project' });

    assert.ok(grantA.repository, 'Git repository binding should be detected for projA');
    assert.equal(grantB.standalone, false);
    assert.equal(grantA.standalone, undefined);

    const policy = {
      version: 2,
      grants: [grantA, grantB, grantC, buildPolicyEntry(projDenied, { kind: 'project' })],
      denies: [denyD],
      communicationGroups: [[grantA.path, grantB.path]],
    };

    const policyFile = path.join(root, 'projects.json');
    fs.writeFileSync(policyFile, `${JSON.stringify(policy, null, 2)}\n`, 'utf8');

    // 1. tri-agent-bridge's exact reader must accept it
    const loadedByBridge = readProjectPolicy(policyFile);
    assert.equal(loadedByBridge.policy.version, 2);
    assert.equal(loadedByBridge.policy.grants.length, 4);

    // 2. tri-agent-bridge's exact ProjectGate must enforce grants, groups, and denies identically
    const gate = createProjectGate({ TRI_BRIDGE_PROJECT_POLICY: policyFile });
    assert.ok(gate.authorize({ direction: 'to_codex', senderCwd: projA, recipientCwd: projA }));
    assert.ok(gate.authorize({ direction: 'to_claude', senderCwd: projA, recipientCwd: projB }));
    assert.ok(gate.authorize({ direction: 'to_antigravity', senderCwd: projB, recipientCwd: projA }));
    assert.throws(() => gate.authorize({ direction: 'to_codex', senderCwd: projA, recipientCwd: projC }), /Project mismatch/i);
    assert.throws(() => gate.authorize({ direction: 'to_codex', senderCwd: projA, recipientCwd: projDenied }), /revoked/i);

    // 3. UI Connectivity Matrix must agree with tri-agent-bridge gate on every pair
    const inspected = inspectPolicy(policy);
    assert.equal(inspected.summary.activeCrossProjectPairs, 1);
    assert.equal(inspected.summary.deniedGrants, 1);
    const matrix = inspected.matrix;
    const idxOf = (p) => matrix.nodes.findIndex((n) => n.path.toLowerCase() === fs.realpathSync.native(p).toLowerCase());
    assert.equal(matrix.cells[idxOf(projA)][idxOf(projA)].level, 'self');
    assert.equal(matrix.cells[idxOf(projA)][idxOf(projB)].level, 'group');
    assert.equal(matrix.cells[idxOf(projA)][idxOf(projB)].sameProjectAllowed, false);
    assert.equal(matrix.cells[idxOf(projA)][idxOf(projC)].level, 'isolated');
    assert.equal(matrix.cells[idxOf(projA)][idxOf(projDenied)].level, 'denied');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('policy-core: detects NTFS identity drift, upgrades v1->v2, and computes connectivity delta diff', () => {
  const root = makeTempDir();
  try {
    const projA = path.join(root, 'a');
    const projB = path.join(root, 'b');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    const entryA = buildPolicyEntry(projA);
    const entryB = buildPolicyEntry(projB);

    // Simulate identity drift
    const drifted = {
      version: 2,
      grants: [{ ...entryA, identity: '999:999:999' }, entryB],
      denies: [],
      communicationGroups: [[entryA.path, entryB.path]],
    };
    const inspected = inspectPolicy(drifted);
    assert.equal(inspected.grants[0].status, 'drifted');
    assert.equal(inspected.summary.driftedGrants, 1);
    assert.equal(inspected.summary.activeCrossProjectPairs, 0);

    // Diff from isolated -> grouped
    const before = { version: 2, grants: [entryA, entryB], denies: [], communicationGroups: [] };
    const after = { version: 2, grants: [entryA, entryB], denies: [], communicationGroups: [[entryA.path, entryB.path]] };
    const diff = diffPolicies(before, after);
    assert.equal(diff.hasChanges, true);
    assert.equal(diff.connectivityDelta.newlyConnected.length, 1);
    assert.equal(diff.connectivityDelta.newlyDisconnected.length, 0);

    // Upgrade v1 -> v2
    const v1 = {
      version: 1,
      communicationMode: 'legacy',
      communicationPairs: [[entryA.path, entryB.path]],
      grants: [entryA, entryB],
      denies: [],
    };
    const upgraded = upgradeV1ToV2(v1);
    assert.equal(upgraded.version, 2);
    assert.equal(upgraded.communicationMode, undefined);
    assert.equal(upgraded.communicationPairs, undefined);
    assert.deepEqual(upgraded.communicationGroups, [[entryA.path, entryB.path]]);
    assert.ok(parseProjectPolicy(upgraded));
    const mat = computeConnectivityMatrix(upgraded);
    assert.equal(mat.activeCrossProjectPairs, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
