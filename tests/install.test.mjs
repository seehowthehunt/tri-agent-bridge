import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BRIDGE_MESSAGING_ALLOW_RULES,
  installAntigravity,
  installClaude,
  installCodex,
  setProjectBridgeMessagingAllowance,
  upsertCodexTomlBlock,
} from '../scripts/install.mjs';
import { directoryBinding } from '../server/project-policy.mjs';

test('install.mjs: atomic merges, TOML subtable cleanup, Antigravity backup, and standalone runtime staging', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-install-'));
  try {
    // 1. TOML upsert cleans up both base table and `.env` subtable without inline conflict
    const priorToml = [
      '[mcp_servers.other]',
      'command = "foo"',
      '',
      '[mcp_servers.tri-agent-bridge]',
      'command = "old"',
      '',
      '[mcp_servers.tri-agent-bridge.env]',
      'OLD_VAR = "1"',
      '',
      '[mcp_servers.keeveeg-bridge]',
      'command = "keep"',
    ].join('\n');

    const replaced = upsertCodexTomlBlock(priorToml, '[mcp_servers.tri-agent-bridge]\ncommand = "new"');
    assert.match(replaced, /\[mcp_servers\.other\]/);
    assert.match(replaced, /\[mcp_servers\.keeveeg-bridge\]/);
    assert.doesNotMatch(replaced, /OLD_VAR/);
    assert.equal(replaced.match(/\[mcp_servers\.tri-agent-bridge\]/g).length, 1);

    // 2. Standalone installCodex stages runtime automatically and NEVER leaks process.env.CODEX_HOME when homeDir is passed (R3)
    const sentinelCodexHome = path.join(fakeHome, 'do-not-touch-codex-home');
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = sentinelCodexHome;
    let codexRes;
    try {
      codexRes = installCodex({ homeDir: fakeHome, stateDir: path.join(fakeHome, 'state') });
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
    assert.equal(codexRes.action, 'merged-atomic');
    assert.equal(fs.existsSync(sentinelCodexHome), false);
    assert.equal(path.dirname(codexRes.configToml), path.join(fakeHome, '.codex'));
    assert.ok(fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'tri-agent-bridge', 'server', 'mcp.mjs')));
    assert.match(fs.readFileSync(codexRes.configToml, 'utf8'), /--host", "codex"/);

    // 3. installClaude preserves unrelated keys in ~/.claude.json atomically with .bak
    const claudeJson = path.join(fakeHome, '.claude.json');
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({ userPreference: 'keep-me', mcpServers: { existing: { command: 'x' } } }, null, 2),
      'utf8',
    );
    const claudeRes = installClaude({ homeDir: fakeHome, stateDir: path.join(fakeHome, 'state') });
    assert.equal(claudeRes.action, 'merged-atomic');
    assert.ok(claudeRes.backupPath && fs.existsSync(claudeRes.backupPath));
    const parsedClaude = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    assert.equal(parsedClaude.userPreference, 'keep-me');
    assert.equal(parsedClaude.mcpServers.existing.command, 'x');
    assert.ok(parsedClaude.mcpServers['tri-agent-bridge'].args.includes('--host'));

    // 4. installAntigravity creates backup of existing plugin & sidecar and installs hooks.json + hooks/attest-call.mjs
    const agy1 = installAntigravity({ homeDir: fakeHome, stateDir: path.join(fakeHome, 'state') });
    assert.equal(agy1.action, 'installed');
    const hooksPath = path.join(agy1.pluginDir, 'hooks.json');
    assert.ok(fs.existsSync(hooksPath));
    assert.ok(fs.existsSync(path.join(agy1.pluginDir, 'hooks', 'attest-call.mjs')));
    const hooksCfg = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    const hookCmd = hooksCfg['tri-agent-bridge-attest'].PreToolUse[0].hooks[0].command;
    const expectedHookAbs = path.resolve(agy1.pluginDir, 'hooks', 'attest-call.mjs');
    // Q2: Must use absolute plugin path, NEVER relative `./hooks/attest-call.mjs`
    assert.ok(hookCmd.includes(expectedHookAbs));
    assert.equal(hookCmd.includes('./hooks/'), false);
    assert.match(hookCmd, /--state-dir/);
    const agy2 = installAntigravity({ homeDir: fakeHome, stateDir: path.join(fakeHome, 'state') });
    assert.ok(agy2.pluginBackup && fs.existsSync(agy2.pluginBackup));
    assert.notEqual(path.dirname(agy2.pluginBackup), path.dirname(agy2.pluginDir));
    assert.ok(agy2.sidecarBackup && fs.existsSync(agy2.sidecarBackup));

    // 5. Automation #3: Opt-in per-authorized-project Claude messaging allowlist (.claude/settings.local.json)
    const projAuth = path.join(fakeHome, 'proj-auth');
    const projUnauth = path.join(fakeHome, 'proj-unauth');
    fs.mkdirSync(projAuth, { recursive: true });
    fs.mkdirSync(projUnauth, { recursive: true });
    const policyFile = path.join(fakeHome, 'projects.json');
    fs.writeFileSync(
      policyFile,
      JSON.stringify({
        version: 2,
        grants: [{ kind: 'project', ...directoryBinding(projAuth) }],
        denies: [],
        communicationGroups: [],
      }),
      'utf8',
    );

    // 5a. Unauthorized project is REFUSED
    const testStateDir = path.join(fakeHome, 'tri-agent-bridge');
    assert.throws(
      () => setProjectBridgeMessagingAllowance({ projectDir: projUnauth, allow: true, policyFile, stateDir: testStateDir }),
      /not authorized|not granted|outside authorized/i,
    );

    // 5b. Authorized project preserves existing user allow rules (including a pre-existing bridge_status rule!) and writes ONLY pure messaging/listing tools
    const localSettings = path.join(projAuth, '.claude', 'settings.local.json');
    fs.mkdirSync(path.dirname(localSettings), { recursive: true });
    fs.writeFileSync(
      localSettings,
      JSON.stringify(
        {
          customKey: 42,
          permissions: { allow: ['Bash(npm test)', 'mcp__tri-agent-bridge__bridge_status'], deny: ['Bash(rm -rf *)'] },
        },
        null,
        2,
      ),
      'utf8',
    );
    const allowRes = setProjectBridgeMessagingAllowance({ projectDir: projAuth, allow: true, policyFile, stateDir: testStateDir });
    assert.equal(allowRes.action, 'allowed');
    // Round 5 #3: Backup must live inside bridge stateDir, NEVER cluttering <project>/.claude/
    assert.ok(allowRes.backupPath && allowRes.backupPath.startsWith(testStateDir));
    assert.equal(fs.readdirSync(path.join(projAuth, '.claude')).some((f) => f.endsWith('.bak')), false);
    const afterAllow = JSON.parse(fs.readFileSync(localSettings, 'utf8'));
    assert.equal(afterAllow.customKey, 42);
    assert.ok(afterAllow.permissions.allow.includes('Bash(npm test)'));
    for (const r of BRIDGE_MESSAGING_ALLOW_RULES) {
      assert.ok(afterAllow.permissions.allow.includes(r));
    }
    // Must NEVER include request_card, check_session_ticket, bridge_handoff, or read_*
    assert.equal(afterAllow.permissions.allow.some((r) => /request_card|check_session_ticket|bridge_handoff|read_/.test(r)), false);

    // 5c. Round 5 #3: Revoking removes ONLY rules added by this switch — preserves user's pre-existing `bridge_status` rule!
    const revokeRes = setProjectBridgeMessagingAllowance({ projectDir: projAuth, allow: false, policyFile, stateDir: testStateDir });
    assert.equal(revokeRes.action, 'revoked');
    const afterRevoke = JSON.parse(fs.readFileSync(localSettings, 'utf8'));
    assert.deepEqual(afterRevoke.permissions.allow, ['Bash(npm test)', 'mcp__tri-agent-bridge__bridge_status']);
    assert.equal(afterRevoke.customKey, 42);

    // 5d. Conflicting tool-level ask rule AND server-level deny rule ("mcp__tri-agent-bridge") both refuse without overwriting
    fs.writeFileSync(
      localSettings,
      JSON.stringify({ permissions: { ask: ['mcp__tri-agent-bridge__send_to_claude'] } }, null, 2),
      'utf8',
    );
    assert.throws(
      () => setProjectBridgeMessagingAllowance({ projectDir: projAuth, allow: true, policyFile, stateDir: testStateDir }),
      /conflicts with bridge messaging allowlist/i,
    );
    fs.writeFileSync(
      localSettings,
      JSON.stringify({ permissions: { deny: ['mcp__tri-agent-bridge'] } }, null, 2),
      'utf8',
    );
    assert.throws(
      () => setProjectBridgeMessagingAllowance({ projectDir: projAuth, allow: true, policyFile, stateDir: testStateDir }),
      /conflicts with bridge messaging allowlist/i,
    );
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
