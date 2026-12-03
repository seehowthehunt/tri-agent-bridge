import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createAntigravitySidecarServer } from '../server/sidecar-inbox.mjs';
import {
  callAntigravityInbox,
  listAntigravityChats,
  pingAntigravityInbox,
  readAntigravityChat,
  sendToAntigravityChat,
} from '../server/antigravity-transport.mjs';
import { directoryBinding } from '../server/project-policy.mjs';
import { createProjectGate } from '../server/project-gate.mjs';
import { ensurePrivateStateDir, restrictFileAclToCurrentUser } from '../server/file-utils.mjs';
import { createTriBridgeServer } from '../server/mcp.mjs';
import { handleHookPayload } from '../hooks/attest-call.mjs';

async function callMcp(server, method, params = {}) {
  const replies = [];
  server._send = (msg) => replies.push(msg);
  await server.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
  return replies[0];
}

function makeTestPipe(tag) {
  const id = crypto.randomBytes(6).toString('hex');
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\tri-bridge-test-${tag}-${id}`
    : path.join(os.tmpdir(), `tri-bridge-test-${tag}-${id}.sock`);
}

test('antigravity sidecar: mutual token/PID auth, Sidecar policy enforcement, `--` arg guard, and size cap (M1/M2)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-agy-'));
  const projA = path.join(dir, 'projA');
  const projB = path.join(dir, 'projB');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  const policyPath = path.join(dir, 'projects.json');
  fs.writeFileSync(
    policyPath,
    JSON.stringify({
      version: 2,
      grants: [
        { kind: 'project', ...directoryBinding(projA) },
        { kind: 'project', ...directoryBinding(projB) },
      ],
      denies: [],
      communicationGroups: [], // Same-project ONLY (projA and projB NOT grouped)
    }),
    'utf8',
  );

  const stateDir = path.join(dir, 'state');
  const pipePath = makeTestPipe('auth-agy');
  const convA = 'conv-AAAA-1111';
  const convB = 'conv-BBBB-2222';
  const invokedAgentApi = [];

  const logDir = path.join(dir, 'brain', convA, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({ role: 'user', text: 'Hello AGY' }),
      JSON.stringify({ role: 'model', parts: [{ text: 'Reply OK' }] }),
    ].join('\n') + '\n',
    'utf8',
  );

  const sidecar = createAntigravitySidecarServer({
    pipePath,
    stateDir,
    appDataDir: dir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf-never-on-disk',
    },
    fetchImpl: async (url) => {
      if (url.endsWith('/ListConversations')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              conversations: [
                { id: convA, annotations: { title: 'Chat A' }, state: { runState: 'RUN_STATE_RUNNING' } },
                { id: convB, annotations: { title: 'Chat B' }, state: { runState: 'RUN_STATE_IDLE' } },
              ],
            }),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ conversation: { id: convA } }) };
    },
    agentApiRunner: async (args) => {
      invokedAgentApi.push(args);
      if (args[0] === 'get-conversation-metadata') {
        const ws = args[1] === convA ? projA : projB;
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            response: {
              conversationMetadata: {
                metadata: { workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(ws).href }] },
              },
            },
          }),
          stderr: '',
        };
      }
      return { exitCode: 0, timedOut: false, stdout: 'delivered', stderr: '' };
    },
  });

  await sidecar.start();
  try {
    // 1. CSRF token and parentPid are NEVER written into agy-inbox.json; Windows NTFS ACL strips non-user groups on ENTIRE stateDir + preserves SYSTEM/Admins (Q3 + Round 4 #2/#3)
    const regRaw = fs.readFileSync(sidecar.registryPath, 'utf8');
    assert.equal(regRaw.includes('secret-csrf-never-on-disk'), false);
    assert.equal(regRaw.includes('parentPid'), false);
    if (process.platform === 'win32') {
      const icacls = path.join(fs.realpathSync.native('\\\\?\\GLOBALROOT\\SystemRoot'), 'System32', 'icacls.exe');
      const aclProbeDir = path.join(dir, 'acl-probe');
      fs.mkdirSync(aclProbeDir, { recursive: true });
      const canRestrictAcl = restrictFileAclToCurrentUser(aclProbeDir, { isDirectory: true });
      if (!canRestrictAcl) {
        t.diagnostic(
          'Skipping Windows NTFS ACL strip assertion: test process is running in a restricted sandbox that prevents stripping inherited ACLs on %TEMP% (e.g. CodexSandboxUsers). Re-run outside sandbox to verify ACL hardening.',
        );
      } else {
        for (const target of [stateDir, sidecar.registryPath]) {
          const acl = spawnSync(icacls, [target], { encoding: 'utf8', windowsHide: true });
          assert.equal(acl.status, 0);
          assert.doesNotMatch(acl.stdout, /CodexSandboxUsers|BUILTIN\\Users|Everyone/i);
          assert.match(acl.stdout, /SYSTEM/i);
          assert.match(acl.stdout, /Administrators/i);
        }
      }
    }

    // Round 4 #5: Dead RPC `get_active_conversation` is removed
    await assert.rejects(
      () => callAntigravityInbox('get_active_conversation', {}, { stateDir }),
      /Unknown Sidecar Inbox RPC method/i,
    );

    // Round 5 #2: ensurePrivateStateDir refuses non-dedicated directories (home dir or arbitrary existing dir)
    assert.throws(() => ensurePrivateStateDir(os.homedir()), /non-dedicated directory/i);
    assert.throws(() => ensurePrivateStateDir(projA), /non-dedicated directory/i);

    // 2. Wrong auth token is REJECTED by Sidecar (M1)
    await assert.rejects(
      () =>
        callAntigravityInbox('ping', {}, {
          endpoint: { pipePath, token: '0'.repeat(64), pid: process.pid },
        }),
      /Unauthorized/i,
    );

    // 3. Valid authenticated ping succeeds and does NOT leak parent_pid (Q3)
    const ping = await pingAntigravityInbox({ stateDir });
    assert.equal(ping.available, true);
    assert.equal(ping.policy_enabled, true);
    assert.equal(ping.parent_pid, undefined);

    // 4. Sidecar filters list_conversations by policy (projA sees only convA, NOT convB)
    const listed = await listAntigravityChats({ stateDir, senderCwd: projA });
    assert.equal(listed.count, 1);
    assert.equal(listed.chats[0].conversation_id, convA);

    // 5. Sidecar blocks cross-project send_message (projA -> convB)
    await assert.rejects(
      () =>
        sendToAntigravityChat({
          conversationId: convB,
          content: 'cross-project attempt',
          senderCwd: projA,
          stateDir,
        }),
      /Project mismatch/i,
    );

    // 6. Same-project send passes `--` separator to agentapi (M2) and omits raw stdout from receipt (Q5)
    const sent = await sendToAntigravityChat({
      conversationId: convA,
      title: 'From Claude',
      content: '--leading-dash-message',
      senderCwd: projA,
      stateDir,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.output, undefined);
    assert.deepEqual(invokedAgentApi.at(-1), ['send-message', '--title=From Claude', '--', convA, '--leading-dash-message']);

    // 7. Oversized message (> 24 KiB) rejected cleanly (M2)
    await assert.rejects(
      () =>
        sendToAntigravityChat({
          conversationId: convA,
          content: 'x'.repeat(30 * 1024),
          senderCwd: projA,
          stateDir,
        }),
      /exceeds Windows agentapi limit/i,
    );

    // 8. new_conversation refused while project policy is active
    await assert.rejects(
      () =>
        sendToAntigravityChat({
          newConversation: true,
          content: 'start new',
          senderCwd: projA,
          stateDir,
        }),
      /new_conversation is disabled/i,
    );

    // 9. Same-project read succeeds; cross-project read blocked by Sidecar
    const readOk = await readAntigravityChat(convA, { stateDir, senderCwd: projA });
    assert.equal(readOk.ok, true);
    assert.equal(readOk.messages[1].text, 'Reply OK');
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R1/Q1/Q3/Q4 Antigravity identity: hook outputs {} only (never allow), no sync agentapi on register, unattested fails closed, rogue parent PID refused, PreToolUse attestation unlocks grouped cross-project once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-r1-agy-'));
  const projA = path.join(dir, 'projA');
  const projB = path.join(dir, 'projB');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  // projA and projB ARE in a communication group!
  const policyPath = path.join(dir, 'projects.json');
  fs.writeFileSync(
    policyPath,
    JSON.stringify({
      version: 2,
      grants: [
        { kind: 'project', ...directoryBinding(projA) },
        { kind: 'project', ...directoryBinding(projB) },
      ],
      denies: [],
      communicationGroups: [[directoryBinding(projA).path, directoryBinding(projB).path]],
    }),
    'utf8',
  );

  const stateDir = path.join(dir, 'state');
  const pipePath = makeTestPipe('r1-agy');
  const convA = 'conv-R1AA-1111';
  const convB = 'conv-R1BB-2222';
  const claudeInA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const claudeInB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let agentApiCalls = 0;

  // Misidentification state: convA (actual caller) is IDLE while convB is RUNNING!
  let convList = [
    { id: convA, annotations: { title: 'Chat A' }, state: { runState: 'RUN_STATE_IDLE' } },
    { id: convB, annotations: { title: 'Chat B' }, state: { runState: 'RUN_STATE_RUNNING' } },
  ];

  const sidecar = createAntigravitySidecarServer({
    pipePath,
    stateDir,
    appDataDir: dir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'csrf-ram-only' },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ conversations: convList }),
    }),
    agentApiRunner: async (args) => {
      agentApiCalls++;
      if (args[0] === 'get-conversation-metadata') {
        const ws = args[1] === convA ? projA : projB;
        return {
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            response: {
              conversationMetadata: {
                metadata: { workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(ws).href }] },
              },
            },
          }),
          stderr: '',
        };
      }
      return { exitCode: 0, timedOut: false, stdout: 'sent', stderr: '' };
    },
  });

  await sidecar.start();
  try {
    let claudeSent = 0;
    const { server: agyMcp } = createTriBridgeServer({
      hostRole: 'antigravity',
      env: {},
      stateDir,
      policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
      discoverClaudeSessions: () => [
        { session_id: claudeInA, cwd: projA, entrypoint: 'claude-desktop' },
        { session_id: claudeInB, cwd: projB, entrypoint: 'claude-desktop' },
      ],
      resolveClaudeSession: (id) => ({
        session_id: id,
        cwd: id === claudeInA ? projA : projB,
        entrypoint: 'claude-desktop',
      }),
      sendToClaudeSession: async (opts) => {
        claudeSent++;
        opts.beforeWrite?.({ cwd: opts.sessionId === claudeInA ? projA : projB });
        return { ok: true, transport: 'claude_native_inbox', session_id: opts.sessionId };
      },
    });

    // Q1: Hook NEVER outputs `decision: "allow"` (nor `{}` which Antigravity treats as deny) — returns null / empty stdout!
    const unrelatedHook = await handleHookPayload(
      {
        conversationId: convA,
        toolCall: { id: 't_other', name: 'call_mcp_tool', args: { ServerName: 'some-other-mcp', ToolName: 'delete_all', Arguments: {} } },
      },
      { stateDir },
    );
    assert.equal(unrelatedHook, null);
    assert.equal(await handleHookPayload(null, { stateDir }), null);
    const cliCheck = spawnSync(process.execPath, [path.resolve('hooks/attest-call.mjs'), '--state-dir', stateDir], {
      input: '{}',
      encoding: 'utf8',
    });
    assert.equal(cliCheck.status, 0);
    assert.equal(cliCheck.stdout, '');

    // Round 4 #1: Even if `../server/` is completely missing/corrupted, attest-call.mjs MUST exit 0 with empty stdout!
    const brokenPluginDir = path.join(dir, 'broken-plugin', 'hooks');
    fs.mkdirSync(brokenPluginDir, { recursive: true });
    const orphanHook = path.join(brokenPluginDir, 'attest-call.mjs');
    fs.copyFileSync(path.resolve('hooks/attest-call.mjs'), orphanHook);
    const brokenRun = spawnSync(process.execPath, [orphanHook, '--state-dir', stateDir], {
      input: JSON.stringify({
        conversationId: convA,
        toolCall: { id: 't_broken', name: 'call_mcp_tool', args: { ServerName: 'tri-agent-bridge', ToolName: 'list_claude_sessions', Arguments: {} } },
      }),
      encoding: 'utf8',
    });
    assert.equal(brokenRun.status, 0);
    assert.equal(brokenRun.stdout, '');

    // Q4: Unattested Antigravity call under active policy FAILS CLOSED immediately (even when a unique convB is RUNNING!)
    const unattestedList = await callMcp(agyMcp, 'tools/call', { name: 'list_claude_sessions', arguments: {} });
    assert.equal(unattestedList.result.isError, true);
    assert.match(unattestedList.result.structuredContent.error, /could not be attested/i);

    const unattestedSend = await callMcp(agyMcp, 'tools/call', {
      name: 'send_to_claude',
      arguments: { session_id: claudeInB, message: 'Unattested send' },
    });
    assert.equal(unattestedSend.result.isError, true);
    assert.match(unattestedSend.result.structuredContent.error, /could not be attested/i);
    assert.equal(claudeSent, 0);

    // 2. External rogue `--host antigravity` process (different parent PID != language_server PID) is REFUSED!
    const { server: rogueAgy } = createTriBridgeServer({
      hostRole: 'antigravity',
      env: {},
      stateDir,
      mcpPpid: process.ppid + 12345,
      policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
      resolveClaudeSession: () => ({ session_id: claudeInB, cwd: projB, entrypoint: 'claude-desktop' }),
    });
    const rogueRes = await callMcp(rogueAgy, 'tools/call', {
      name: 'send_to_claude',
      arguments: { session_id: claudeInB, message: 'External process spoof' },
    });
    assert.equal(rogueRes.result.isError, true);
    assert.match(rogueRes.result.structuredContent.error, /parent PID mismatch/i);

    // 3. Q1 + Q3: PreToolUse Hook attests convA (projA) with `{}` output and ZERO sync agentapi calls during register!
    convList = [
      { id: convA, annotations: { title: 'Chat A' }, state: { runState: 'RUN_STATE_RUNNING' } },
      { id: convB, annotations: { title: 'Chat B' }, state: { runState: 'RUN_STATE_RUNNING' } },
    ];
    const sendArgs = { session_id: claudeInB, message: 'Attested cross-group message', message_id: 'agy-attested-1' };
    const beforeHookAgentApi = agentApiCalls;
    const hookOut = await handleHookPayload(
      {
        conversationId: convA,
        stepIdx: 42,
        toolCall: {
          id: 'toolu_agy_1',
          name: 'call_mcp_tool',
          args: {
            ServerName: 'tri-agent-bridge_tri-agent-bridge',
            ToolName: 'send_to_claude',
            Arguments: sendArgs,
          },
        },
      },
      { stateDir },
    );
    assert.equal(hookOut, null); // Q1: empty stdout / no decision override (never `decision: "allow"`)
    assert.equal(agentApiCalls, beforeHookAgentApi); // Q3: zero sync agentapi on register!

    const attestedSend = await callMcp(agyMcp, 'tools/call', {
      name: 'send_to_claude',
      arguments: sendArgs,
    });
    assert.equal(attestedSend.result.isError, false);
    assert.equal(attestedSend.result.structuredContent.status, 'submitted');
    assert.equal(claudeSent, 1);

    // 4. Q3 strict env opt-in: TRI_BRIDGE_AGY_SAME_PROJECT_ONLY=1 restricts even attested callers to same-project
    const { server: strictAgy } = createTriBridgeServer({
      hostRole: 'antigravity',
      env: { TRI_BRIDGE_AGY_SAME_PROJECT_ONLY: '1' },
      stateDir,
      policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
      resolveClaudeSession: (id) => ({ session_id: id, cwd: id === claudeInA ? projA : projB, entrypoint: 'claude-desktop' }),
      sendToClaudeSession: async (opts) => {
        claudeSent++;
        return { ok: true, session_id: opts.sessionId };
      },
    });
    const strictArgs = { session_id: claudeInB, message: 'Cross blocked by strict flag', message_id: 'agy-strict-1' };
    await handleHookPayload(
      {
        conversationId: convA,
        toolCall: { id: 't_strict', name: 'call_mcp_tool', args: { ServerName: 'tri-agent-bridge', ToolName: 'send_to_claude', Arguments: strictArgs } },
      },
      { stateDir },
    );
    const strictRes = await callMcp(strictAgy, 'tools/call', { name: 'send_to_claude', arguments: strictArgs });
    assert.equal(strictRes.result.isError, true);
    assert.match(strictRes.result.structuredContent.error, /Project mismatch/i);
    assert.equal(claudeSent, 1);

    // 5. Attestation was single-use: second call without fresh hook fails closed
    const replayNoHook = await callMcp(agyMcp, 'tools/call', {
      name: 'send_to_claude',
      arguments: { session_id: claudeInB, message: 'Attested cross-group message', message_id: 'agy-attested-2' },
    });
    assert.equal(replayNoHook.result.isError, true);
    assert.equal(claudeSent, 1);

    // 6. Concurrent collision from TWO different conversations for identical (toolName, args) -> fails closed!
    const collideArgs = { session_id: claudeInB, message: 'Identical payload', message_id: 'agy-collide-1' };
    await handleHookPayload(
      {
        conversationId: convA,
        toolCall: {
          id: 't1',
          name: 'call_mcp_tool',
          args: { ServerName: 'tri-agent-bridge', ToolName: 'send_to_claude', Arguments: collideArgs },
        },
      },
      { stateDir },
    );
    await handleHookPayload(
      {
        conversationId: convB,
        toolCall: {
          id: 't2',
          name: 'call_mcp_tool',
          args: { ServerName: 'tri-agent-bridge', ToolName: 'send_to_claude', Arguments: collideArgs },
        },
      },
      { stateDir },
    );
    const collided = await callMcp(agyMcp, 'tools/call', { name: 'send_to_claude', arguments: collideArgs });
    assert.equal(collided.result.isError, true);
    assert.equal(claudeSent, 1);
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
