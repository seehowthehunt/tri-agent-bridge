import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { directoryBinding } from '../server/project-policy.mjs';
import { createProjectGate } from '../server/project-gate.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-policy-'));
}

function makeV2Policy(policyPath, { grants = [], denies = [], groups = [] }) {
  const doc = {
    version: 2,
    grants: grants.map((p) => ({ kind: 'project', ...directoryBinding(p) })),
    denies: denies.map((p) => ({ kind: 'project', ...directoryBinding(p) })),
    communicationGroups: groups.map((g) => g.map((p) => directoryBinding(p).path)),
  };
  fs.writeFileSync(policyPath, JSON.stringify(doc, null, 2), 'utf8');
}

test('ProjectGate: fails closed when no policy file exists (no silent default open mode)', () => {
  const dir = makeTempDir();
  const gate = createProjectGate({}, { homeDir: dir });
  assert.equal(gate.enabled, true);
  assert.throws(
    () => gate.authorize({ direction: 'to_codex', senderCwd: dir, recipientCwd: dir }),
    /No project policy file found/i,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ProjectGate: fails closed when policy file is corrupted or invalid JSON', () => {
  const dir = makeTempDir();
  const policyPath = path.join(dir, 'projects.json');
  fs.writeFileSync(policyPath, '{ corrupt json', 'utf8');

  const gate = createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath });
  assert.throws(
    () => gate.authorize({ direction: 'to_codex', senderCwd: dir, recipientCwd: dir }),
    /JSON|Unexpected|Project/i,
  );
  assert.deepEqual(Array.from(gate.visible({ direction: 'to_codex', senderCwd: dir, recipientCwds: [dir] })), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ProjectGate: KeeVeeG v2 projects.json enforces directory identity, groups, denies, and rejects drive-root forgery', () => {
  const dir = makeTempDir();
  const projA = path.join(dir, 'projA');
  const projB = path.join(dir, 'projB');
  const projC = path.join(dir, 'projC');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(projC, { recursive: true });

  const policyPath = path.join(dir, 'projects.json');
  makeV2Policy(policyPath, {
    grants: [projA, projB, projC],
    denies: [projC],
    groups: [[projA, projB]],
  });

  const gate = createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath });

  // Same project allowed + recheck succeeds
  const authSame = gate.authorize({ direction: 'to_codex', senderCwd: projA, recipientCwd: projA });
  assert.ok(gate.recheck(authSame));

  // Shared group allowed across all 3 directions
  assert.ok(gate.authorize({ direction: 'to_claude', senderCwd: projA, recipientCwd: projB }));
  assert.ok(gate.authorize({ direction: 'to_antigravity', senderCwd: projB, recipientCwd: projA }));

  // checkSameProject blocks cross-project even within same group (for read_* & handoff)
  assert.throws(() => gate.checkSameProject({ senderCwd: projA, recipientCwd: projB }), /Project mismatch/i);

  // Denied project always blocked
  assert.throws(() => gate.authorize({ direction: 'to_codex', senderCwd: projA, recipientCwd: projC }), /revoked/i);

  // Drive root / parent directory cannot forge same-project access
  const driveRoot = path.parse(projA).root;
  assert.throws(() => gate.authorize({ direction: 'to_codex', senderCwd: driveRoot, recipientCwd: projA }), /not authorized/i);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('ProjectGate: hot-detects newly created default projects.json without restarting MCP or Sidecar', () => {
  const dir = makeTempDir();
  try {
    const projA = path.join(dir, 'projA');
    fs.mkdirSync(projA, { recursive: true });

    // Start gate BEFORE ~/.config/GptClaudeBridge/projects.json exists -> must fail closed
    const gate = createProjectGate({}, { homeDir: dir });
    assert.equal(gate.file, null);
    assert.throws(
      () => gate.authorize({ direction: 'to_codex', senderCwd: projA, recipientCwd: projA }),
      /No project policy file found/i,
    );
    assert.equal(gate.summary().file, null);

    // User creates projects.json via Policy UI while MCP/Sidecar is still running
    const defaultPolicy = path.join(dir, '.config', 'GptClaudeBridge', 'projects.json');
    fs.mkdirSync(path.dirname(defaultPolicy), { recursive: true });
    makeV2Policy(defaultPolicy, { grants: [projA] });

    // Same gate instance immediately detects and enforces the new policy without restart
    assert.equal(gate.file, defaultPolicy);
    assert.equal(gate.summary().grants, 1);
    assert.ok(gate.authorize({ direction: 'to_codex', senderCwd: projA, recipientCwd: projA }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
