import { verifiedReview } from './record-projection.mjs';
import { completedReviewArtifacts, contentText, jsonValue, patchChanges, toolArtifacts } from './artifacts.mjs';

const excerptLimit = 1800;

function excerpt(text) {
  return typeof text === 'string' ? text.trim().slice(0, excerptLimit) : '';
}

function visiblePrompt(text) {
  return text.trim()
    .replace(/^(?:<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/i, '')
    .replace(/^(?:<environment_context>|<turn_aborted>|<skill>|<local-command-caveat>|<command-name>|# AGENTS\.md instructions(?:\s|$))[\s\S]*$/i, '').trim();
}

function turn(id, prompt, time) {
  return { id, prompt: excerpt(prompt), reply: '', ...(time ? { time } : {}), complete: false, artifacts: [] };
}

function addArtifacts(target, artifacts) {
  for (const artifact of artifacts) {
    const duplicate = target.artifacts.some(a => a.kind === artifact.kind && a.action === artifact.action &&
      a.path === artifact.path && a.url === artifact.url);
    if (!duplicate) target.artifacts.push(artifact);
  }
}

function finishCall(calls, id, output, options) {
  const call = calls.get(id);
  if (!call) return;
  calls.delete(id);
  addArtifacts(call.turn, toolArtifacts(call, output, options));
}

function codexPrompt(message) {
  const content = message.content;
  if (!Array.isArray(content)) return '';
  const kinds = message.internal_chat_message_metadata_passthrough?.content_item_kinds;
  const parts = Array.isArray(kinds) ? content.filter((_, i) => kinds[i] === 'user.text') : content;
  return visiblePrompt(contentText(parts, ['input_text', 'text']));
}

function readCodex(records, expectedSessionId) {
  const header = records.find(r => r?.type === 'session_meta')?.payload;
  const sessionId = header?.id ?? header?.session_id ?? null;
  const snapshot = { sessionId, cwd: header?.cwd ?? null, turns: [] };
  if (!sessionId || (expectedSessionId && expectedSessionId !== sessionId) ||
      header.source?.subagent || header.thread_source === 'subagent') return snapshot;

  const calls = new Map();
  const turns = new Map();
  let current = null;
  let contextId = null;
  let pendingMirror;
  let inSession = true;

  function acceptPrompt(id, text, time, source, position) {
    if (!text) return;
    // A Codex user message can appear once in each stream, in either order.
    if (pendingMirror && pendingMirror.id === id && pendingMirror.text === text &&
        pendingMirror.source !== source && !current.complete) {
      pendingMirror = null;
      return;
    }
    const prior = id && turns.get(id);
    if (prior) {
      prior.prompt = excerpt(prior.prompt + '\n' + text);
      current = prior;
    } else {
      if (current) current.complete = true;
      current = turn(id || 'record-' + position, text, time);
      snapshot.turns.push(current);
      turns.set(current.id, current);
    }
    pendingMirror = { id, text, source };
  }

  for (const [position, row] of records.entries()) {
    const p = row?.payload;
    if (!p || typeof p !== 'object') continue;
    if (row.type === 'session_meta') {
      inSession = (p.id ?? p.session_id) === sessionId;
      continue;
    }
    if (!inSession) continue;
    if (row.type === 'turn_context' || (row.type === 'event_msg' && p.type === 'task_started')) {
      if (p.turn_id) contextId = p.turn_id;
      continue;
    }
    if (row.type === 'event_msg') {
      const target = p.turn_id ? turns.get(p.turn_id) : current;
      if (p.type === verifiedReview && target) {
        addArtifacts(target, p.artifacts);
      } else if (p.type === 'item_completed' && p.turn_id && target) {
        addArtifacts(target, completedReviewArtifacts(p.item));
      } else if (p.type === 'user_message' && typeof p.message === 'string') {
        acceptPrompt(p.turn_id || contextId, visiblePrompt(p.message), row.timestamp, 'event', position);
      } else if (p.type === 'task_complete' && target) {
        target.complete = true;
        if (p.last_agent_message) target.reply = excerpt(p.last_agent_message);
      } else if (p.type === 'patch_apply_end' && p.success === true && target) {
        addArtifacts(target, patchChanges(p.changes));
      }
      continue;
    }
    if (row.type !== 'response_item') continue;
    if (p.type === 'message' && p.role === 'user') {
      acceptPrompt(p.internal_chat_message_metadata_passthrough?.turn_id || contextId, codexPrompt(p), row.timestamp, 'message', position);
    } else if (p.type === 'message' && p.role === 'assistant' && current && p.phase !== 'commentary') {
      const text = excerpt(contentText(p.content));
      if (text) current.reply = text;
    } else if ((p.type === 'function_call' || p.type === 'custom_tool_call') && current && p.call_id) {
      calls.set(p.call_id, { name: p.name, input: p.type === 'custom_tool_call' ? p.input : jsonValue(p.arguments), turn: current });
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      finishCall(calls, p.call_id, p.output);
    }
  }
  return snapshot;
}

function claudeLineage(records, expectedSessionId) {
  const rows = new Map();
  let leaf;
  for (const row of records) {
    if (!row?.uuid || row.isSidechain || !row.sessionId || (expectedSessionId && row.sessionId !== expectedSessionId)) continue;
    rows.set(row.uuid, row);
    if (row.type === 'assistant' || row.type === 'user') leaf = row;
  }
  const chain = [];
  const seen = new Set();
  let row = leaf;
  while (row && !seen.has(row.uuid) && row.sessionId === leaf.sessionId) {
    seen.add(row.uuid);
    chain.push(row);
    row = rows.get(row.parentUuid) ?? rows.get(row.logicalParentUuid);
  }
  return chain.reverse();
}

function readClaude(records, expectedSessionId) {
  const chain = claudeLineage(records, expectedSessionId);
  const identity = chain[0] ?? records.find(row => row?.sessionId && !row.isSidechain && (!expectedSessionId || row.sessionId === expectedSessionId));
  const snapshot = { sessionId: identity?.sessionId ?? null, cwd: chain.find(r => r.cwd)?.cwd ?? identity?.cwd ?? null, turns: [] };
  const calls = new Map();
  let current;
  for (const row of chain) {
    const message = row.message;
    if (!message) continue;
    const content = message.content;
    const blocks = Array.isArray(content) ? content : [];
    if (row.type === 'user') {
      const results = blocks.filter(block => block?.type === 'tool_result');
      const structured = results.length === 1 ? row.toolUseResult : undefined;
      for (const block of results) {
        if (block.is_error) calls.delete(block.tool_use_id);
        else finishCall(calls, block.tool_use_id, block.content, { structured, trustedResult: true });
      }
      if (results.length || row.isMeta || row.isCompactSummary || row.sourceToolUseID ||
          (row.origin?.kind && row.origin.kind !== 'human')) continue;
      const text = visiblePrompt(contentText(content));
      if (text) {
        if (current) current.complete = true;
        current = turn(row.uuid, text, row.timestamp);
        snapshot.turns.push(current);
      }
    } else if (row.type === 'assistant' && current) {
      for (const block of blocks) {
        if (block?.type === 'tool_use' && block.id) calls.set(block.id, { name: block.name, input: block.input, turn: current });
      }
      const text = excerpt(contentText(content));
      if (text) current.reply = text;
      if (message.stop_reason === 'end_turn' || message.stop_reason === 'stop_sequence') current.complete = true;
    }
  }
  return snapshot;
}

export function parseTranscript(provider, records, expectedSessionId) {
  if (provider === 'codex') return readCodex(records, expectedSessionId);
  if (provider === 'claude') return readClaude(records, expectedSessionId);
  throw new TypeError('Unsupported transcript provider: ' + provider);
}
