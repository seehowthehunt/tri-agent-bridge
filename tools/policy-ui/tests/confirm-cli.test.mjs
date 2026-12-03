import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseCliArgs, runPolicyCli } from '../bin/cli.mjs';
import { buildPolicyEntry } from '../lib/policy-core.mjs';
import { createProjectGate } from '../../../server/project-gate.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tbpm-cli-'));
}

test('CLI security invariant: strictly refuses --yes / -y / --force bypass flags', () => {
  for (const flag of ['--yes', '-y', '--force', '-f']) {
    assert.throws(
      () => parseCliArgs(['group-add', 'E:\\A', 'E:\\B', flag]),
      /不支持 --yes \/ --force/i,
    );
  }
});

test('CLI native popup gate: Reject leaves projects.json untouched; Approve writes atomically & unlocks tri-agent-bridge', async () => {
  const root = makeTempDir();
  try {
    const projA = path.join(root, 'projA');
    const projB = path.join(root, 'projB');
    const projC = path.join(root, 'projC');
    [projA, projB, projC].forEach((d) => fs.mkdirSync(d, { recursive: true }));

    const policyFile = path.join(root, 'cfg', 'projects.json');
    fs.mkdirSync(path.dirname(policyFile), { recursive: true });
    const initial = {
      version: 2,
      grants: [buildPolicyEntry(projA)],
      denies: [],
      communicationGroups: [],
    };
    const initialRaw = `${JSON.stringify(initial, null, 2)}\n`;
    fs.writeFileSync(policyFile, initialRaw, 'utf8');

    // 1. Read-only status never triggers confirmation popup
    let popupCalled = 0;
    const statusRes = await runPolicyCli(['status', '--policy', policyFile], {
      confirmFn: async () => {
        popupCalled += 1;
        return { approved: false };
      },
    });
    assert.equal(statusRes.exitCode, 0);
    assert.equal(popupCalled, 0);
    assert.equal(statusRes.json.groups.length, 0);

    // 2. Human clicks Reject in popup -> exitCode 2, projects.json byte-for-byte untouched
    let lastDialog = null;
    const rejRes = await runPolicyCli(
      ['group-add', projA, projB, '--from', 'codex', '--reason', '跨仓联调', '--policy', policyFile],
      {
        confirmFn: async (dialog) => {
          lastDialog = dialog;
          return { approved: false, reason: 'rejected' };
        },
      },
    );
    assert.equal(rejRes.exitCode, 2);
    assert.equal(rejRes.json.status, 'rejected');
    assert.equal(rejRes.json.policy_modified, false);
    assert.equal(fs.readFileSync(policyFile, 'utf8'), initialRaw);
    assert.match(lastDialog.details, /新增跨项目互通/);
    assert.match(lastDialog.details, /projA/);
    assert.match(lastDialog.details, /projB/);

    // 3. Human clicks Approve -> backs up old file, writes atomically, tri-agent-bridge immediately allows A <-> B
    const app1 = await runPolicyCli(
      ['group-add', projA, projB, '--from', 'antigravity', '--policy', policyFile],
      { confirmFn: async () => ({ approved: true, reason: 'approved' }) },
    );
    assert.equal(app1.exitCode, 0);
    assert.equal(app1.json.status, 'approved');
    assert.ok(app1.json.backup_id);
    assert.equal(app1.json.groups.length, 1);

    const gate = createProjectGate({ TRI_BRIDGE_PROJECT_POLICY: policyFile });
    assert.ok(gate.authorize({ direction: 'to_codex', senderCwd: projA, recipientCwd: projB }));
    assert.ok(gate.authorize({ direction: 'to_claude', senderCwd: projB, recipientCwd: projA }));

    // 4. Add projC into existing group #1, then remove projB from group #1
    const app2 = await runPolicyCli(
      ['group-add', projC, '--group', '1', '--from', 'claude', '--policy', policyFile],
      { confirmFn: async () => ({ approved: true }) },
    );
    assert.equal(app2.exitCode, 0);
    assert.equal(app2.json.groups[0].members.length, 3);
    assert.ok(gate.authorize({ direction: 'to_antigravity', senderCwd: projA, recipientCwd: projC }));

    const rem = await runPolicyCli(
      ['group-remove', projB, '--group', '1', '--policy', policyFile],
      { confirmFn: async () => ({ approved: true }) },
    );
    assert.equal(rem.exitCode, 0);
    assert.equal(rem.json.groups[0].members.length, 2);
    assert.throws(() => gate.authorize({ direction: 'to_codex', senderCwd: projA, recipientCwd: projB }), /Project mismatch/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI hidden desktop fail-fast: returns exitCode 2 and clear diagnostic without modifying projects.json', async () => {
  const root = makeTempDir();
  try {
    const projA = path.join(root, 'a');
    const projB = path.join(root, 'b');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    const policyFile = path.join(root, 'projects.json');

    const res = await runPolicyCli(['group-add', projA, projB, '--policy', policyFile], {
      confirmFn: async () => ({ approved: false, reason: 'hidden_desktop', desktop: 'exebox-test-123' }),
    });
    assert.equal(res.exitCode, 2);
    assert.equal(res.json.status, 'hidden_desktop');
    assert.equal(res.json.desktop, 'exebox-test-123');
    assert.equal(res.json.policy_modified, false);
    assert.equal(fs.existsSync(policyFile), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
