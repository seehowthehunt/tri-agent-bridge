import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  claimGrokInboxMessages,
  consumeGrokCallAttestation,
  enqueueGrokInboxMessage,
  getGrokChat,
  inspectGrokStatus,
  listGrokChats,
  recordGrokSessionEvent,
  registerGrokCallAttestation,
  waitGrokInboxMessages,
} from '../server/grok-transport.mjs';
import { handleGrokHookPayload, normalizeGrokBridgeToolName } from '../hooks/attest-grok.mjs';
import { handleGrokStopPayload } from '../hooks/deliver-grok-stop.mjs';
import { createTriBridgeServer, resolveHostRole } from '../server/mcp.mjs';
import { createProjectGate } from '../server/project-gate.mjs';
import { directoryBinding } from '../server/project-policy.mjs';
import { checkGithubUpdate, installGrok } from '../scripts/install.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

async function callMcp(server, method, params = {}) {
  const replies = [];
  server._send = (msg) => replies.push(msg);
  await server.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
  return replies[0];
}

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('grok-transport: session registry, meta.json title enrichment, single-use attestation, and inbox lifecycle', async () => {
  const root = makeTempDir('tri-bridge-grok-unit-');
  const stateDir = path.join(root, 'tri-agent-bridge');
  const grokHome = path.join(root, '.grok');
  const projA = path.join(root, 'projA');
  fs.mkdirSync(projA, { recursive: true });

  const convId = 'fb291141-c728-479c-a91d-e128fe8488a8';
  const metaDir = path.join(grokHome, 'agent-host-daemon', 'sessions', convId);
  fs.mkdirSync(metaDir, { recursive: true });
  fs.writeFileSync(
    path.join(metaDir, 'meta.json'),
    JSON.stringify({
      schemaVersion: 1,
      sessionId: convId,
      title: 'Grok Build Integration Session',
      createdAtMs: Date.now() - 5000,
      updatedAtMs: Date.now(),
      isArchived: false,
    }),
    'utf8',
  );

  try {
    // 1. sessionStart records cwd; subsequent stop without workspace_roots preserves cwd
    recordGrokSessionEvent(
      { conversationId: convId, workspaceRoots: [projA], eventName: 'sessionStart' },
      { stateDir, grokHome },
    );
    recordGrokSessionEvent({ conversationId: convId, eventName: 'stop' }, { stateDir, grokHome });

    const info = getGrokChat(convId, { stateDir, grokHome });
    assert.equal(info.conversation_id, convId);
    assert.equal(info.cwd, projA);
    assert.equal(info.title, 'Grok Build Integration Session');
    assert.equal(info.status, 'idle');

    // 2. Tool name normalization handles raw & prefixed MCP names
    assert.equal(normalizeGrokBridgeToolName('send_to_codex'), 'send_to_codex');
    assert.equal(normalizeGrokBridgeToolName('mcp__tri-agent-bridge__send_to_codex'), 'send_to_codex');
    assert.equal(normalizeGrokBridgeToolName('mcp_tri-agent-bridge_check_grok_inbox'), 'check_grok_inbox');
    assert.equal(normalizeGrokBridgeToolName('tri-agent-bridge:list_antigravity_chats'), 'list_antigravity_chats');
    assert.equal(normalizeGrokBridgeToolName('send_to_codex', 'other-server'), null);

    // 3. Single-use attestation + expiry
    registerGrokCallAttestation(
      { conversationId: convId, workspaceRoots: [projA], toolName: 'send_to_codex', args: { thread_id: 't1', message: 'hi' } },
      { stateDir, grokHome },
    );
    const firstConsume = consumeGrokCallAttestation(
      { toolName: 'send_to_codex', args: { thread_id: 't1', message: 'hi' } },
      { stateDir },
    );
    assert.equal(firstConsume.attested, true);
    assert.equal(firstConsume.conversation_id, convId);
    assert.equal(firstConsume.cwd, projA);

    // Second consume must fail (single-use)
    const secondConsume = consumeGrokCallAttestation(
      { toolName: 'send_to_codex', args: { thread_id: 't1', message: 'hi' } },
      { stateDir },
    );
    assert.equal(secondConsume.attested, false);

    // 4. Inbox enqueue, dedupe, peek, claim, and wait
    const enq1 = enqueueGrokInboxMessage({
      conversationId: convId,
      messageId: 'msg-1',
      fromHost: 'antigravity',
      fromId: 'agy-1',
      fromTrust: 'attested',
      envelope: '<cross-session-message from-kind="antigravity">Hello Grok</cross-session-message>',
      preview: 'Hello Grok',
      stateDir,
    });
    assert.equal(enq1.ok, true);
    assert.equal(enq1.duplicate, false);
    assert.equal(enq1.unread_count, 1);

    const dup = enqueueGrokInboxMessage({
      conversationId: convId,
      messageId: 'msg-1',
      fromHost: 'antigravity',
      envelope: '<cross-session-message from-kind="antigravity">Hello Grok</cross-session-message>',
      stateDir,
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.unread_count, 1);

    const listed = listGrokChats({ stateDir, grokHome });
    assert.equal(listed.chats.length, 1);
    assert.equal(listed.chats[0].unread_count, 1);

    const peeked = claimGrokInboxMessages(convId, { stateDir, peekOnly: true });
    assert.equal(peeked.count, 1);
    assert.equal(peeked.remaining_unread, 1);

    const claimed = claimGrokInboxMessages(convId, { stateDir, deliveredVia: 'check_grok_inbox' });
    assert.equal(claimed.count, 1);
    assert.equal(claimed.remaining_unread, 0);

    // waitGrokInboxMessages wakes promptly when a new message arrives
    setTimeout(() => {
      enqueueGrokInboxMessage({
        conversationId: convId,
        messageId: 'msg-2',
        fromHost: 'codex',
        fromId: 'codex-1',
        fromTrust: 'verified',
        envelope: '<cross-session-message from-kind="codex">Ping from Codex</cross-session-message>',
        preview: 'Ping from Codex',
        stateDir,
      });
    }, 120);

    const waited = await waitGrokInboxMessages(convId, { stateDir, waitMs: 2500, pollIntervalMs: 50 });
    assert.equal(waited.count, 1);
    assert.equal(waited.timed_out, false);
    assert.equal(waited.messages[0].id, 'msg-2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Grok hooks CLI: attest-grok.mjs returns neutral {} and deliver-grok-stop.mjs delivers followup_message with loop guard', async () => {
  const root = makeTempDir('tri-bridge-grok-hooks-');
  const stateDir = path.join(root, 'tri-agent-bridge');
  const projA = path.join(root, 'projA');
  fs.mkdirSync(projA, { recursive: true });
  const convId = '11111111-2222-3333-4444-555555555555';

  try {
    // 1. Run attest-grok.mjs as real child process for beforeMCPExecution
    const attestScript = path.join(REPO_ROOT, 'hooks', 'attest-grok.mjs');
    const attestPayload = JSON.stringify({
      hook_event_name: 'beforeMCPExecution',
      conversation_id: convId,
      workspace_roots: [projA],
      tool_name: 'mcp__tri-agent-bridge__send_to_antigravity',
      tool_input: JSON.stringify({ conversation_id: 'agy-1', message: 'hello' }),
    });
    const res1 = spawnSync(process.execPath, [attestScript, '--state-dir', stateDir, '--event', 'beforeMCPExecution'], {
      input: attestPayload,
      encoding: 'utf8',
    });
    assert.equal(res1.status, 0);
    assert.deepEqual(JSON.parse(res1.stdout.trim()), {});

    const consumed = consumeGrokCallAttestation(
      { toolName: 'send_to_antigravity', args: { conversation_id: 'agy-1', message: 'hello' } },
      { stateDir },
    );
    assert.equal(consumed.attested, true);
    assert.equal(consumed.conversation_id, convId);
    assert.equal(consumed.cwd, projA);

    // 2. Run deliver-grok-stop.mjs with empty inbox -> {}
    const stopScript = path.join(REPO_ROOT, 'hooks', 'deliver-grok-stop.mjs');
    const stopEmpty = spawnSync(process.execPath, [stopScript, '--state-dir', stateDir], {
      input: JSON.stringify({ conversation_id: convId, workspace_roots: [projA], loop_count: 0 }),
      encoding: 'utf8',
    });
    assert.equal(stopEmpty.status, 0);
    assert.deepEqual(JSON.parse(stopEmpty.stdout.trim()), {});

    // 3. Enqueue a message; stop hook with loop_count=3 (at default limit) refuses to loop and keeps message unread
    enqueueGrokInboxMessage({
      conversationId: convId,
      messageId: 'stop-msg-1',
      fromHost: 'codex',
      fromId: 'thread-1',
      fromTrust: 'verified',
      envelope: '<cross-session-message from-kind="codex">Please review PR</cross-session-message>',
      preview: 'Please review PR',
      stateDir,
    });

    const stopCapped = await handleGrokStopPayload(
      { conversation_id: convId, workspace_roots: [projA], loop_count: 3 },
      { stateDir },
    );
    assert.deepEqual(stopCapped, {});

    // 4. Stop hook with loop_count=0 claims message and returns followup_message
    const stopDelivered = spawnSync(process.execPath, [stopScript, '--state-dir', stateDir], {
      input: JSON.stringify({ conversation_id: convId, workspace_roots: [projA], loop_count: 0 }),
      encoding: 'utf8',
    });
    assert.equal(stopDelivered.status, 0);
    const out = JSON.parse(stopDelivered.stdout.trim());
    assert.match(out.followup_message, /Please review PR/);
    assert.match(out.followup_message, /<cross-session-message from-kind="codex">/);

    // 5. Subsequent stop hook sees empty inbox -> {}
    const stopAfter = await handleGrokStopPayload({ conversation_id: convId, loop_count: 1 }, { stateDir });
    assert.deepEqual(stopAfter, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MCP server Grok integration: 3-way Antigravity <-> Codex <-> Grok policy enforcement and inbox tools', async () => {
  assert.equal(resolveHostRole({ argv: ['node', 'mcp.mjs', '--host', 'grok'], env: {} }), 'grok');

  const root = makeTempDir('tri-bridge-grok-mcp-');
  const stateDir = path.join(root, 'tri-agent-bridge');
  const projA = path.join(root, 'projA');
  const projB = path.join(root, 'projB');
  const projC = path.join(root, 'projC');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(projC, { recursive: true });

  const policyPath = path.join(root, 'projects.json');
  fs.writeFileSync(
    policyPath,
    JSON.stringify({
      version: 2,
      grants: [
        { kind: 'project', ...directoryBinding(projA) },
        { kind: 'project', ...directoryBinding(projB) },
        { kind: 'project', ...directoryBinding(projC) },
      ],
      denies: [],
      communicationGroups: [[projA, projB]], // projA <-> projB allowed; projC isolated
    }),
    'utf8',
  );

  const grokConvA = 'aaaaaaaa-1111-2222-3333-444444444444';
  const grokConvC = 'cccccccc-1111-2222-3333-444444444444';

  try {
    // Register two Grok sessions via hook handler
    await handleGrokHookPayload(
      { hook_event_name: 'sessionStart', conversation_id: grokConvA, workspace_roots: [projA] },
      { stateDir },
    );
    await handleGrokHookPayload(
      { hook_event_name: 'sessionStart', conversation_id: grokConvC, workspace_roots: [projC] },
      { stateDir },
    );

    // 1. Antigravity (projB) discovers Grok sessions: sees projA (same group), hides projC
    const { server: agyServer } = createTriBridgeServer({
      hostRole: 'antigravity',
      env: {},
      homeDir: root,
      stateDir,
      policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
      consumeAntigravityCallAttestation: async () => ({
        ok: true,
        attested: true,
        conversation_id: 'agy-projB',
        cwd: projB,
      }),
      inspectCodexStatus: async () => ({ desktop_pipe_ready: true, live_desktop_hosts: 1 }),
      pingAntigravityInbox: async () => ({ available: true, agentapi_ready: true }),
      discoverClaudeSessions: () => [],
    });

    const listResp = await callMcp(agyServer, 'tools/call', { name: 'list_grok_chats', arguments: {} });
    assert.equal(listResp.result.isError, false);
    assert.equal(listResp.result.structuredContent.count, 1);
    assert.equal(listResp.result.structuredContent.hidden_by_policy, 1);
    assert.equal(listResp.result.structuredContent.chats[0].conversation_id, grokConvA);

    // Antigravity -> Grok (projA): allowed and queued
    const sendOk = await callMcp(agyServer, 'tools/call', {
      name: 'send_to_grok',
      arguments: { conversation_id: grokConvA, message: 'Hello from Antigravity', message_id: 'agy-to-grok-1', reply_expected: 'receipt' },
    });
    assert.equal(sendOk.result.isError, false);
    assert.equal(sendOk.result.structuredContent.status, 'queued');
    assert.equal(sendOk.result.structuredContent.unread_count, 1);

    // Antigravity -> Grok (projC): refused by projects.json
    const sendBlocked = await callMcp(agyServer, 'tools/call', {
      name: 'send_to_grok',
      arguments: { conversation_id: grokConvC, message: 'Should be blocked' },
    });
    assert.equal(sendBlocked.result.isError, true);

    // Antigravity calling check_grok_inbox must be refused
    const wrongHostInbox = await callMcp(agyServer, 'tools/call', { name: 'check_grok_inbox', arguments: {} });
    assert.equal(wrongHostInbox.result.isError, true);

    // 2. Grok host (--host grok): fails closed without attestation, succeeds with beforeMCPExecution attestation
    const sentToCodex = [];
    const { server: grokServer } = createTriBridgeServer({
      hostRole: 'grok',
      env: {},
      homeDir: root,
      stateDir,
      policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
      resolveCodexThreadCwd: async (tid) => (tid === 'codex-B' ? projB : projC),
      sendToCodexChat: async (args) => {
        args.beforeWrite?.();
        sentToCodex.push(args);
        return { ok: true, transport: 'desktop_pipe', thread_id: args.threadId };
      },
      inspectCodexStatus: async () => ({ desktop_pipe_ready: true, live_desktop_hosts: 1 }),
      pingAntigravityInbox: async () => ({ available: true, agentapi_ready: true }),
      discoverClaudeSessions: () => [],
    });

    // Without attestation -> fails closed!
    const unattested = await callMcp(grokServer, 'tools/call', { name: 'check_grok_inbox', arguments: {} });
    assert.equal(unattested.result.isError, true);
    assert.match(unattested.result.content[0].text, /could not be attested/i);

    // Attest check_grok_inbox -> succeeds and claims Antigravity's message
    await handleGrokHookPayload(
      {
        hook_event_name: 'beforeMCPExecution',
        conversation_id: grokConvA,
        workspace_roots: [projA],
        tool_name: 'check_grok_inbox',
        tool_input: '{}',
      },
      { stateDir },
    );
    const inboxResp = await callMcp(grokServer, 'tools/call', { name: 'check_grok_inbox', arguments: {} });
    assert.equal(inboxResp.result.isError, false);
    assert.equal(inboxResp.result.structuredContent.count, 1);
    assert.match(inboxResp.result.structuredContent.messages[0].envelope, /Hello from Antigravity/);

    // Attest Grok (projA) -> Codex (projB) send -> succeeds with Grok reply hint in peer envelope
    const sendCodexArgs = { thread_id: 'codex-B', message: 'Reply from Grok', reply_expected: 'receipt' };
    await handleGrokHookPayload(
      {
        hook_event_name: 'beforeMCPExecution',
        conversation_id: grokConvA,
        workspace_roots: [projA],
        tool_name: 'mcp__tri-agent-bridge__send_to_codex',
        tool_input: JSON.stringify(sendCodexArgs),
      },
      { stateDir },
    );
    const grokToCodex = await callMcp(grokServer, 'tools/call', { name: 'send_to_codex', arguments: sendCodexArgs });
    assert.equal(grokToCodex.result.isError, false);
    assert.equal(sentToCodex.length, 1);
    assert.match(sentToCodex[0].text, /from-kind="grok"/);
    assert.match(sentToCodex[0].text, /send_to_grok\(conversation_id="aaaaaaaa-1111-2222-3333-444444444444"/);

    // bridge_doctor includes grok_build status
    const docResp = await callMcp(grokServer, 'tools/call', { name: 'bridge_doctor', arguments: {} });
    assert.equal(docResp.result.isError, false);
    assert.equal(docResp.result.structuredContent.endpoints.grok_build.observed_sessions, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('installGrok: atomically merges ~/.cursor/mcp.json & ~/.cursor/hooks.json while preserving .agent-guard', () => {
  const fakeHome = makeTempDir('tri-bridge-grok-install-');
  const stateDir = path.join(fakeHome, 'tri-agent-bridge');
  const cursorDir = path.join(fakeHome, '.cursor');
  fs.mkdirSync(cursorDir, { recursive: true });

  const existingHooksPath = path.join(cursorDir, 'hooks.json');
  const existingMcpPath = path.join(cursorDir, 'mcp.json');

  // Seed existing .agent-guard hooks and another MCP server
  fs.writeFileSync(
    existingHooksPath,
    JSON.stringify(
      {
        version: 1,
        hooks: {
          beforeShellExecution: [{ command: 'node "C:\\Users\\test\\.agent-guard\\bin\\guard-hook.js" cursor shell' }],
          beforeMCPExecution: [{ command: 'node "C:\\Users\\test\\.agent-guard\\bin\\guard-hook.js" cursor mcp' }],
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(
    existingMcpPath,
    JSON.stringify({ mcpServers: { otherServer: { command: 'npx', args: ['other'] } } }, null, 2),
    'utf8',
  );

  try {
    const res1 = installGrok({ homeDir: fakeHome, stateDir });
    assert.equal(res1.action, 'merged-atomic');
    assert.ok(res1.mcpBackupPath && fs.existsSync(res1.mcpBackupPath));
    assert.ok(res1.hooksBackupPath && fs.existsSync(res1.hooksBackupPath));
    assert.ok(fs.existsSync(res1.skillPath));

    const mcp = JSON.parse(fs.readFileSync(existingMcpPath, 'utf8'));
    assert.equal(mcp.mcpServers.otherServer.command, 'npx');
    assert.ok(mcp.mcpServers['tri-agent-bridge'].args.includes('--host'));
    assert.ok(mcp.mcpServers['tri-agent-bridge'].args.includes('grok'));

    const hooks = JSON.parse(fs.readFileSync(existingHooksPath, 'utf8'));
    assert.equal(hooks.version, 1);
    assert.equal(hooks.hooks.beforeShellExecution.length, 1);
    assert.match(hooks.hooks.beforeShellExecution[0].command, /agent-guard/);
    assert.equal(hooks.hooks.beforeMCPExecution.length, 2);
    assert.match(hooks.hooks.beforeMCPExecution[0].command, /agent-guard/);
    assert.match(hooks.hooks.beforeMCPExecution[1].command, /attest-grok\.mjs/);
    assert.equal(hooks.hooks.sessionStart.length, 1);
    assert.equal(hooks.hooks.sessionEnd.length, 1);
    assert.equal(hooks.hooks.stop.length, 1);
    assert.match(hooks.hooks.stop[0].command, /deliver-grok-stop\.mjs/);

    // Re-running installGrok must be idempotent (no duplicate hook entries)
    installGrok({ homeDir: fakeHome, stateDir });
    const hooks2 = JSON.parse(fs.readFileSync(existingHooksPath, 'utf8'));
    assert.equal(hooks2.hooks.beforeMCPExecution.length, 2);
    assert.equal(hooks2.hooks.stop.length, 1);

    const status = inspectGrokStatus({ stateDir, homeDir: fakeHome });
    assert.equal(status.mcp_configured, true);
    assert.equal(status.mcp_host_ok, true);
    assert.equal(status.hooks_ready, true);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('checkGithubUpdate: compares semver and sanitizes release URL', async () => {
  const res = await checkGithubUpdate({
    currentVersion: '1.2.0',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        tag_name: 'v1.3.0',
        html_url: 'https://github.com/seehowthehunt/tri-agent-bridge/releases/tag/v1.3.0',
        published_at: '2027-01-02T00:00:00Z',
        assets: [{ name: 'tri-agent-bridge-v1.3.0-win64.zip', size: 1234, browser_download_url: 'https://example.invalid/zip' }],
      }),
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.has_update, true);
  assert.equal(res.latest_version, '1.3.0');
  assert.equal(res.release_url, 'https://github.com/seehowthehunt/tri-agent-bridge/releases/tag/v1.3.0');

  const upToDate = await checkGithubUpdate({
    currentVersion: '1.2.0',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        tag_name: 'v1.2.0',
        html_url: 'https://evil.example/phish',
      }),
    }),
  });
  assert.equal(upToDate.ok, true);
  assert.equal(upToDate.has_update, false);
  assert.equal(upToDate.release_url, 'https://github.com/seehowthehunt/tri-agent-bridge/releases');
});
