#!/usr/bin/env node
/**
 * Grok Build Desktop (Cursor 3.x) `stop` Hook — Automatic Inbox Delivery via `followup_message`.
 *
 * When a Grok Build turn finishes and is about to stop:
 * 1. Updates `<stateDir>/grok/sessions.json` with `stop` status.
 * 2. Guards against infinite auto-loops via `loop_count < maxLoops` (default max 3, hard cap 5).
 * 3. Atomically claims unread peer messages for this `conversation_id` from `<stateDir>/grok/inbox/`.
 * 4. If messages exist, prints `{"followup_message":"..."}` so Grok Build automatically continues
 *    and handles the incoming peer message; otherwise prints `{}` and exits 0.
 *
 * Zero top-level static imports from `../server/`: always fails open with `{}` and exit 0.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAX_LOOPS = 3;
const HARD_MAX_LOOPS = 5;

export function parseMaxLoops(rawValue) {
  const n = Number(rawValue);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_MAX_LOOPS;
  return Math.min(HARD_MAX_LOOPS, Math.trunc(n));
}

export async function handleGrokStopPayload(
  payload,
  {
    stateDir = null,
    grokHome = null,
    homeDir = null,
    maxLoops = null,
    maxMessages = 5,
    transportModulePath = '../server/grok-transport.mjs',
  } = {},
) {
  if (!payload || typeof payload !== 'object') return {};

  const conversationId = String(
    payload.conversation_id ??
      payload.conversationId ??
      payload.session_id ??
      payload.sessionId ??
      payload.composer_id ??
      payload.composerId ??
      '',
  ).trim();
  if (!conversationId) return {};

  const workspaceRoots = Array.isArray(payload.workspace_roots)
    ? payload.workspace_roots
    : Array.isArray(payload.workspaceRoots)
      ? payload.workspaceRoots
      : null;
  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : null;
  const loopCount = Number.isFinite(Number(payload.loop_count)) ? Math.trunc(Number(payload.loop_count)) : 0;
  const limit = parseMaxLoops(maxLoops ?? process.env.TRI_BRIDGE_GROK_MAX_STOP_LOOPS);

  try {
    const transport = await import(transportModulePath);
    transport.recordGrokSessionEvent(
      {
        conversationId,
        workspaceRoots,
        cwd,
        eventName: 'stop',
        status: 'idle',
      },
      { stateDir, grokHome, homeDir },
    );

    if (loopCount >= limit) {
      return {};
    }

    const claimed = transport.claimGrokInboxMessages(conversationId, {
      stateDir,
      deliveredVia: 'stop_hook',
      maxMessages,
      peekOnly: false,
    });
    if (!claimed || claimed.count === 0) {
      return {};
    }

    const followup = transport.formatGrokStopFollowup(claimed.messages);
    if (!followup.trim()) return {};
    return { followup_message: followup };
  } catch {
    return {};
  }
}

function parseCliArgs(argv) {
  let stateDir = process.env.TRI_BRIDGE_STATE_DIR || null;
  let maxLoops = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--state-dir' && argv[i + 1]) stateDir = argv[++i];
    else if (argv[i] === '--max-loops' && argv[i + 1]) maxLoops = argv[++i];
  }
  return { stateDir, maxLoops };
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  const safeFinish = (obj = {}) => {
    try {
      process.stdout.write(`${JSON.stringify(obj)}\n`);
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on('uncaughtException', () => safeFinish({}));
  process.on('unhandledRejection', () => safeFinish({}));

  let result = {};
  try {
    let raw = '';
    try {
      raw = fs.readFileSync(0, 'utf8');
    } catch {
      raw = '';
    }
    let payload = null;
    try {
      payload = raw.trim() ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }
    const { stateDir, maxLoops } = parseCliArgs(process.argv.slice(2));
    result = await handleGrokStopPayload(payload, { stateDir, maxLoops }).catch(() => ({}));
  } catch {
    result = {};
  }
  safeFinish(result);
}
