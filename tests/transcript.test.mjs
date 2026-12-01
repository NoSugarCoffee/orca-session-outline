import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTranscript } from '../src/transcript.mjs';
import { projectRecord } from '../src/record-projection.mjs';

const cwd = '/work/sandbox';
const url = 'https://github.com/example/sandbox/pull/9';
const mr = 'https://gitlab.example.org/team/sandbox/-/merge_requests/7';
const doc = 'https://docs.example.com/document/d/guide';
const codex = (type, payload) => ({ type, payload, timestamp: '2026-01-01T00:00:00Z' });
const meta = codex('session_meta', { id: 'codex-demo', cwd });
const item = payload => codex('response_item', payload);
const event = (type, fields = {}) => codex('event_msg', { type, ...fields });
const user = (text, kinds = ['user.text']) => item({
  type: 'message', role: 'user', content: [{ type: 'input_text', text }],
  internal_chat_message_metadata_passthrough: { content_item_kinds: kinds },
});
const call = (id, name, args) => item({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
const result = (id, output) => item({ type: 'function_call_output', call_id: id, output });
const readCodex = (...records) => parseTranscript('codex', [meta, ...records]);

test('Codex joins receipt to the originating turn and ignores prompt envelopes, tool output and assistant prose as artifact sources', () => {
  const { turns } = readCodex(
    event('task_started', { turn_id: 'first' }),
    user('# Project setup', ['agents_md.instructions']), user('Publish the guide'),
    event('user_message', { message: 'Publish the guide' }),
    call('a', 'exec_command', { cmd: 'gh pr create --title Guide --body Ready' }),
    event('task_started', { turn_id: 'second' }), user('Look up the earlier PR'),
    result('a', { exit_code: 0, output: url }),
    call('b', 'exec_command', { cmd: 'gh pr view 9' }), result('b', { exit_code: 0, output: url }),
    call('c', 'exec_command', { cmd: 'gh pr create --title Redo' }), result('c', { exit_code: 1, output: url }),
    call('d', 'exec_command', { cmd: 'gh pr create --title Faked || echo ' + url }), result('d', { exit_code: 0, output: url }),
    item({ type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'See ' + url }] }),
    event('task_complete', { turn_id: 'second' })
  );
  assert.deepEqual(turns.map(t => [t.id, t.prompt, t.complete]), [['first', 'Publish the guide', true], ['second', 'Look up the earlier PR', true]]);
  assert.equal(turns[1].reply, 'See ' + url);
  assert.deepEqual(turns[0].artifacts.map(a => [a.kind, a.action, a.url]), [['pull-request', 'created', url]]);
  assert.deepEqual(turns[1].artifacts, []);
});

test('Codex pairs mirrored user messages within one turn and preserves intentional repetition', () => {
  const mirror = message => event('user_message', { message });
  const { turns } = readCodex(event('task_started', { turn_id: 'first' }),
    user('Plan a release.'), mirror('Plan a release.'),
    mirror('Keep it local.'), user('Keep it local.'),
    user('Keep it local.'), mirror('Keep it local.'));
  assert.deepEqual(turns.map(t => t.prompt), ['Plan a release.\nKeep it local.\nKeep it local.']);
});

test('Codex records confirmed document changes, including one path written in two different turns', () => {
  const patch = id => item({ type: 'custom_tool_call', name: 'apply_patch', call_id: id, input: '*** Begin Patch\n*** Add File: guide.md\n+Demo\n*** End Patch' });
  const turns = readCodex(
    codex('turn_context', { turn_id: 't1' }), event('user_message', { message: 'Write a guide' }),
    patch('p'), item({ type: 'custom_tool_call_output', call_id: 'p', output: '{"output":"Success. Updated the following files:\\nA guide.md\\n","metadata":{"exit_code":0}}' }),
    event('patch_apply_end', { success: true, changes: { 'guide.md': { type: 'add' } } }),
    codex('turn_context', { turn_id: 't2' }), event('user_message', { message: 'Update the guide' }),
    event('patch_apply_end', { success: true, changes: { 'guide.md': { type: 'update' }, 'app.js': { type: 'update' } } }),
    event('patch_apply_end', { success: false, changes: { 'failed.md': { type: 'add' } } })
  ).turns;
  assert.deepEqual(turns.map(t => t.artifacts.map(a => [a.action, a.path])), [[['created', 'guide.md']], [['updated', 'guide.md']]]);
});

