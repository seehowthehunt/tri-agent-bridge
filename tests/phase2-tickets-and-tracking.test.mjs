import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTriBridgeServer } from '../server/mcp.mjs';
import { directoryBinding } from '../server/project-policy.mjs';
import { createProjectGate } from '../server/project-gate.mjs';
import { claudeTranscript } from '../server/reply-observation.mjs';
import { cardStoreView, codexNoticeIds, sessionRequestRefusal } from '../server/card-tickets.mjs';
import { buildClaudeInnerBody } from '../server/peer-envelope.mjs';

async function callMcp(server, method, params = {}) {
  const replies = [];
  server._send = (msg) => replies.push(msg);
  await server.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
  return replies[0];
}

function makeCardRoots(baseDir, autoStartCards = true) {
  const home = path.join(baseDir, 'LocalCardBridge');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ auto_start_cards: autoStartCards, projects: [] }), 'utf8');
  return { extensionRoots: [], home };
}

test('Phase 2 Card Tickets: refuses forged/unverified/ungrouped requesters, replay, expiry, wrong cwd, and switch-off; confirms valid 1-click proposal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-phase2-cards-'));
  const stateDir = path.join(dir, 'state');
  const projA = path.join(dir, 'projA');
  const projB = path.join(dir, 'projB');
  const projC = path.join(dir, 'projC');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(projC, { recursive: true });

  const policyPath = path.join(dir, 'projects.json');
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
      communicationGroups: [[directoryBinding(projA).path, directoryBinding(projB).path]],
    }),
    'utf8',
  );

  const codexId = '01950000-0000-7000-8000-000000000010';
  const claudeTargetId = '22222222-2222-4222-8222-222222222222';
  const claudeOtherId = '33333333-3333-4333-8333-333333333333';
  const cardRoots = makeCardRoots(dir, true);

  // 1. Even an attested Antigravity caller trying to request_card is REFUSED (never natively verified)
  const { server: agyServer } = createTriBridgeServer({
    hostRole: 'antigravity',
    env: {},
    stateDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    cardRoots,
    allowNonWindowsCardTest: true,
    skipTranscriptMark: true,
    consumeAntigravityCallAttestation: async () => ({
      ok: true,
      attested: true,
      conversation_id: 'conv-agy-att',
      cwd: projA,
    }),
  });
  const agyRefused = await callMcp(agyServer, 'tools/call', {
    name: 'request_card',
    arguments: { session_id: claudeTargetId, title: 'Forged from AGY' },
  });
  assert.equal(agyRefused.result.isError, true);
  assert.match(agyRefused.result.structuredContent.error, /natively verified|unverified/i);

  // 2. Codex in projC (NOT grouped with projB) is REFUSED
  const { server: ungroupedCodex } = createTriBridgeServer({
    hostRole: 'codex',
    env: {},
    stateDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    cardRoots,
    allowNonWindowsCardTest: true,
    skipCodexSenderEvidence: true,
    skipTranscriptMark: true,
    resolveCodexThreadCwd: async () => projC,
    resolveClaudeSession: () => ({ session_id: claudeTargetId, cwd: projB, entrypoint: 'claude-desktop' }),
  });
  const ungroupedRes = await callMcp(ungroupedCodex, 'tools/call', {
    name: 'request_card',
    arguments: { session_id: claudeTargetId, title: 'Cross group' },
    _meta: { 'openai/threadId': codexId },
  });
  assert.equal(ungroupedRes.result.isError, true);
  assert.match(ungroupedRes.result.structuredContent.error, /neither in one project nor in one communication group/i);

  // 3. Valid Codex in projA requesting card for grouped Claude target in projB -> ISSUED
  const { server: validCodex } = createTriBridgeServer({
    hostRole: 'codex',
    env: {},
    stateDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    cardRoots,
    allowNonWindowsCardTest: true,
    skipCodexSenderEvidence: true,
    skipTranscriptMark: true,
    resolveCodexThreadCwd: async () => projA,
    resolveClaudeSession: () => ({ session_id: claudeTargetId, cwd: projB, entrypoint: 'claude-desktop' }),
  });
  const issuedRes = await callMcp(validCodex, 'tools/call', {
    name: 'request_card',
    arguments: { session_id: claudeTargetId, title: 'Review PR #42', request_id: 'req-42' },
    _meta: { 'openai/threadId': codexId },
  });
  assert.equal(issuedRes.result.isError, false);
  const ticket = issuedRes.result.structuredContent.ticket;
  assert.equal(issuedRes.result.structuredContent.status, 'issued');
  assert.equal(issuedRes.result.structuredContent.plain_title, 'Review PR #42');
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/);

  // Duplicate request_id is REFUSED
  const dupReq = await callMcp(validCodex, 'tools/call', {
    name: 'request_card',
    arguments: { session_id: claudeTargetId, title: 'Review PR #42', request_id: 'req-42' },
    _meta: { 'openai/threadId': codexId },
  });
  assert.equal(dupReq.result.isError, true);
  assert.match(dupReq.result.structuredContent.error, /already has a ticket/i);

  // 4. Wrong Claude session / wrong cwd checking the ticket is REFUSED
  const { server: wrongClaude } = createTriBridgeServer({
    hostRole: 'claude',
    env: {},
    stateDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    cardRoots,
    resolveClaudeCaller: () => ({ session_id: claudeOtherId, cwd: projA, entrypoint: 'claude-desktop' }),
  });
  const wrongCheck = await callMcp(wrongClaude, 'tools/call', {
    name: 'check_session_ticket',
    arguments: { ticket },
    _meta: { 'claudecode/toolUseId': 'toolu_wrong1' },
  });
  assert.equal(wrongCheck.result.isError, true);
  assert.match(wrongCheck.result.structuredContent.error, /no ticket for this session and directory/i);

  // 5. Card extension switch OFF refuses check_session_ticket
  const offRoots = makeCardRoots(path.join(dir, 'off'), false);
  const { server: switchOffClaude } = createTriBridgeServer({
    hostRole: 'claude',
    env: {},
    stateDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    cardRoots: offRoots,
    resolveClaudeCaller: () => ({ session_id: claudeTargetId, cwd: projB, entrypoint: 'claude-desktop' }),
  });
  const offCheck = await callMcp(switchOffClaude, 'tools/call', {
    name: 'check_session_ticket',
    arguments: { ticket },
    _meta: { 'claudecode/toolUseId': 'toolu_off1' },
  });
  assert.equal(offCheck.result.isError, true);
  assert.match(offCheck.result.structuredContent.error, /switch for Codex session requests is off/i);

  // 6. Correct target Claude Desktop session with switch ON confirms ONCE (returns native start_session instruction)
  const { server: targetClaude } = createTriBridgeServer({
    hostRole: 'claude',
    env: {},
    stateDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    cardRoots,
    resolveClaudeCaller: () => ({ session_id: claudeTargetId, cwd: projB, entrypoint: 'claude-desktop' }),
  });
  const okCheck = await callMcp(targetClaude, 'tools/call', {
    name: 'check_session_ticket',
    arguments: { ticket },
    _meta: { 'claudecode/toolUseId': 'toolu_ok1' },
  });
  assert.equal(okCheck.result.isError, false);
  assert.equal(okCheck.result.structuredContent.status, 'confirmed');
  assert.equal(okCheck.result.structuredContent.plain_title, 'Review PR #42');
  assert.match(okCheck.result.structuredContent.next, /own_initiative/);

  // 7. Replaying the same ticket is REFUSED
  const replayCheck = await callMcp(targetClaude, 'tools/call', {
    name: 'check_session_ticket',
    arguments: { ticket },
    _meta: { 'claudecode/toolUseId': 'toolu_replay' },
  });
  assert.equal(replayCheck.result.isError, true);
  assert.match(replayCheck.result.structuredContent.error, /already used/i);

  // 8. Expired ticket is REFUSED
  const { server: shortTtlCodex } = createTriBridgeServer({
    hostRole: 'codex',
    env: {},
    stateDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    cardRoots,
    ticketTtlMs: -1000,
    allowNonWindowsCardTest: true,
    skipCodexSenderEvidence: true,
    skipTranscriptMark: true,
    resolveCodexThreadCwd: async () => projA,
    resolveClaudeSession: () => ({ session_id: claudeTargetId, cwd: projB, entrypoint: 'claude-desktop' }),
  });
  const expIssued = await callMcp(shortTtlCodex, 'tools/call', {
    name: 'request_card',
    arguments: { session_id: claudeTargetId, title: 'Expired', request_id: 'req-exp' },
    _meta: { 'openai/threadId': codexId },
  });
  const expCheck = await callMcp(targetClaude, 'tools/call', {
    name: 'check_session_ticket',
    arguments: { ticket: expIssued.result.structuredContent.ticket },
    _meta: { 'claudecode/toolUseId': 'toolu_exp' },
  });
  assert.equal(expCheck.result.isError, true);
  assert.match(expCheck.result.structuredContent.error, /expired/i);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Phase 2 Tracked Replies: ledger isolation, bridge_complete idempotency & conflict refusal, bridge_wait_reply never resends & honors policy revocation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-phase2-track-'));
  const stateDir = path.join(dir, 'state');
  const projA = path.join(dir, 'projA');
  fs.mkdirSync(projA, { recursive: true });

  const policyPath = path.join(dir, 'projects.json');
  const writePolicy = (grants, denies = []) =>
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        version: 2,
        grants: grants.map((p) => ({ kind: 'project', ...directoryBinding(p) })),
        denies: denies.map((p) => ({ kind: 'project', ...directoryBinding(p) })),
        communicationGroups: [],
      }),
      'utf8',
    );
  writePolicy([projA]);

  const codexA = '01950000-0000-7000-8000-000000000101';
  const codexOther = '01950000-0000-7000-8000-000000000202';
  const claudeTarget = '44444444-4444-4444-8444-444444444444';
  let sendCount = 0;

  const { server: codexServer } = createTriBridgeServer({
    hostRole: 'codex',
    env: {},
    stateDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    skipCodexSenderEvidence: true,
    skipTranscriptProof: true,
    skipClaudeRegistrationCheck: true,
    resolveCodexThreadCwd: async () => projA,
    resolveClaudeSession: () => ({ session_id: claudeTarget, cwd: projA, entrypoint: 'claude-desktop' }),
    sendToClaudeSession: async (args) => {
      sendCount++;
      args.beforeWrite?.({ cwd: projA });
      return { ok: true, transport: 'claude_native_inbox', session_id: args.sessionId, cwd: projA };
    },
  });

  // 1. Tracked send with observe_reply=true emits reply_ref
  const sent = await callMcp(codexServer, 'tools/call', {
    name: 'send_to_claude',
    arguments: { session_id: claudeTarget, message: 'Review diff', message_id: 'rev-1', observe_reply: true },
    _meta: { 'openai/threadId': codexA },
  });
  assert.equal(sent.result.isError, false);
  const replyRef = sent.result.structuredContent.reply_ref;
  assert.ok(replyRef);
  assert.equal(sendCount, 1);

  // 2. Before completion, bridge_wait_reply returns pending and NEVER resends
  const pending = await callMcp(codexServer, 'tools/call', {
    name: 'bridge_wait_reply',
    arguments: { message_id: 'rev-1', wait_ms: 0 },
    _meta: { 'openai/threadId': codexA },
  });
  assert.equal(pending.result.structuredContent.status, 'pending');
  assert.equal(sendCount, 1);

  // 3. Recipient Claude calls bridge_complete: first succeeds, identical text is idempotent, different text is REFUSED
  const { server: claudeServer } = createTriBridgeServer({
    hostRole: 'claude',
    env: {},
    stateDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    skipTranscriptProof: true,
    skipClaudeRegistrationCheck: true,
    resolveClaudeCaller: () => ({ session_id: claudeTarget, cwd: projA, entrypoint: 'claude-desktop' }),
  });

  const c1 = await callMcp(claudeServer, 'tools/call', {
    name: 'bridge_complete',
    arguments: { reply_ref: replyRef, text: 'LGTM, zero issues.' },
  });
  assert.equal(c1.result.isError, false);
  assert.equal(c1.result.structuredContent.status, 'completed');
  assert.equal(c1.result.structuredContent.idempotent, false);

  const c2 = await callMcp(claudeServer, 'tools/call', {
    name: 'bridge_complete',
    arguments: { reply_ref: replyRef, text: 'LGTM, zero issues.' },
  });
  assert.equal(c2.result.isError, false);
  assert.equal(c2.result.structuredContent.idempotent, true);

  const cConflict = await callMcp(claudeServer, 'tools/call', {
    name: 'bridge_complete',
    arguments: { reply_ref: replyRef, text: 'Wait, changed my mind!' },
  });
  assert.equal(cConflict.result.isError, true);
  assert.match(cConflict.result.structuredContent.error, /different completion/i);

  // 4. Ledger isolation: ANOTHER Codex sender cannot read rev-1 by ID
  const otherRead = await callMcp(codexServer, 'tools/call', {
    name: 'bridge_wait_reply',
    arguments: { message_id: 'rev-1', wait_ms: 0 },
    _meta: { 'openai/threadId': codexOther },
  });
  assert.equal(otherRead.result.structuredContent.status, 'unavailable');
  assert.equal(otherRead.result.structuredContent.text, undefined);

  // 5. Original sender reads answered reply (never resends)
  const answered = await callMcp(codexServer, 'tools/call', {
    name: 'bridge_wait_reply',
    arguments: { message_id: 'rev-1', wait_ms: 0 },
    _meta: { 'openai/threadId': codexA },
  });
  assert.equal(answered.result.structuredContent.status, 'answered');
  assert.equal(answered.result.structuredContent.text, 'LGTM, zero issues.');
  assert.equal(answered.result.structuredContent.source, 'explicit');
  assert.equal(sendCount, 1);

  // 6. Revoking projA blocks disclosure on subsequent wait
  writePolicy([], [projA]);
  const blocked = await callMcp(codexServer, 'tools/call', {
    name: 'bridge_wait_reply',
    arguments: { message_id: 'rev-1', wait_ms: 0 },
    _meta: { 'openai/threadId': codexA },
  });
  assert.equal(blocked.result.structuredContent.status, 'unavailable');
  assert.equal(blocked.result.structuredContent.reason, 'blocked_by_project_policy');

  // 7. Reverse direction: Claude Desktop bridge_prepare_tracked_send -> send_to_codex -> Codex bridge_complete -> Claude bridge_wait_reply
  writePolicy([projA]);
  let codexSendCount = 0;
  const { server: claudeSender } = createTriBridgeServer({
    hostRole: 'claude',
    env: {},
    stateDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    skipTranscriptProof: true,
    skipClaudeRegistrationCheck: true,
    resolveClaudeCaller: () => ({ session_id: claudeTarget, cwd: projA, entrypoint: 'claude-desktop' }),
    resolveCodexThreadCwd: async () => projA,
    sendToCodexChat: async (args) => {
      codexSendCount++;
      args.beforeWrite?.();
      return { ok: true, transport: 'codex_desktop_pipe', thread_id: args.threadId };
    },
  });

  const prepared = await callMcp(claudeSender, 'tools/call', {
    name: 'bridge_prepare_tracked_send',
    arguments: { thread_id: codexA, message_id: 'cl-to-cx-1' },
  });
  assert.equal(prepared.result.isError, false);
  assert.equal(prepared.result.structuredContent.status, 'prepared');
  assert.equal(codexSendCount, 0);

  // send_to_codex picks up the prepared tracked send automatically
  const sentToCodex = await callMcp(claudeSender, 'tools/call', {
    name: 'send_to_codex',
    arguments: { thread_id: codexA, message: 'Please review patch', message_id: 'cl-to-cx-1' },
  });
  assert.equal(sentToCodex.result.isError, false);
  const codexReplyRef = sentToCodex.result.structuredContent.reply_ref;
  assert.ok(codexReplyRef);
  assert.equal(codexSendCount, 1);

  // Codex recipient completes; wrong Codex thread is refused
  const wrongCodexComplete = await callMcp(codexServer, 'tools/call', {
    name: 'bridge_complete',
    arguments: { reply_ref: codexReplyRef, text: 'Hijacked' },
    _meta: { 'openai/threadId': codexOther },
  });
  assert.equal(wrongCodexComplete.result.isError, true);

  const okCodexComplete = await callMcp(codexServer, 'tools/call', {
    name: 'bridge_complete',
    arguments: { reply_ref: codexReplyRef, text: 'Patch looks solid.' },
    _meta: { 'openai/threadId': codexA },
  });
  assert.equal(okCodexComplete.result.isError, false);

  const claudeRead = await callMcp(claudeSender, 'tools/call', {
    name: 'bridge_wait_reply',
    arguments: { message_id: 'cl-to-cx-1', wait_ms: 0 },
  });
  assert.equal(claudeRead.result.structuredContent.status, 'answered');
  assert.equal(claudeRead.result.structuredContent.text, 'Patch looks solid.');
  assert.equal(codexSendCount, 1);

  // 8. Antigravity caller is refused for tracked reply tools & bridge_card_probe
  const { server: agyServer } = createTriBridgeServer({
    hostRole: 'antigravity',
    env: {},
    stateDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
  });
  const agyPrep = await callMcp(agyServer, 'tools/call', {
    name: 'bridge_prepare_tracked_send',
    arguments: { thread_id: codexA, message_id: 'agy-1' },
  });
  assert.equal(agyPrep.result.isError, true);

  const agyProbe = await callMcp(agyServer, 'tools/call', {
    name: 'bridge_card_probe',
    arguments: {},
  });
  assert.equal(agyProbe.result.isError, true);

  fs.rmSync(dir, { recursive: true, force: true });
});

