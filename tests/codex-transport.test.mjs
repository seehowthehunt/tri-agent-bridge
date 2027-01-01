import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  encodePipeFrame,
  extractCodexThreadIdFromMeta,
  findLatestRolloutThreadId,
  listDesktopCodexThreads,
  publishCodexDesktopHost,
  readCodexRolloutTail,
  resolveCodexDesktopHost,
  resolveCodexThreadCwd,
  sendDesktopCodexMessage,
  sendToCodexChat,
} from '../server/codex-transport.mjs';
import { codexSenderEvidence } from '../server/sender-evidence.mjs';

function makeTestPipe(tag) {
  const id = crypto.randomBytes(6).toString('hex');
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\tri-bridge-test-${tag}-${id}`
    : path.join(os.tmpdir(), `tri-bridge-test-${tag}-${id}.sock`);
}

test('codex-transport: strict metadata conflict detection (H1) and auto-mode refuses silent daemon fallback (M3)', async () => {
  assert.throws(
    () =>
      extractCodexThreadIdFromMeta({
        'x-codex-turn-metadata': JSON.stringify({ thread_id: 'aaaa1111-1111-7111-8111-111111111111' }),
        'openai/threadId': 'bbbb2222-2222-7222-8222-222222222222',
      }),
    /Conflicting Codex thread IDs/i,
  );
  assert.equal(
    extractCodexThreadIdFromMeta({
      'x-codex-turn-metadata': JSON.stringify({ thread_id: 'aaaa1111-1111-7111-8111-111111111111' }),
      'openai/threadId': 'aaaa1111-1111-7111-8111-111111111111',
    }),
    'aaaa1111-1111-7111-8111-111111111111',
  );

  // Empty stateDir -> desktop pipe unavailable -> auto MUST NOT silently invoke daemon
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-codex-empty-'));
  try {
    await assert.rejects(
      () =>
        sendToCodexChat({
          threadId: '11111111-1111-7111-8111-111111111111',
          text: 'test',
          transport: 'auto',
          stateDir: emptyDir,
        }),
      /Codex Desktop pipe is unavailable/i,
    );
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('codex-transport: desktop pipe roundtrip, pre-write recheck, and 0.4.2 firstTurnSettingsAgree sender evidence', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-codex-'));
  const pipePath = makeTestPipe('codex');
  const receivedCalls = [];

  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length < len + 4) return;
        const msg = JSON.parse(buf.subarray(4, len + 4).toString('utf8'));
        buf = buf.subarray(len + 4);

        if (msg.method === 'tools/list') {
          socket.write(
            encodePipeFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [
                  { name: 'list_threads', namespace: 'codex_desktop' },
                  {
                    name: 'send_message_to_thread',
                    namespace: 'codex_desktop',
                    inputSchema: {
                      properties: {
                        threadId: { type: 'string' },
                        prompt: { type: 'string' },
                        hostId: { type: 'string' },
                      },
                    },
                  },
                ],
              },
            }),
          );
        } else if (msg.method === 'tools/call') {
          receivedCalls.push(msg.params);
          if (msg.params.tool === 'list_threads') {
            socket.write(
              encodePipeFrame({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  success: true,
                  contentItems: [
                    {
                      type: 'inputText',
                      text: JSON.stringify({
                        threads: [
                          { id: '01950000-0000-7000-8000-000000000001', title: 'Demo Thread', cwd: dir, status: 'idle' },
                          { id: '01950000-0000-7000-8000-000000000002', title: 'Sibling Unregistered Thread', cwd: dir, status: 'idle' },
                        ],
                      }),
                    },
                  ],
                },
              }),
            );
          } else {
            socket.write(encodePipeFrame({ jsonrpc: '2.0', id: msg.id, result: { success: true } }));
          }
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(pipePath, resolve));
  try {
    const tid = '01950000-0000-7000-8000-000000000001';
    publishCodexDesktopHost({ stateDir: dir, pipePath, threadId: tid });

    const listed = await listDesktopCodexThreads({ stateDir: dir, limit: 10 });
    assert.equal(listed.ok, true);
    assert.equal(listed.threads[0].thread_id, tid);

    // Regression: resolveCodexDesktopHost resolves both registered tid AND unregistered sibling thread on the same pipe
    const siblingTid = '01950000-0000-7000-8000-000000000002';
    const resolvedSelf = await resolveCodexDesktopHost(tid, { stateDir: dir, env: {} });
    assert.deepEqual(resolvedSelf, { pipePath, threadId: tid });
    const resolvedSibling = await resolveCodexDesktopHost(siblingTid, { stateDir: dir, env: {} });
    assert.deepEqual(resolvedSibling, { pipePath, threadId: siblingTid });
    const resolvedMissing = await resolveCodexDesktopHost('01950000-0000-7000-8000-000000000999', { stateDir: dir, env: {} });
    assert.equal(resolvedMissing, null);

    // Zero-warmup across Codex restart: new live pipe with threadId="" carries forward last-known threadId
    const restartStateDir = path.join(dir, 'restart-state');
    publishCodexDesktopHost({ stateDir: restartStateDir, pipePath: makeTestPipe('dead-old-codex'), threadId: tid });
    const carried = publishCodexDesktopHost({ stateDir: restartStateDir, pipePath, threadId: '' });
    assert.equal(carried.threadId, tid);

    // Zero-warmup on fresh empty host.threadId via rollout UUID fallback AND via resolveCodexThreadCwd(targetTid)
    const freshStateDir = path.join(dir, 'fresh-state');
    publishCodexDesktopHost({ stateDir: freshStateDir, pipePath, threadId: '' });
    const freshCwd = await resolveCodexThreadCwd(siblingTid, { stateDir: freshStateDir, liveOnly: true });
    assert.equal(freshCwd, dir);

    const rolloutCodexHome = path.join(dir, 'rollout-codex-home');
    const rolloutDayDir = path.join(rolloutCodexHome, 'sessions', '2026', '12', '17');
    fs.mkdirSync(rolloutDayDir, { recursive: true });
    fs.writeFileSync(path.join(rolloutDayDir, `rollout-2026-12-17T01-00-00-${siblingTid}.jsonl`), '{}\n', 'utf8');
    assert.equal(findLatestRolloutThreadId(rolloutCodexHome), siblingTid);
    const listedZeroWarmup = await listDesktopCodexThreads({ stateDir: freshStateDir, codexHome: rolloutCodexHome, limit: 10 });
    assert.equal(listedZeroWarmup?.ok, true);
    assert.equal(listedZeroWarmup.threads.length, 2);

    // Pre-write recheck blocks send BEFORE writing bytes (M3)
    const beforeCount = receivedCalls.length;
    await assert.rejects(
      () =>
        sendDesktopCodexMessage({
          stateDir: dir,
          threadId: tid,
          text: 'Should not arrive',
          beforeWrite: () => {
            throw Object.assign(new Error('recheck failed'), { code: 'PROJECT_SCOPE_CHANGED' });
          },
        }),
      /recheck failed/,
    );
    assert.equal(receivedCalls.length, beforeCount);

    // Normal send succeeds
    const sent = await sendDesktopCodexMessage({ stateDir: dir, threadId: tid, text: 'Hello Codex' });
    assert.equal(sent.ok, true);

    // Test 0.4.2 sender-evidence first-turn `firstTurnSettingsAgree` (H1/H4)
    const codexHome = path.join(dir, 'codex-home');
    const createdMs = parseInt(tid.replaceAll('-', '').slice(0, 12), 16);
    const d = new Date(createdMs);
    const sessDir = path.join(
      codexHome,
      'sessions',
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0'),
    );
    fs.mkdirSync(sessDir, { recursive: true });
    const turnId = '01950000-0000-7000-8000-000000000099';
    const settings = {
      cwd: dir,
      approval_policy: 'on-request',
      approvals_reviewer: 'user',
      permission_profile: { type: 'managed' },
      sandbox_policy: { type: 'workspace-write' },
    };
    const rolloutFile = path.join(sessDir, `rollout-2025-${tid}.jsonl`);
    fs.writeFileSync(
      rolloutFile,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: tid, cwd: dir, originator: 'Codex Desktop', source: 'vscode' },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } }),
        JSON.stringify({ type: 'turn_context', payload: { turn_id: turnId, ...settings } }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: settings },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const evidence = codexSenderEvidence({
      metadata: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: tid, turn_id: turnId }) },
      threadId: tid,
      env: { CODEX_HOME: codexHome },
      projectCwd: dir,
    });
    assert.equal(evidence.mode, 'prompting');
    assert.equal(evidence.isCurrent(), true);

    const resolvedCwd = await resolveCodexThreadCwd(tid, { stateDir: dir, codexHome });
    assert.equal(resolvedCwd, dir);

    const tail = await readCodexRolloutTail(tid, { stateDir: dir, codexHome });
    assert.equal(tail.ok, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex-transport: live desktop pipe with empty threadId returns CODEX_THREAD_ID_UNREGISTERED instead of daemon unavailable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-codex-nothread-'));
  const pipePath = makeTestPipe('codex-nothread');

  const server = net.createServer();
  await new Promise((resolve) => server.listen(pipePath, resolve));
  try {
    publishCodexDesktopHost({ stateDir: dir, pipePath, threadId: '' });
    const listed = await listDesktopCodexThreads({ stateDir: dir, limit: 10 });
    assert.equal(listed?.ok, false);
    assert.equal(listed?.code, 'CODEX_THREAD_ID_UNREGISTERED');
    assert.match(listed?.error || '', /bridge_doctor/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sender-evidence: permits non-first-turn mid-turn compaction with identical settings and rejects ended/aborted/changed/unbaselined turns', () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-compaction-')));
  try {
    const codexHome = path.join(dir, 'codex-home');
    const tid = '01950000-0000-7000-8000-000000000077';
    const otherTid = '01950000-0000-7000-8000-000000000088';
    const prevTurnId = '01950000-0000-7000-8000-000000000101';
    const currTurnId = '01950000-0000-7000-8000-000000000102';
    const createdMs = parseInt(tid.replaceAll('-', '').slice(0, 12), 16);
    const d = new Date(createdMs);
    const sessDir = path.join(
      codexHome,
      'sessions',
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0'),
    );
    fs.mkdirSync(sessDir, { recursive: true });
    const rolloutFile = path.join(sessDir, `rollout-2025-${tid}.jsonl`);

    const fullSettings = {
      cwd: dir,
      approval_policy: 'on-request',
      approvals_reviewer: 'user',
      permission_profile: { type: 'managed' },
      sandbox_policy: { type: 'workspace-write' },
    };
    // Mirrors real Codex thread_settings_applied after compaction (omits sandbox_policy)
    const refreshSettings = {
      cwd: dir,
      approval_policy: 'on-request',
      approvals_reviewer: 'user',
      permission_profile: { type: 'managed' },
    };

    const sessionMeta = {
      type: 'session_meta',
      payload: { id: tid, cwd: dir, originator: 'Codex Desktop', source: 'vscode' },
    };
    const writeRollout = (events) => {
      fs.writeFileSync(rolloutFile, [sessionMeta, ...events].map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    };
    const checkEvidence = () =>
      codexSenderEvidence({
        metadata: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: tid, turn_id: currTurnId }) },
        threadId: tid,
        env: { CODEX_HOME: codexHome },
        projectCwd: dir,
      });

    // 1. Positive: Non-first turn with mid-turn compaction + identical settings (exact 2026-12-14 sequence)
    writeRollout([
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: prevTurnId } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: currTurnId } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'compacted', payload: { message: 'context compacted' } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: refreshSettings } },
    ]);
    const ok1 = checkEvidence();
    assert.equal(ok1.mode, 'prompting');
    assert.equal(ok1.isCurrent(), true);

    // 2. Positive: Two compactions within the same non-first turn
    writeRollout([
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: prevTurnId } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: currTurnId } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'compacted', payload: { message: 'compaction 1' } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: refreshSettings } },
      { type: 'compacted', payload: { message: 'compaction 2' } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: refreshSettings } },
    ]);
    const ok2 = checkEvidence();
    assert.equal(ok2.mode, 'prompting');
    assert.equal(ok2.isCurrent(), true);

    // 3. Negative: Current turn actually ended after compaction -> REJECTED
    writeRollout([
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: prevTurnId } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: currTurnId } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'compacted', payload: { message: 'context compacted' } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: refreshSettings } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: currTurnId } },
    ]);
    assert.throws(checkEvidence, (err) => err?.code === 'SENDER_MODE_UNVERIFIED' && err?.reason === 'turn_inactive');

    // 4. Negative: Current turn aborted -> REJECTED
    writeRollout([
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: prevTurnId } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: currTurnId } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'compacted', payload: { message: 'context compacted' } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: refreshSettings } },
      { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: currTurnId } },
    ]);
    assert.throws(checkEvidence, (err) => err?.code === 'SENDER_MODE_UNVERIFIED' && err?.reason === 'turn_inactive');

    // 5. Negative: Cross-thread thread_settings_applied -> REJECTED
    writeRollout([
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: prevTurnId } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: currTurnId } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'compacted', payload: { message: 'context compacted' } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: otherTid, thread_settings: refreshSettings } },
    ]);
    assert.throws(checkEvidence, (err) => err?.code === 'SENDER_MODE_UNVERIFIED' && err?.reason === 'turn_inactive');

    // 6. Negative: Mid-turn settings changed (approval_policy or sandbox_policy) -> REJECTED
    const bypassSettings = { ...fullSettings, approval_policy: 'never' };
    const bypassRefresh = { ...refreshSettings, approval_policy: 'never' };
    writeRollout([
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: prevTurnId } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: currTurnId } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'compacted', payload: { message: 'context compacted' } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...bypassSettings } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: bypassRefresh } },
    ]);
    assert.throws(checkEvidence, (err) => err?.code === 'SENDER_MODE_UNVERIFIED' && err?.reason === 'turn_inactive');

    const changedSandbox = { ...fullSettings, sandbox_policy: { type: 'danger-full-access' } };
    writeRollout([
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: prevTurnId } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: currTurnId } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'compacted', payload: { message: 'context compacted' } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...changedSandbox } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: refreshSettings } },
    ]);
    assert.throws(checkEvidence, (err) => err?.code === 'SENDER_MODE_UNVERIFIED' && err?.reason === 'turn_inactive');

    // 7. Negative: Non-first turn with NO pre-refresh turn_context baseline -> REJECTED
    writeRollout([
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: prevTurnId } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: currTurnId } },
      { type: 'compacted', payload: { message: 'context compacted' } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: refreshSettings } },
    ]);
    assert.throws(checkEvidence, (err) => err?.code === 'SENDER_MODE_UNVERIFIED' && err?.reason === 'turn_inactive');

    // 8. Negative: Conflicting thread_settings_applied immediately before task_started -> REJECTED
    writeRollout([
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: bypassRefresh } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: currTurnId } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'compacted', payload: { message: 'context compacted' } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: refreshSettings } },
    ]);
    assert.throws(checkEvidence, (err) => err?.code === 'SENDER_MODE_UNVERIFIED' && err?.reason === 'turn_inactive');

    // 9. Oversized (> 256 KiB, spanning 1 MiB read chunks) compacted & response_item lines -> VERIFIED cleanly
    const hugeBlob = 'x'.repeat(1_200_000);
    writeRollout([
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: prevTurnId } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: currTurnId } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { timestamp: '2027-01-01T16:24:32.658Z', ordinal: 192958, type: 'compacted', payload: { message: '', blob: hugeBlob } },
      { timestamp: '2027-01-01T16:24:33.000Z', ordinal: 192959, type: 'response_item', payload: { output: hugeBlob } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: tid, thread_settings: refreshSettings } },
    ]);
    assert.equal(checkEvidence().mode, 'prompting');

    // 10. Negative: Oversized (> 256 KiB) turn_context or non-JSON line -> FAILS CLOSED (record_unreadable)
    writeRollout([
      { type: 'event_msg', payload: { type: 'task_started', turn_id: currTurnId } },
      { type: 'turn_context', payload: { turn_id: currTurnId, ...fullSettings, padding: 'z'.repeat(300_000) } },
    ]);
    assert.throws(checkEvidence, (err) => err?.code === 'SENDER_MODE_UNVERIFIED' && err?.reason === 'record_unreadable');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
