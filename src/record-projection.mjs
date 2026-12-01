import { completedReviewArtifacts } from './artifacts.mjs';

// An in-memory record produced only after verifying a native command completion.
export const verifiedReview = Symbol('verified review');

// Preserve record positions for older Codex turns whose IDs are their offsets in the record stream.
export function projectRecord(provider, row, calls) {
  if (!row || typeof row !== 'object') return null;
  if (provider === 'claude') {
    if (!row.sessionId || row.isSidechain) return null;
    const { sessionId, cwd, uuid, parentUuid, logicalParentUuid, type, timestamp, isMeta, isCompactSummary,
      sourceToolUseID, origin } = row;
    const identity = { sessionId, cwd, uuid, parentUuid, logicalParentUuid, type, timestamp };
    if (!row.message || !['user', 'assistant'].includes(type)) return identity;
    const content = Array.isArray(row.message.content)
      ? row.message.content.filter(block => ['text', 'output_text', 'tool_use', 'tool_result'].includes(block?.type))
      : row.message.content;
    return { ...identity, isMeta, isCompactSummary, sourceToolUseID, origin, toolUseResult: row.toolUseResult,
      message: { content, stop_reason: row.message.stop_reason } };
  }

  const p = row.payload;
  if (!p) return null;
  if (row.type === 'session_meta') {
    const { id, session_id, cwd, source, thread_source } = p;
    return { type: row.type, payload: { id, session_id, cwd, source, thread_source } };
  }
  if (row.type === 'turn_context') return { type: row.type, payload: { turn_id: p.turn_id } };
  if (row.type === 'event_msg') {
    if (p.type === 'item_completed' && p.turn_id) {
      const artifacts = completedReviewArtifacts(p.item);
      return artifacts.length ? { type: row.type, payload: { type: verifiedReview, turn_id: p.turn_id, artifacts } } : null;
    }
    if (!['task_started', 'user_message', 'task_complete', 'patch_apply_end'].includes(p.type)) return null;
    if (p.type === 'patch_apply_end') {
      const changes = Object.fromEntries(Object.entries(p.changes || {}).map(([path, change]) =>
        [path, { type: change?.type, move_path: change?.move_path }]));
      return { type: row.type, payload: { type: p.type, turn_id: p.turn_id, success: p.success, changes } };
    }
    return row;
  }
  if (row.type !== 'response_item') return null;
  if (p.type === 'message') return ['user', 'assistant'].includes(p.role) && p.phase !== 'commentary' ? row : null;
  if (['function_call', 'custom_tool_call'].includes(p.type)) {
    if (calls) calls.add(p.call_id);
    return row;
  }
  if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
    if (calls && !calls.delete(p.call_id)) return null;
    return row;
  }
  return null;
}