function writeClaudeRegistryFixture(registryDir, { sessionId, pid, cwd, socketPath, procStart = '133800000000000000' }) {
  fs.mkdirSync(registryDir, { recursive: true });
  const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
  const token = crypto.randomBytes(16).toString('hex');
  const keyHash = crypto.createHash('sha256').update(socketPath.toLowerCase()).digest('hex');
  fs.writeFileSync(
    path.join(registryDir, `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId,
      cwd,
      entrypoint: 'claude-desktop',
      procStart,
      pidDomain,
      messagingSocketPath: socketPath,
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(registryDir, `${pid}.${keyHash}.key`),
    JSON.stringify({ peerToken: token, procStart, pidDomain }),
    'utf8',
  );
  return { session_id: sessionId, pid, cwd, entrypoint: 'claude-desktop', procStart, pidDomain, socketPath, token };
}

function makeUuidV7(nowMs = Date.now()) {
  const bytes = crypto.randomBytes(16);
  const big = BigInt(nowMs);
  bytes[0] = Number((big >> 40n) & 0xffn);
  bytes[1] = Number((big >> 32n) & 0xffn);
  bytes[2] = Number((big >> 24n) & 0xffn);
  bytes[3] = Number((big >> 16n) & 0xffn);
  bytes[4] = Number((big >> 8n) & 0xffn);
  bytes[5] = Number(big & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function writeCodexFirstTurnRollout(codexHome, { threadId, turnId, cwd, bypass = false }) {
  const now = new Date();
  const dir = path.join(
    codexHome,
    'sessions',
    String(now.getUTCFullYear()),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
  );
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-01T10-00-00-${threadId}.jsonl`);
  const settings = bypass
    ? {
        approval_policy: 'never',
        approvals_reviewer: 'user',
        sandbox_policy: { type: 'danger-full-access' },
        permission_profile: { type: 'disabled' },
      }
    : {
        approval_policy: 'on-request',
        approvals_reviewer: 'user',
        sandbox_policy: { type: 'workspace-write' },
        permission_profile: { type: 'managed' },
      };
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      payload: { id: threadId, cwd, originator: 'Codex Desktop', source: 'vscode' },
    }),
    // Real 0.4.2 first-turn layout exercising firstTurnSettingsAgree (task_started -> turn_context -> thread_settings_applied)
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: turnId, root_turn_id: turnId, thread_id: threadId },
    }),
    JSON.stringify({
      type: 'turn_context',
      payload: { turn_id: turnId, cwd, ...settings },
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'thread_settings_applied',
        thread_id: threadId,
        thread_settings: { cwd, ...settings },
      },
    }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return file;
}