test('Codex can receive remote document and merge request receipts without accepting lookup links', () => {
  const { turns } = readCodex(user('Create a remote guide and a merge request'),
    call('l', 'mcp__docs__get_document', {}), result('l', { url: doc }),
    call('m', 'mcp__gitlab__create_merge_request', {}), result('m', [{ type: 'text', text: JSON.stringify({ web_url: mr }) }]),
    call('n', 'mcp__docs__create_document', {}), result('n', { data: { document: { url: doc, title: 'Guide' } } }),
    call('o', 'mcp__docs__update_document', { url: doc }), result('o', { isError: true, url: doc }),
    call('s', 'mcp__docs__create_document', {}), result('s', { url: 'javascript:alert(1)' }));
  assert.deepEqual(turns[0].artifacts.map(a => [a.kind, a.url]), [['merge-request', mr], ['document', doc]]);
});

test('Codex ignores subagent sessions even when their files contain inherited parent session headers', () => {
  const child = codex('session_meta', { id: 'child', cwd, source: { subagent: { thread_spawn: {} } } });
  assert.deepEqual(parseTranscript('codex', [child, meta, user('Inherited')]).turns, []);
});

const claude = (uuid, parentUuid, type, content, extra = {}) => ({
  uuid, parentUuid, type, sessionId: 'claude-demo', cwd, message: { role: type, content }, ...extra,
});
const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });
const receipt = (id, content, is_error = false) => ({ type: 'tool_result', tool_use_id: id, content, is_error });

test('Claude follows the latest primary lineage, filters injected turns and credits successful writes to their user prompt', () => {
  const records = [
    claude('u', null, 'user', 'Write a guide'), claude('a', 'u', 'assistant', [tool('w', 'Write', { file_path: cwd + '/guide.md' })]),
    claude('r', 'a', 'user', [receipt('w', 'File created successfully at: ' + cwd + '/guide.md')], { toolUseResult: { type: 'create', filePath: cwd + '/guide.md' } }),
    claude('removed', 'r', 'user', 'Discarded alternate path'),
    claude('meta', 'r', 'user', 'Loaded instructions', { isMeta: true }),
    claude('b', 'meta', 'user', 'Update the guide'), claude('edit', 'b', 'assistant', [tool('e', 'Edit', { file_path: cwd + '/guide.md' })]),
    claude('done', 'edit', 'user', [receipt('e', 'Changed')], { toolUseResult: { filePath: cwd + '/guide.md', structuredPatch: [{ oldStart: 0, newStart: 0 }] } }),
    claude('end', 'done', 'assistant', [{ type: 'text', text: 'Updated' }, { type: 'thinking', thinking: 'Private' }], { message: { role: 'assistant', content: [{ type: 'text', text: 'Updated' }], stop_reason: 'end_turn' } }),
    claude('side', 'end', 'user', 'Child task', { isSidechain: true }),
  ];
  const snapshot = parseTranscript('claude', records);
  assert.equal(snapshot.cwd, cwd);
  assert.deepEqual(snapshot.turns.map(t => t.id), ['u', 'b']);
  assert.deepEqual(snapshot.turns.map(t => t.artifacts.map(a => a.action)), [['created'], ['updated']]);
  assert.equal(snapshot.turns[1].reply, 'Updated');
  assert.equal(snapshot.turns[1].complete, true);
});

test('Claude handles tool errors, document reads and replies that mention a PR', () => {
  const records = [
    claude('u', null, 'user', 'Check the status'),
    claude('a', 'u', 'assistant', [
      tool('r', 'Read', { file_path: cwd + '/guide.md' }),
      tool('f', 'Bash', { command: 'glab mr create' }),
      tool('g', 'Bash', { command: 'glab mr create' }),
    ]),
    claude('r', 'a', 'user', [receipt('r', 'A guide'), receipt('f', mr, true), receipt('g', mr)]),
    claude('z', 'r', 'assistant', [{ type: 'text', text: 'For comparison ' + url }]),
  ];
  assert.deepEqual(parseTranscript('claude', records).turns[0].artifacts.map(a => a.url), [mr]);
});

