#!/usr/bin/env node
/**
 * Antigravity Plugin `PreToolUse` Hook — Passive Per-Call Session Attestation (Round 4 hardened).
 *
 * Empirically verified Antigravity Desktop `PreToolUse` stdout contract:
 * - `{"decision":"allow"}` auto-approves tool execution and skips user confirmation (FORBIDDEN here).
 * - `{}` (JSON object missing `decision`) is treated by Antigravity Desktop as DENY.
 * - Empty stdout (`""`, 0 bytes, exit 0) makes NO permission override decision and lets
 *   Antigravity apply its normal permission rules for all MCP servers.
 *
 * Security invariants:
 * - Zero top-level static imports from `../server/`: dynamically imports inside `try/catch` so
 *   even if the plugin's `server/` directory is missing or damaged, this hook ALWAYS exits 0
 *   with empty stdout and NEVER blocks unrelated MCP tool calls.
 * - Registration in Sidecar is pure RAM (<1ms, zero `agentapi` calls), single-use, with a 120s TTL
 *   so interactive Antigravity permission prompts do not expire before the user clicks Allow.
 *   Never mutates tool arguments and never writes secrets to stdout or disk.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const BRIDGE_SERVERS = new Set(['tri-agent-bridge', 'tri-agent-bridge_tri-agent-bridge']);
const BRIDGE_TOOLS = new Set([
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
  if (!trimmed) return val;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

export function extractBridgeCallFromHookPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  const toolCall = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : null;
  if (!conversationId || !toolCall) return null;

  const rawName = typeof toolCall.name === 'string' ? toolCall.name.trim() : '';
  const rawArgs = unwrapMaybeJson(toolCall.args) || {};
  const toolUseId = typeof toolCall.id === 'string' ? toolCall.id : null;
  const stepIdx = Number.isSafeInteger(payload.stepIdx) ? payload.stepIdx : null;

  if (rawName === 'call_mcp_tool') {
    const serverName = String(unwrapMaybeJson(rawArgs.ServerName ?? rawArgs.serverName ?? '') || '').trim();
    if (!BRIDGE_SERVERS.has(serverName)) return null;
    const toolName = String(unwrapMaybeJson(rawArgs.ToolName ?? rawArgs.toolName ?? '') || '').trim();
    if (!BRIDGE_TOOLS.has(toolName)) return null;
    const toolArgs = unwrapMaybeJson(rawArgs.Arguments ?? rawArgs.arguments ?? {}) || {};
    return { conversationId, toolName, toolArgs, toolUseId, stepIdx };
  }

  let normalized = rawName;
  for (const prefix of ['mcp__tri-agent-bridge__', 'mcp__tri-agent-bridge_tri-agent-bridge__', 'tri-agent-bridge_tri-agent-bridge__']) {
    if (normalized.startsWith(prefix)) {
      normalized = normalized.slice(prefix.length);
      break;
    }
  }
  if (!BRIDGE_TOOLS.has(normalized)) return null;
  return { conversationId, toolName: normalized, toolArgs: rawArgs, toolUseId, stepIdx };
}

export async function handleHookPayload(payload, { stateDir = null, endpoint = null, transportModulePath = '../server/antigravity-transport.mjs' } = {}) {
  const extracted = extractBridgeCallFromHookPayload(payload);
  if (!extracted) return null;
  try {
    // Round 4 #1: Dynamic import inside try/catch so missing/corrupt server modules NEVER cause exit 1
    const transport = await import(transportModulePath);
    await transport.registerAntigravityCallAttestation(
      {
        conversationId: extracted.conversationId,
        toolName: extracted.toolName,
        argsHash: transport.canonicalArgsHash(extracted.toolName, extracted.toolArgs),
        toolUseId: extracted.toolUseId,
        stepIdx: extracted.stepIdx,
      },
      { stateDir, endpoint, timeoutMs: 2500 },
    );
  } catch {
    // Fail safe: make no permission decision and exit 0; mcp.mjs fails closed under active policy if attestation is absent.
  }
  return null;
}

function parseStateDirArg(argv) {
  const idx = argv.indexOf('--state-dir');
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  return process.env.TRI_BRIDGE_STATE_DIR || null;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  process.exitCode = 0;
  // Round 5 #1: Catch any async uncaught exception or unhandled rejection and exit 0 with empty stdout
  process.on('uncaughtException', () => process.exit(0));
  process.on('unhandledRejection', () => process.exit(0));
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
    const stateDir = parseStateDirArg(process.argv);
    // Write NOTHING to stdout (empty stdout, exit 0) so Antigravity makes no override decision.
    await handleHookPayload(payload, { stateDir }).catch(() => {});
  } catch {
    // Guarantee exit 0 even under unexpected runtime failures
  }
}