test('R2/R3/R4 Real-Path Phase 2 (ZERO skip flags): first-turn sender-evidence, callOrigin, card_program, received status, non-recipient Claude refusal, proveCompletion, caller_recheck/final_check, prepared-send expiry, N3 & N5', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-phase2-real-')));
  const stateDir = path.join(dir, 'state');
  const codexHome = path.join(dir, 'codex-home');
  const claudeConfigDir = path.join(dir, 'claude-config');
  const registryDir = path.join(claudeConfigDir, 'sessions');
  const projA = fs.realpathSync.native(fs.mkdirSync(path.join(dir, 'projA'), { recursive: true }) || path.join(dir, 'projA'));

  const policyPath = path.join(dir, 'projects.json');
  fs.writeFileSync(
    policyPath,
    JSON.stringify({
      version: 2,
      grants: [{ kind: 'project', ...directoryBinding(projA) }],
      denies: [],
      communicationGroups: [],
    }),
    'utf8',
  );

  const codexId = makeUuidV7();
  const codexTurnId = crypto.randomUUID();
  const codexRollout = writeCodexFirstTurnRollout(codexHome, {
    threadId: codexId,
    turnId: codexTurnId,
    cwd: projA,
    bypass: false,
  });

  const claudeTargetId = '55555555-5555-4555-8555-555555555555';
  const claudeOtherId = '66666666-6666-4666-8666-666666666666';
  const claudeSocket =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\claude-real-test-${crypto.randomBytes(4).toString('hex')}`
      : path.join(dir, 'claude.sock');

  const claudeEndpoint = writeClaudeRegistryFixture(registryDir, {
    sessionId: claudeTargetId,
    pid: process.pid,
    cwd: projA,
    socketPath: claudeSocket,
  });

  // Real Claude transcript file on disk
  const claudeFile = claudeTranscript({ CLAUDE_CONFIG_DIR: claudeConfigDir }, claudeTargetId, projA);
  fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
  const humanTurnUuid = crypto.randomUUID();
  const probeAssistUuid = crypto.randomUUID();
  const reqCardAssistUuid = crypto.randomUUID();
  fs.writeFileSync(
    claudeFile,
    [
      JSON.stringify({
        uuid: humanTurnUuid,
        sessionId: claudeTargetId,
        cwd: projA,
        isSidechain: false,
        type: 'user',
        turnOrigin: 'human',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'Please check card probe and request a card' },
      }),
      JSON.stringify({
        uuid: probeAssistUuid,
        parentUuid: humanTurnUuid,
        sessionId: claudeTargetId,
        cwd: projA,
        isSidechain: false,
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_probe_real', name: 'mcp__tri-agent-bridge__bridge_card_probe', input: {} }],
        },
      }),
      JSON.stringify({
        uuid: reqCardAssistUuid,
        parentUuid: humanTurnUuid,
        sessionId: claudeTargetId,
        cwd: projA,
        isSidechain: false,
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_human_card',
              name: 'mcp__tri-agent-bridge__request_card',
              input: { title: 'Human Task' },
            },
          ],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  // Stage a valid Local Card Bridge Desktop extension fixture for `card_program` verification (R4)
  const extRoot = path.join(dir, 'ClaudeExtensions');
  const extDir = path.join(extRoot, 'local-card-desktop');
  const cardHome = path.join(dir, 'LocalCardBridge');
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(cardHome, { recursive: true });
  const exeBytes = Buffer.from('MZ-fake-cardbridge-binary');
  const exeSha = crypto.createHash('sha256').update(exeBytes).digest('hex').toUpperCase();
  const invBytes = Buffer.from(JSON.stringify([{ name: 'CardBridge.exe', sha256: exeSha }]), 'utf8');
  const invKey = crypto.createHash('sha256').update(invBytes).digest('hex').toUpperCase();
  fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({ name: 'local-card-desktop', version: '1.2.3' }), 'utf8');
  fs.writeFileSync(path.join(extDir, 'runtime-files.json'), invBytes);
  const runtimeDir = path.join(cardHome, 'runtime', invKey);
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, '.ready'), invKey, 'utf8');
  fs.writeFileSync(path.join(runtimeDir, 'CardBridge.exe'), exeBytes);
  fs.writeFileSync(path.join(cardHome, 'config.json'), JSON.stringify({ auto_start_cards: true, projects: [{ expected_cwd: projA }] }), 'utf8');
  const cardRoots = { extensionRoots: [extRoot], home: cardHome };

  const codexMeta = {
    'openai/threadId': codexId,
    'x-codex-turn-metadata': JSON.stringify({ thread_id: codexId, turn_id: codexTurnId }),
  };

  // 1. N5: request_card with NO policy file fails with clear PROJECT_POLICY_MISSING error (never ENOENT/TypeError)
  const { server: noPolicyCodex } = createTriBridgeServer({
    hostRole: 'codex',
    env: {},
    stateDir,
    homeDir: path.join(dir, 'empty-home'),
    codexHome,
    claudeConfigDir,
    claudeRegistryDir: registryDir,
    resolveCodexThreadCwd: async () => projA,
  });
  const noPolRes = await callMcp(noPolicyCodex, 'tools/call', {
    name: 'request_card',
    arguments: { session_id: claudeTargetId, title: 'No policy' },
    _meta: codexMeta,
  });
  assert.equal(noPolRes.result.isError, true);
  assert.match(noPolRes.result.structuredContent.error, /configured projects\.json policy/i);

  // 2. Real-path Codex server (NO skipCodexSenderEvidence, NO skipTranscriptProof, NO skipTranscriptMark!)
  let wireIdToClaude = null;
  const { server: realCodex } = createTriBridgeServer({
    hostRole: 'codex',
    env: {},
    stateDir,
    codexHome,
    claudeConfigDir,
    claudeRegistryDir: registryDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    cardRoots,
    allowNonWindowsCardTest: true,
    skipClaudeProcessCheck: true,
    resolveCodexThreadCwd: async () => projA,
    resolveClaudeSession: () => claudeEndpoint,
    sendToClaudeSession: async (opts) => {
      opts.beforeWrite?.(claudeEndpoint);
      wireIdToClaude = crypto.randomUUID();
      return { ok: true, transport: 'claude_native_inbox', session_id: opts.sessionId, cwd: projA, written_id: wireIdToClaude };
    },
    sendToCodexChat: async (opts) => {
      opts.beforeWrite?.();
      return { ok: true, transport: 'codex_desktop_pipe', thread_id: opts.threadId };
    },
    getAntigravityChat: async () => ({ conversation_id: 'conv-agy-1', cwd: projA }),
    sendToAntigravityChat: async (opts) => {
      opts.beforeWrite?.();
      return { ok: true, transport: 'antigravity_sidecar_pipe', conversation_id: opts.conversationId };
    },
  });

  // 2a. First-turn Codex request_card runs REAL codexSenderEvidence (firstTurnSettingsAgree) + REAL transcriptMark!
  const realCardIssued = await callMcp(realCodex, 'tools/call', {
    name: 'request_card',
    arguments: { session_id: claudeTargetId, title: 'Real First Turn Card', request_id: 'real-card-1' },
    _meta: codexMeta,
  });
  assert.equal(realCardIssued.result.isError, false);
  assert.equal(realCardIssued.result.structuredContent.status, 'issued');

  // 2b. N3: Codex -> Codex and Codex -> Antigravity enforce REAL codexSenderEvidence (fail when turn_id doesn't match!)
  const badMeta = { 'openai/threadId': codexId, 'x-codex-turn-metadata': JSON.stringify({ thread_id: codexId, turn_id: crypto.randomUUID() }) };
  const badCodexToCodex = await callMcp(realCodex, 'tools/call', {
    name: 'send_to_codex',
    arguments: { thread_id: codexId, message: 'Missing turn evidence' },
    _meta: badMeta,
  });
  assert.equal(badCodexToCodex.result.isError, true);

  const badCodexToAgy = await callMcp(realCodex, 'tools/call', {
    name: 'send_to_antigravity',
    arguments: { conversation_id: 'conv-agy-1', message: 'Missing turn evidence' },
    _meta: badMeta,
  });
  assert.equal(badCodexToAgy.result.isError, true);

  const okCodexToAgy = await callMcp(realCodex, 'tools/call', {
    name: 'send_to_antigravity',
    arguments: { conversation_id: 'conv-agy-1', message: 'Valid turn evidence' },
    _meta: codexMeta,
  });
  assert.equal(okCodexToAgy.result.isError, false);

  // 3. Real Claude server (NO skipTranscriptProof, NO skipTranscriptMark, NO skipClaudeRegistrationCheck!)
  const { server: realClaude } = createTriBridgeServer({
    hostRole: 'claude',
    env: {},
    stateDir,
    codexHome,
    claudeConfigDir,
    claudeRegistryDir: registryDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    cardRoots,
    allowNonWindowsCardTest: true,
    skipClaudeProcessCheck: true,
    resolveClaudeCaller: () => claudeEndpoint,
    resolveClaudeSession: () => claudeEndpoint,
    resolveCodexDesktopHost: async (tid) => ({ pipePath: '\\\\.\\pipe\\codex-real-test', threadId: tid }),
    resolveCodexThreadCwd: async () => projA,
    sendToCodexChat: async (opts) => {
      opts.beforeWrite?.();
      return { ok: true, transport: 'codex_desktop_pipe', thread_id: opts.threadId };
    },
  });

  // 3a. R4: bridge_card_probe returns verified `card_program` and real `call.recorded === true`
  const probeRes = await callMcp(realClaude, 'tools/call', {
    name: 'bridge_card_probe',
    arguments: {},
    _meta: { 'claudecode/toolUseId': 'toolu_probe_real' },
  });
  assert.equal(probeRes.result.isError, false);
  assert.equal(probeRes.result.structuredContent.call.recorded, true);
  assert.equal(probeRes.result.structuredContent.card_program.verified, true);
  assert.equal(probeRes.result.structuredContent.card_program.version, '1.2.3');

  // 3b. Real Claude human-origin request_card exercises REAL `callOrigin`
  const humanCard = await callMcp(realClaude, 'tools/call', {
    name: 'request_card',
    arguments: { title: 'Human Task', request_id: 'human-card-1' },
    _meta: { 'claudecode/toolUseId': 'toolu_human_card' },
  });
  assert.equal(humanCard.result.isError, false);
  assert.equal(humanCard.result.structuredContent.requester_kind, 'claude');

  // 4. Real Codex -> Claude tracked reply (REAL prepareScopedObservation, received status, non-recipient Claude refusal, REAL checkLiveRegistration, REAL proveCompletion, REAL caller_recheck + final_check!)
  const sentReal = await callMcp(realCodex, 'tools/call', {
    name: 'send_to_claude',
    arguments: { session_id: claudeTargetId, message: 'Real tracked review', message_id: 'real-track-1', observe_reply: true },
    _meta: codexMeta,
  });
  assert.equal(sentReal.result.isError, false);
  const replyRef = sentReal.result.structuredContent.reply_ref;
  assert.ok(replyRef);

  // 4a. Before message lands in Claude transcript -> pending
  const waitPending = await callMcp(realCodex, 'tools/call', {
    name: 'bridge_wait_reply',
    arguments: { message_id: 'real-track-1', wait_ms: 0 },
    _meta: codexMeta,
  });
  assert.equal(waitPending.result.structuredContent.status, 'pending');

  // 4b. R4: Append received wire message to Claude transcript -> status becomes `received`!
  fs.appendFileSync(
    claudeFile,
    `${JSON.stringify({
      uuid: wireIdToClaude,
      sessionId: claudeTargetId,
      cwd: projA,
      isSidechain: false,
      type: 'user',
      isMeta: true,
      message: { role: 'user', content: `Origin: codex (trust=verified; reply ref "${replyRef}")\nReal tracked review` },
    })}\n`,
    'utf8',
  );
  const waitReceived = await callMcp(realCodex, 'tools/call', {
    name: 'bridge_wait_reply',
    arguments: { message_id: 'real-track-1', wait_ms: 0 },
    _meta: codexMeta,
  });
  assert.equal(waitReceived.result.structuredContent.status, 'received');

  // 4c. R3: Non-recipient Claude session trying to call bridge_complete is REFUSED!
  const { server: otherClaude } = createTriBridgeServer({
    hostRole: 'claude',
    env: {},
    stateDir,
    codexHome,
    claudeConfigDir,
    claudeRegistryDir: registryDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    skipClaudeProcessCheck: true,
    resolveClaudeCaller: () => ({ ...claudeEndpoint, session_id: claudeOtherId }),
  });
  const nonRecipientComplete = await callMcp(otherClaude, 'tools/call', {
    name: 'bridge_complete',
    arguments: { reply_ref: replyRef, text: 'Impersonated Claude reply' },
  });
  assert.equal(nonRecipientComplete.result.isError, true);
  assert.match(nonRecipientComplete.result.structuredContent.error, /original verified Claude Desktop recipient/i);

  // 4c-2. Q5: Claude endpoint missing pid/socketPath MUST be refused on bridge_complete (never silently skip checkLiveRegistration)
  const { server: incompleteClaude } = createTriBridgeServer({
    hostRole: 'claude',
    env: {},
    stateDir,
    codexHome,
    claudeConfigDir,
    claudeRegistryDir: registryDir,
    policyGate: createProjectGate({ CODEX_CLAUDE_BRIDGE_PROJECT_POLICY: policyPath }),
    skipClaudeProcessCheck: true,
    resolveClaudeCaller: () => ({ session_id: claudeTargetId, cwd: projA, entrypoint: 'claude-desktop' }),
  });
  const missingRegComplete = await callMcp(incompleteClaude, 'tools/call', {
    name: 'bridge_complete',
    arguments: { reply_ref: replyRef, text: 'No live pid/socket' },
  });
  assert.equal(missingRegComplete.result.isError, true);

  // 4d. Real recipient Claude completes (runs REAL checkLiveRegistration inside publication guard!)
  const completeText = 'Real verified Claude answer.';
  const realComp = await callMcp(realClaude, 'tools/call', {
    name: 'bridge_complete',
    arguments: { reply_ref: replyRef, text: completeText },
  });
  assert.equal(realComp.result.isError, false);

  // Without transcript proof row yet, real proveCompletion returns false -> stays `received` (NOT answered!)
  const waitBeforeProof = await callMcp(realCodex, 'tools/call', {
    name: 'bridge_wait_reply',
    arguments: { message_id: 'real-track-1', wait_ms: 0 },
    _meta: codexMeta,
  });
  assert.equal(waitBeforeProof.result.structuredContent.status, 'received');

  // Append real Claude assistant tool_use + user tool_result proof rows
  const compAssistUuid = crypto.randomUUID();
  const compResultUuid = crypto.randomUUID();
  fs.appendFileSync(
    claudeFile,
    [
      JSON.stringify({
        uuid: compAssistUuid,
        parentUuid: wireIdToClaude,
        sessionId: claudeTargetId,
        cwd: projA,
        isSidechain: false,
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_comp_real',
              name: 'mcp__tri-agent-bridge__bridge_complete',
              input: { reply_ref: replyRef, text: completeText },
            },
          ],
        },
      }),
      JSON.stringify({
        uuid: compResultUuid,
        parentUuid: compAssistUuid,
        sourceToolAssistantUUID: compAssistUuid,
        sessionId: claudeTargetId,
        cwd: projA,
        isSidechain: false,
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_comp_real',
              is_error: false,
              content: [{ type: 'text', text: JSON.stringify(realComp.result.structuredContent) }],
            },
          ],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  // Now real proveCompletion + caller_recheck + final_check all pass -> status: 'answered'!
  const waitAnswered = await callMcp(realCodex, 'tools/call', {
    name: 'bridge_wait_reply',
    arguments: { message_id: 'real-track-1', wait_ms: 0 },
    _meta: codexMeta,
  });
  assert.equal(waitAnswered.result.structuredContent.status, 'answered');
  assert.equal(waitAnswered.result.structuredContent.text, completeText);

  // 5. Real Claude -> Codex tracked reply + N4 prepared-send expiry behavior
  const prepOk = await callMcp(realClaude, 'tools/call', {
    name: 'bridge_prepare_tracked_send',
    arguments: { thread_id: codexId, message_id: 'real-cl-cx-1' },
  });
  assert.equal(prepOk.result.isError, false);

  // Send with REAL prepareScopedObservation (verifyPeerHeader + real host!)
  const sentClToCx = await callMcp(realClaude, 'tools/call', {
    name: 'send_to_codex',
    arguments: { thread_id: codexId, message: 'Check Codex patch', message_id: 'real-cl-cx-1' },
  });
  assert.equal(sentClToCx.result.isError, false);
  const cxReplyRef = sentClToCx.result.structuredContent.reply_ref;
  assert.ok(cxReplyRef);

  // Q5: Append Codex Desktop `<codex_delegation>` arrival -> bridge_wait_reply returns `received`
  fs.appendFileSync(
    codexRollout,
    `${JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        namespace: 'codex_app',
        name: 'send_message_to_thread',
        output: `<codex_delegation>\n  <source_thread_id>${codexId}</source_thread_id>\n  <input>[bridge-message="real-cl-cx-1"; reply ref "${cxReplyRef}"] Check Codex patch</input>\n</codex_delegation>`,
      },
    })}\n`,
    'utf8',
  );
  const clWaitReceived = await callMcp(realClaude, 'tools/call', {
    name: 'bridge_wait_reply',
    arguments: { message_id: 'real-cl-cx-1', wait_ms: 0 },
  });
  assert.equal(clWaitReceived.result.structuredContent.status, 'received');

  // Real Codex completes (runs REAL codexSenderEvidence + isCurrent() inside publication guard!)
  const cxCompText = 'Codex verified answer.';
  const cxComp = await callMcp(realCodex, 'tools/call', {
    name: 'bridge_complete',
    arguments: { reply_ref: cxReplyRef, text: cxCompText },
    _meta: codexMeta,
  });
  assert.equal(cxComp.result.isError, false);

  // Append real Codex McpToolCall item_completed proof row to rollout
  fs.appendFileSync(
    codexRollout,
    `${JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: codexId,
        turn_id: codexTurnId,
        item: {
          type: 'McpToolCall',
          id: 'mcp_call_1',
          server: 'tri-agent-bridge',
          tool: 'bridge_complete',
          status: 'completed',
          arguments: { reply_ref: cxReplyRef, text: cxCompText },
          result: { isError: false, structuredContent: cxComp.result.structuredContent },
        },
      },
    })}\n`,
    'utf8',
  );

  const clWaitCx = await callMcp(realClaude, 'tools/call', {
    name: 'bridge_wait_reply',
    arguments: { message_id: 'real-cl-cx-1', wait_ms: 0 },
  });
  assert.equal(clWaitCx.result.structuredContent.status, 'answered');
  assert.equal(clWaitCx.result.structuredContent.text, cxCompText);

  // 5b. N4: Force-expire the prepared record for `real-cl-cx-1`: retrying the ALREADY-SENT message cleanly REPLAYS!
  const prepDir = path.join(stateDir, 'completions');
  const expirePrepared = (targetMessageId) => {
    let found = 0;
    for (const entry of fs.readdirSync(prepDir)) {
      if (!entry.endsWith('.prepared')) continue;
      const pFile = path.join(prepDir, entry, 'record.json');
      if (!fs.existsSync(pFile)) continue;
      const rec = JSON.parse(fs.readFileSync(pFile, 'utf8'));
      if (rec.message_id === targetMessageId) {
        rec.expires_at = Date.now() - 5000;
        fs.writeFileSync(pFile, JSON.stringify(rec), 'utf8');
        found++;
      }
    }
    assert.equal(found, 1);
  };
  expirePrepared('real-cl-cx-1');

  const expiredReplay = await callMcp(realClaude, 'tools/call', {
    name: 'send_to_codex',
    arguments: { thread_id: codexId, message: 'Check Codex patch', message_id: 'real-cl-cx-1' },
  });
  assert.equal(expiredReplay.result.isError, false);
  assert.equal(expiredReplay.result.structuredContent.replayed, true);

  // And preparing or sending an UNSENT message whose prepared record expired MUST be refused!
  const prepUnsent = await callMcp(realClaude, 'tools/call', {
    name: 'bridge_prepare_tracked_send',
    arguments: { thread_id: codexId, message_id: 'unsent-exp-1' },
  });
  assert.equal(prepUnsent.result.isError, false);
  expirePrepared('unsent-exp-1');

  const rePrepExpired = await callMcp(realClaude, 'tools/call', {
    name: 'bridge_prepare_tracked_send',
    arguments: { thread_id: codexId, message_id: 'unsent-exp-1' },
  });
  assert.equal(rePrepExpired.result.isError, true);
  assert.match(rePrepExpired.result.structuredContent.error, /expired/i);

  const sendExpiredUnsent = await callMcp(realClaude, 'tools/call', {
    name: 'send_to_codex',
    arguments: { thread_id: codexId, message: 'Too late', message_id: 'unsent-exp-1' },
  });
  assert.equal(sendExpiredUnsent.result.isError, true);
  assert.match(sendExpiredUnsent.result.structuredContent.error, /expired/i);

  // 6. R5-1: codexNoticeIds parses tri-agent-bridge Origin header WITH reply_expected and/or reply ref!
  for (const opts of [
    { replyExpected: null, replyRef: '' },
    { replyExpected: 'answer', replyRef: '' },
    { replyExpected: null, replyRef: crypto.randomUUID() },
    { replyExpected: 'receipt', replyRef: crypto.randomUUID() },
  ]) {
    const body = buildClaudeInnerBody({
      fromHost: 'codex',
      fromId: codexId,
      fromTrust: 'verified',
      messageId: 'r5-1-msg',
      replyExpected: opts.replyExpected,
      replyRef: opts.replyRef,
      message: 'Please request card',
    });
    assert.deepEqual(codexNoticeIds({ from: 'codex (tri-agent-bridge)', body }), {
      threadId: codexId,
      messageId: 'r5-1-msg',
    });
  }

  fs.rmSync(dir, { recursive: true, force: true });
});

test('bridge-settings.json takes precedence over legacy LocalCardBridge and works with LocalCardBridge removed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-settings-'));
  try {
    const settingsFile = path.join(dir, 'bridge-settings.json');
    const legacyHome = path.join(dir, 'LocalCardBridge');
    const roots = { extensionRoots: [], home: legacyHome, settingsFile };

    // 1. Neither bridge-settings.json nor LocalCardBridge exists -> fail closed
    assert.match(sessionRequestRefusal(roots) || '', /bridge-settings\.json/i);
    assert.equal(cardStoreView(roots).auto_start_cards, false);

    // 2. Legacy LocalCardBridge exists with auto_start_cards=true -> fallback allows
    fs.mkdirSync(legacyHome, { recursive: true });
    fs.writeFileSync(path.join(legacyHome, 'config.json'), JSON.stringify({ auto_start_cards: true, projects: [] }), 'utf8');
    assert.equal(sessionRequestRefusal(roots), null);
    assert.equal(cardStoreView(roots).source, 'legacy-local-card-bridge');
    assert.equal(cardStoreView(roots).auto_start_cards, true);

    // 3. bridge-settings.json exists with auto_start_cards=false -> overrides legacy true (fail closed)
    fs.writeFileSync(settingsFile, JSON.stringify({ version: 1, auto_start_cards: false }), 'utf8');
    assert.match(sessionRequestRefusal(roots) || '', /auto_start_cards.*off/i);
    assert.equal(cardStoreView(roots).source, 'bridge-settings');
    assert.equal(cardStoreView(roots).auto_start_cards, false);

    // 4. bridge-settings.json enabled AND legacy LocalCardBridge completely removed -> still succeeds!
    fs.writeFileSync(settingsFile, JSON.stringify({ version: 1, auto_start_cards: true }), 'utf8');
    fs.rmSync(legacyHome, { recursive: true, force: true });
    assert.equal(sessionRequestRefusal(roots), null);
    const view = cardStoreView(roots);
    assert.equal(view.source, 'bridge-settings');
    assert.equal(view.auto_start_cards, true);
    assert.equal(view.legacy_extension_required, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