test('Codex code-mode credits a single printed tool receipt and never executes arbitrary transcript JavaScript', () => {
  const wrapped = (id, script, output) => [
    item({ type: 'custom_tool_call', name: 'exec', call_id: id, input: script }),
    item({ type: 'custom_tool_call_output', call_id: id, output: [
      { type: 'input_text', text: 'Script completed\nOutput:' },
      { type: 'input_text', text: JSON.stringify(output) },
    ] }),
  ];
  const { turns } = readCodex(user('Submit a guide'),
    ...wrapped('a', 'text(await tools.exec_command({cmd: "gh pr create", max_output_tokens: 200}))', { exit_code: 0, output: url }),
    ...wrapped('b', 'text(await tools.exec_command({cmd: "gh pr view"}))', { exit_code: 0, output: url }),
    ...wrapped('c', 'text(await tools.exec_command({cmd: "gh pr create"})); text("extra")', { exit_code: 0, output: url }),
    ...wrapped('d', 'text(await tools.apply_patch(`*** Begin Patch\n*** Add File: guide.md\n+Demo\n*** End Patch`))', {}),
    ...wrapped('e', 'text(await tools.apply_patch(`*** Begin Patch\n*** Add File: failed.md\n+Demo\n*** End Patch`))', { error: 'patch failed' }));
  assert.deepEqual(turns[0].artifacts.map(a => a.url ?? a.path), [url, 'guide.md']);
});

test('Claude fork and compaction skip other sessions, sidechains, compact summaries and provider-injected prompts', () => {
  const records = [
    claude('original', null, 'user', 'Inherited ask', { sessionId: 'other' }),
    claude('boundary', 'original', 'system', '', { subtype: 'compact_boundary' }),
    claude('summary', 'boundary', 'user', 'Summarized context', { isCompactSummary: true }),
    claude('ask', 'summary', 'user', 'Continue this task in the fork'),
    claude('system', 'ask', 'user', 'Automation housekeeping', { origin: { kind: 'system' } }),
    claude('side', 'system', 'user', 'Child prompt', { isSidechain: true }),
  ];
  const result = parseTranscript('claude', records, 'claude-demo');
  assert.deepEqual(result.turns.map(t => t.prompt), ['Continue this task in the fork']);
});

const releaseBranch = 'https://github.com/example/sandbox/pull/10';
function publishScript(number) {
  return [
    "cat > release.md <<'BODY'",
    'Document the example. A URL in this body is not a creation receipt.',
    url, 'BODY',
    "gh pr create --draft --title 'Release " + number + "' --body-file release.md"
  ].join('\n');
}

function completedCommand(turnId, script, output, extra = {}) {
  return event('item_completed', { turn_id: turnId, item: {
    type: 'CommandExecution', command: ['/bin/zsh', '-lc', script],
    source: 'unified_exec_startup', status: 'completed', exit_code: 0,
    aggregated_output: output, ...extra
  } });
}

test('Codex indexes delayed shell completions under the publishing turn and deduplicates each PR', () => {
  const receiptText = url + '\nhint: You can check the PR later.';
  const receipt1 = completedCommand('publish', publishScript(9), receiptText);
  const records = [meta, event('task_started', {turn_id: 'publish'}), user('Publish both changes'),
    call('shell', 'exec_command', {cmd:'gh pr create'}), result('shell', {exit_code:0, output:url}),
    event('task_started', {turn_id:'followup'}), user('Review progress'),
    receipt1, receipt1, completedCommand('publish', publishScript(10), releaseBranch),
    completedCommand('unknown', publishScript(11), 'https://github.com/example/sandbox/pull/11'),
    completedCommand('followup', publishScript(9), url, {exit_code: 1, status:'failed'}),
    completedCommand('followup', 'gh pr view 9', url),
    completedCommand('followup', publishScript(9) + '\necho ' + url, url),
    completedCommand('followup', "cat > release.md <<'BODY'\ngh pr create\nBODY", url)];
  const expected = [[url, releaseBranch], []];
  const outlines = [records, records.map(row => projectRecord('codex', row))];
  for (const rows of outlines) {
    assert.deepEqual(parseTranscript('codex', rows).turns.map(t => t.artifacts.map(a => a.url)), expected);
  }
});

