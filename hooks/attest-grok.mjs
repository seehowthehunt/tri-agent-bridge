#!/usr/bin/env node
/**
 * Grok Build Desktop (Cursor 3.x) Passive Lifecycle & Attestation Hook.
 *
 * Registered in `~/.cursor/hooks.json` on:
 * - `sessionStart`: records observed `(conversation_id, workspace_roots)` into `<stateDir>/grok/sessions.json`.
 * - `sessionEnd`: marks session ended while preserving its workspace binding.
 * - `beforeMCPExecution`: refreshes session binding AND registers a single-use `(toolName, argsHash)`
 *   call attestation (120s TTL) for `tri-agent-bridge` MCP tools.
 *
 * Security & Cursor/Grok Build stdout contract:
 * - Always writes `{}\n` and exits `0` (valid neutral JSON for Cursor/Grok Build).
 * - NEVER emits `{"permission":"allow"}` or `"deny"` so it never bypasses host approval dialogs
 *   or overrides other hooks (such as `.agent-guard`).
 * - Zero top-level static imports from `../server/`: dynamically imports inside `try/catch` so
 *   damaged/missing runtime files NEVER block unrelated MCP or editor actions.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const GROK_BRIDGE_TOOLS = new Set([
  'list_claude_sessions',
  'list_codex_chats',
  'list_antigravity_chats',
  'list_grok_chats',
  'send_to_claude',
  'send_to_codex',
  'send_to_antigravity',
  'send_to_grok',
  'check_grok_inbox',
  'wait_grok_inbox',
  'read_claude_session',
  'read_codex_chat',
  'read_antigravity_chat',
  'bridge_status',
  'bridge_doctor',
  'bridge_policy',
  'bridge_handoff',
  'request_card',
  'check_session_ticket',
  'bridge_card_probe',
  'bridge_prepare_tracked_send',
  'bridge_complete',
  'bridge_wait_reply',
]);

function unwrapMaybeJson(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return {};
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

export function normalizeGrokBridgeToolName(rawName, serverName = '') {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed) return null;

  const normalizedServer = typeof serverName === 'string' ? serverName.trim().toLowerCase() : '';
  if (normalizedServer && !normalizedServer.includes('tri-agent-bridge')) {
    return null;
  }

  if (GROK_BRIDGE_TOOLS.has(trimmed)) return trimmed;

  // Handle common Cursor/Grok Build MCP prefixes:
  // e.g. mcp__tri-agent-bridge__send_to_codex, mcp_tri-agent-bridge_send_to_codex,
  // user-tri-agent-bridge-send_to_codex, tri-agent-bridge:send_to_codex, tri-agent-bridge/send_to_codex
  const match = /(?:^|[:/_\-.])tri-agent-bridge(?:__|:|\/|_|-)+([a-z0-9_]+)$/i.exec(trimmed);
  if (match && GROK_BRIDGE_TOOLS.has(match[1])) {
    return match[1];
  }
  return null;
}

export function extractGrokHookContext(payload, explicitEvent = null) {
  if (!payload || typeof payload !== 'object') return null;
  const conversationId = String(
    payload.conversation_id ??
      payload.conversationId ??
      payload.session_id ??
      payload.sessionId ??
      payload.composer_id ??
      payload.composerId ??
      '',
  ).trim();
  if (!conversationId) return null;

  const eventName = String(
    explicitEvent || payload.hook_event_name || payload.hookEventName || payload.event || '',
  ).trim();

  const workspaceRoots = Array.isArray(payload.workspace_roots)
    ? payload.workspace_roots
    : Array.isArray(payload.workspaceRoots)
      ? payload.workspaceRoots
      : null;

  const cwd =
    typeof payload.cwd === 'string' && payload.cwd.trim()
      ? payload.cwd.trim()
      : typeof payload.workspace_path === 'string' && payload.workspace_path.trim()
        ? payload.workspace_path.trim()
        : null;

  const transcriptPath =
    typeof payload.transcript_path === 'string' && payload.transcript_path.trim()
      ? payload.transcript_path.trim()
      : typeof payload.transcriptPath === 'string' && payload.transcriptPath.trim()
        ? payload.transcriptPath.trim()
        : null;

  const rawToolName = payload.tool_name ?? payload.toolName ?? payload.tool ?? '';
  const serverName = payload.server_name ?? payload.serverName ?? payload.mcp_server ?? '';
  const toolName = normalizeGrokBridgeToolName(rawToolName, serverName);

  const rawInput =
    payload.tool_input ??
    payload.toolInput ??
    payload.arguments ??
    payload.parameters ??
    {};
  const parsedInput = unwrapMaybeJson(rawInput);
  const toolArgs = parsedInput && typeof parsedInput === 'object' && !Array.isArray(parsedInput) ? parsedInput : {};

  return {
    conversationId,
    eventName: eventName || (rawToolName ? 'beforeMCPExecution' : 'sessionStart'),
    workspaceRoots,
    cwd,
    transcriptPath,
    toolName,
    toolArgs,
  };
}

export async function handleGrokHookPayload(
  payload,
  {
    event = null,
    stateDir = null,
    grokHome = null,
    homeDir = null,
    transportModulePath = '../server/grok-transport.mjs',
  } = {},
) {
  const ctx = extractGrokHookContext(payload, event);
  if (!ctx) return {};

  try {
    const transport = await import(transportModulePath);
    if (ctx.eventName === 'beforeMCPExecution' || ctx.eventName === 'preToolUse' || ctx.eventName === 'PreToolUse') {
      if (ctx.toolName) {
        transport.registerGrokCallAttestation(
          {
            conversationId: ctx.conversationId,
            workspaceRoots: ctx.workspaceRoots,
            cwd: ctx.cwd,
            toolName: ctx.toolName,
            args: ctx.toolArgs,
            transcriptPath: ctx.transcriptPath,
          },
          { stateDir, grokHome, homeDir },
        );
      } else {
        // Still keep the session registry fresh whenever any MCP tool runs in this Grok tab
        transport.recordGrokSessionEvent(
          {
            conversationId: ctx.conversationId,
            workspaceRoots: ctx.workspaceRoots,
            cwd: ctx.cwd,
            transcriptPath: ctx.transcriptPath,
            eventName: 'beforeMCPExecution',
            status: 'active',
          },
          { stateDir, grokHome, homeDir },
        );
      }
      return {};
    }

    if (ctx.eventName === 'sessionEnd' || ctx.eventName === 'SessionEnd') {
      transport.recordGrokSessionEvent(
        {
          conversationId: ctx.conversationId,
          workspaceRoots: ctx.workspaceRoots,
          cwd: ctx.cwd,
          transcriptPath: ctx.transcriptPath,
          eventName: 'sessionEnd',
          status: 'ended',
        },
        { stateDir, grokHome, homeDir },
      );
      return {};
    }

    transport.recordGrokSessionEvent(
      {
        conversationId: ctx.conversationId,
        workspaceRoots: ctx.workspaceRoots,
        cwd: ctx.cwd,
        transcriptPath: ctx.transcriptPath,
        eventName: ctx.eventName || 'sessionStart',
        status: 'active',
      },
      { stateDir, grokHome, homeDir },
    );
  } catch {
    // Fail safe: always return neutral {} and exit 0 so unrelated Grok Build operations are never disrupted.
  }
  return {};
}

function parseCliArgs(argv) {
  let stateDir = process.env.TRI_BRIDGE_STATE_DIR || null;
  let event = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--state-dir' && argv[i + 1]) stateDir = argv[++i];
    else if (argv[i] === '--event' && argv[i + 1]) event = argv[++i];
  }
  return { stateDir, event };
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  const safeFinish = () => {
    try {
      process.stdout.write('{}\n');
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on('uncaughtException', safeFinish);
  process.on('unhandledRejection', safeFinish);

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
    const { stateDir, event } = parseCliArgs(process.argv.slice(2));
    await handleGrokHookPayload(payload, { stateDir, event }).catch(() => {});
  } catch {
    // ignore
  }
  safeFinish();
}