test('Claude Code pairs a prepared PR body with the successful Bash result on its source turn', () => {
  const records = [
    claude('publish', null, 'user', 'Publish both changes'),
    claude('a', 'publish', 'assistant', [
      tool('first', 'Bash', {command:publishScript(9)}),
      tool('second', 'Bash', {command:publishScript(10)})
    ]),
    claude('result', 'a', 'user', [receipt('first', url), receipt('second', releaseBranch)]),
    claude('check', 'result', 'user', 'Check the links'),
    claude('b', 'check', 'assistant', [tool('lookup', 'Bash', {command:'gh pr view 9'}),
      tool('failed', 'Bash', {command:publishScript(9)})]),
    claude('done', 'b', 'user', [receipt('lookup', url), receipt('failed', url, true)])
  ];
  assert.deepEqual(parseTranscript('claude', records).turns.map(t => [t.id, t.artifacts.map(a => a.url)]),
    [['publish', [url, releaseBranch]], ['check', []]]);
});

test('a fail-fast PR publication credits its first result even when later checks print other links', () => {
  const script = ['set -e', publishScript(9), 'npm test > test.txt', 'tail -9 test.txt', 'node check.cjs'].join('\n');
  const output = [url, 'hint: check the pull request later', 'Tests passed', releaseBranch].join('\n');
  const records = [meta, event('task_started', { turn_id: 'publish' }), user('Open a pull request'),
    completedCommand('publish', script, output)];
  for (const rows of [records, records.map(row => projectRecord('codex', row))]) {
    assert.deepEqual(parseTranscript('codex', rows).turns[0].artifacts.map(a => a.url), [url]);
  }

  const claudeRecords = [
    claude('publish', null, 'user', 'Open a pull request'),
    claude('a', 'publish', 'assistant', [tool('open', 'Bash', { command: script })]),
    claude('result', 'a', 'user', [receipt('open', output)]),
  ];
  assert.deepEqual(parseTranscript('claude', claudeRecords).turns[0].artifacts.map(a => a.url), [url]);
});

test('a URL from a later check cannot turn a lookup, simulation or redirected create into a PR', () => {
  const tail = '\necho ' + url;
  const skipped = ['gh pr view', 'gh pr create --help', 'gh pr create --dry-run=true',
    'gh pr create --web=true', "gh pr create '--help=true'", 'gh pr create > receipt',
    'gh pr create || true', 'if false; then gh pr create; fi', 'gh pr create --template example',
    "gh pr create --title 'unfinished", 'gh pr create --body example # skipped'];
  for (const line of skipped) {
    const { turns } = readCodex(event('task_started', { turn_id: 'test' }), user('Check the work'),
      completedCommand('test', 'set -e\n' + line + tail, url));
    assert.deepEqual(turns[0].artifacts, [], line);
  }
  for (const [script, output] of [
    ['gh pr create' + tail, url],
    ['set -e\ngh pr create' + tail, 'Checking earlier links\n' + url],
  ]) {
    const { turns } = readCodex(event('task_started', { turn_id: 'test' }), user('Check the work'),
      completedCommand('test', script, output));
    assert.deepEqual(turns[0].artifacts, []);
  }
});

test('a PR link emitted by the prepared body cannot claim the creation milestone', () => {
  for (const target of ['/dev/stdout', '/dev/stderr']) {
    const script = ['set -e', "cat > " + target + " <<'BODY'", url, 'BODY',
      'gh pr create --title Release --body Ready', 'npm test'].join('\n');
    const { turns } = readCodex(event('task_started', { turn_id: 'publish' }), user('Publish the release'),
      completedCommand('publish', script, [url, releaseBranch, 'Tests passed'].join('\n')));
    assert.deepEqual(turns[0].artifacts, [], target);
  }
});
