import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorker } from '../src/worker.mjs';
import { localModel } from './support/local-model.mjs';

const line = record => JSON.stringify(record) + '\n';

async function setup(t, settings, pollInterval = 15) {
  const base = await mkdtemp(join(tmpdir(), 'session-outline-test-'));
  const workspace = { id: 'w1', path: join(base, 'workspace'), hostId: 'local' };
  const other = { id: 'w2', path: join(base, 'other'), hostId: 'local' };
  const roots = { codex: [join(base, 'codex', 'sessions'), join(base, 'codex', 'archived_sessions')], claude: [join(base, 'claude', 'projects')] };
  const codexDir = join(roots.codex[0], '2025', '01', '01');
  const claudeDir = join(roots.claude[0], 'workspace');
  await Promise.all([workspace.path, other.path, codexDir, claudeDir].map(dir => mkdir(dir, { recursive: true })));
  const directory = join(base, 'state');
  const handlers = new Map();
  let notifications = 0;
  const allowedCalls = [];
  const history = [];
  let focus = workspace;
  let focusedSession = null;
  let worker;
  const api = {
    settings,
    panels: { handle: (name, handle) => handlers.set(name, handle), post(name) {
      if (name === 'outline.changed') notifications++;
    } },
    commands: { register() {} },
    host: { async call(name, args) {
      allowedCalls.push(name);
      switch (name) {
        case 'workspace.readContext': return { workspaceId: focus.id };
        case 'workspace.list': return { workspaces: [workspace, other] };
        case 'agents.list': return { agents: [] };
        case 'agent.listSessions': return { sessions: history.filter(item => item.workspaceId === args.workspaceId) };
        case 'statusBar.update': return { ok: true };
        case 'editor.open': return { opened: true, path: args.path };
        default: throw new Error('Unexpected host call ' + name);
      }
    } }
  };
  async function activate() { worker = await createWorker(api, { directory, roots, pollInterval, readFocusedSession: async () => focusedSession }); }
  await activate();
  t.after(async () => { await worker(); await rm(base, { recursive: true, force: true }); });
  async function make(provider, owner = workspace, listed = true) {
    const sessionId = randomUUID();
    const file = provider === 'codex'
      ? join(codexDir, 'rollout-2025-01-01T11-20-22-' + sessionId + '.jsonl')
      : join(claudeDir, sessionId + '.jsonl');
    let previousId = null;
    async function prompt(text) {
      const id = randomUUID();
      if (provider === 'codex') {
        await appendFile(file,
          line({ type: 'event_msg', payload: { type: 'task_started', turn_id: id } }) +
          line({ type: 'event_msg', payload: { type: 'user_message', message: text } }));
      } else {
        await appendFile(file, line({ type: 'user', sessionId, cwd: owner.path,
          uuid: id, parentUuid: previousId, message: { role: 'user', content: text } }));
      }
      previousId = id;
    }
    if (provider === 'codex') await writeFile(file, line({ type: 'session_meta', payload: { id: sessionId, cwd: owner.path } }));
    await prompt('Write a guide');
    if (listed) history.push({ agent: provider, sessionId, title: 'Example', workspaceId: owner.id });
    return { id: { provider, sessionId }, file, prompt };
  }
  return {
    make, roots, directory, workspace, other, allowedCalls,
    notifications: () => notifications,
    call: async (method, args = {}) => {
      const reply = await handlers.get('outline.' + method)(args);
      assert.deepEqual(reply, JSON.parse(JSON.stringify(reply)), 'Orca panel replies must be JSON values');
      return reply;
    },
    switchTo: workspace => { focus = workspace; },
    focusSession: candidate => { focusedSession = candidate; },
    restart: async () => { await worker(); await activate(); }
  };
}

async function eventually(getValue, predicate) {
  const deadline = Date.now() + 3000;
  do {
    const value = await getValue();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the tracked snapshot');
}

for (const follow of [false, true]) {
  test((follow ? 'preview' : 'tracking') + ' notifies the panel of a new prompt and a later artifact before polling', async t => {
    const host = await setup(t, undefined, 60_000);
    const session = await host.make('codex');
    host.focusSession(session.id);
    if (follow) await host.call('get', {follow});
    else await host.call('start', session.id);

    let before = host.notifications();
    await session.prompt('By the way, write an appendix');
    await eventually(host.notifications, count => count > before);
    const prompt = (await host.call('get', {follow})).selected;
    assert.equal(prompt.turns.at(-1).prompt, 'By the way, write an appendix');
    assert.equal(prompt.graph.milestones.at(-1).kind, 'branch');

    before = host.notifications();
    await appendFile(session.file, line({type: 'event_msg', payload: {
      type: 'patch_apply_end', success: true, changes: {'appendix.md': {type: 'add'}}
    }}));
    await eventually(host.notifications, count => count > before);
    const receipt = (await host.call('get', {follow})).selected;
    assert.equal(receipt.turns.at(-1).artifacts[0].path, 'appendix.md');
    assert.equal(receipt.graph.milestones.at(-1).artifactRefs.length, 1);
    if (follow) await assert.rejects(stat(join(host.directory, 'tasks.json')), {code: 'ENOENT'});
  });
}

for (const provider of ['codex', 'claude']) {
  test(provider + ' tracks once, publishes without a panel, resumes after restart and obeys Stop', async t => {
    const host = await setup(t);
    const session = await host.make(provider);
    const initial = await host.call('start', session.id);
    assert.equal(initial.selected.turns[0].prompt, 'Write a guide');
    await host.call('start', session.id);
    const control = JSON.parse(await readFile(join(host.directory, 'tasks.json'), 'utf8'));
    assert.equal(control.tasks.length, 1);
    assert.equal(control.tasks[0].tracked, true);
    const snapshot = join(host.directory, provider + '-' + session.id.sessionId + '.json');
    const readTurns = async () => JSON.parse(await readFile(snapshot, 'utf8')).turns;
    await session.prompt('Revise the outline');
    await eventually(readTurns, turns => turns.length === 2);
    await host.restart();
    await session.prompt('Publish the guide');
    await eventually(readTurns, turns => turns.length === 3);
    await host.call('stop', session.id);
    await host.restart();
    await session.prompt('New topic');
    const stopped = await host.call('get');
    assert.equal(stopped.selected.tracked, false);
    assert.equal(stopped.selected.turns.length, 3);
    const before = await readFile(session.file);
    await host.call('start', session.id);
    assert.equal((await readTurns()).length, 4);
    assert.deepEqual(await readFile(session.file), before);
    assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
    assert.equal(host.allowedCalls.some(c => /send|resume|launch|interrupt/i.test(c)), false);
  });
}

test('manual binding verifies provider and workspace and never guesses across mixed candidates', async t => {
  const host = await setup(t);
  const codex = await host.make('codex');
  await host.make('claude');
  const manual = await host.make('claude', host.workspace, false);
  const foreign = await host.make('claude', host.other, false);
  assert.equal((await host.call('get')).selected, null);
  assert.equal((await host.call('bind', manual.id)).selected.sessionId, manual.id.sessionId);
  await assert.rejects(host.call('bind', foreign.id), /No local transcript matches/);
  await host.call('start', codex.id);
  host.switchTo(host.other);
  assert.equal((await host.call('get')).sessions.length, 0);
  await assert.rejects(host.call('start', codex.id), /not in the current workspace/);
  host.switchTo(host.workspace);
  assert.equal((await host.call('get')).selected.sessionId, codex.id.sessionId);
});

test('a partial final line and a replaced transcript never inject a foreign snapshot', async t => {
  const host = await setup(t);
  const session = await host.make('codex');
  await host.call('start', session.id);
  const snapshot = join(host.directory, 'codex-' + session.id.sessionId + '.json');
  const read = async () => JSON.parse(await readFile(snapshot, 'utf8'));
  await appendFile(session.file, line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn2' } }) +
    '{"type":"event_msg","payload":{"type":"user_message","message":"second"}');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await read()).turns.length, 1);
  await appendFile(session.file, '}\n');
  await eventually(read, state => state.turns.length === 2);
  const saved = await readFile(snapshot, 'utf8');
  const wrong = session.file + '.replacement';
  await writeFile(wrong, line({ type: 'session_meta', payload: { id: randomUUID(), cwd: host.workspace.path } }));
  await rename(wrong, session.file);
  await eventually(() => host.call('get'), model => Boolean(model.selected.error));
  assert.equal(await readFile(snapshot, 'utf8'), saved);
});

test('tracking follows writes to a replacement transcript before the fallback poll', async t => {
  const host = await setup(t, undefined, 60_000);
  const session = await host.make('codex');
  await host.call('start', session.id);
  const replacement = session.file + '.new';
  await writeFile(replacement, (await readFile(session.file, 'utf8')) + line({
    type: 'event_msg', payload: {type: 'task_complete', last_agent_message: 'Saved before rotation'}
  }));
  let before = host.notifications();
  await rename(replacement, session.file);
  await eventually(host.notifications, count => count > before);
  assert.equal((await host.call('get')).selected.turns[0].reply, 'Saved before rotation');

  before = host.notifications();
  await session.prompt('Continue after rotation');
  await eventually(host.notifications, count => count > before);
  assert.equal((await host.call('get')).selected.turns.at(-1).prompt, 'Continue after rotation');
});

test('opening a local file requires its turn receipt and resolves inside the workspace', async t => {
  const host = await setup(t);
  const session = await host.make('codex');
  const file = join(host.workspace.path, 'guide.md');
  await writeFile(file, '# Guide');
  await appendFile(session.file, line({ type: 'event_msg', payload: {
    type: 'patch_apply_end', success: true, changes: { 'guide.md': { type: 'add' }, '../other/notes.md': { type: 'add' } }
  } }));
  const { selected } = await host.call('start', session.id);
  const choice = { ...session.id, turnId: selected.turns[0].id, path: 'guide.md' };
  const opened = await host.call('openFile', choice);
  assert.equal(opened.opened, true);
  assert.equal(opened.path, 'guide.md');
  assert.equal((await stat(join(host.workspace.path, opened.path))).ino, (await stat(file)).ino);
  await assert.rejects(host.call('openFile', { ...choice, turnId: 'another-turn' }), /not an artifact/);
  await writeFile(join(host.other.path, 'notes.md'), '# Other');
  await assert.rejects(host.call('openFile', { ...choice, path: '../other/notes.md' }), /unavailable/);
  await rm(file);
  await assert.rejects(host.call('openFile', choice), /unavailable/);
});

test('restores a tracked Codex rollout moved into the archive while Orca was closed', async t => {
  const host = await setup(t);
  const session = await host.make('codex');
  const start = await host.call('start', session.id);
  const archive = host.roots.codex[1];
  await mkdir(archive);
  const moved = join(archive, 'rollout-2025-01-01-' + session.id.sessionId + '.jsonl');
  await rename(session.file, moved);
  await appendFile(moved, line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'archived' } }) +
    line({ type: 'event_msg', payload: { type: 'user_message', message: 'Archived' } }));
  await host.restart();
  const model = await eventually(() => host.call('get'), value => value.selected.turns.length === 2);
  assert.notEqual(start.selected.revision, model.selected.revision);
  assert.equal(JSON.parse(await readFile(join(host.directory, 'tasks.json'), 'utf8')).tasks[0].file, moved);
});

test('long outlines use bounded pages tied to one immutable revision', async t => {
  const host = await setup(t);
  const session = await host.make('claude');
  for (let index = 0; index < 200; index++) await session.prompt('Guide ' + index + ' ' + 'x'.repeat(1790));
  const { selected } = await host.call('start', session.id);
  assert.ok(selected.nextOffset > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(selected)) < 400 * 1024);
  const request = { ...session.id, revision: selected.revision, offset: selected.nextOffset };
  const last = await host.call('page', request);
  assert.equal(last.nextOffset, null);
  assert.equal(last.revision, selected.revision);
  assert.equal(new Set([...selected.turns, ...last.turns].map(turn => turn.id)).size, 201);
  await session.prompt('Another entry');
  await eventually(() => host.call('get'), value => value.selected.revision !== selected.revision);
  await assert.rejects(host.call('page', request), /outline changed/);
});

test('oversized artifact batches keep the turn usable and preserve every receipt on disk', async t => {
  const host = await setup(t);
  const session = await host.make('codex');
  const changes = {};
  for (let i = 0; i < 600; i++) changes['x'.repeat(320) + i + '.md'] = { type: 'add' };
  await appendFile(session.file, line({ type: 'event_msg', payload: { type: 'patch_apply_end', success: true, changes } }));
  const { selected } = await host.call('start', session.id);
  const [turn] = selected.turns;
  assert.ok(turn.omittedArtifactCount > 0);
  assert.equal(turn.artifacts.length + turn.omittedArtifactCount, 600);
  const snapshot = join(host.directory, 'codex-' + session.id.sessionId + '.json');
  assert.equal(JSON.parse(await readFile(snapshot, 'utf8')).turns[0].artifacts.length, 600);
  await session.prompt('Another turn');
  await eventually(() => host.call('get'), model => model.selected.nextOffset !== null || model.selected.turns.length === 2);
});

test('irrelevant appends leave the published snapshot alone and byte-range replay preserves Unicode offsets', async t => {
  const host = await setup(t);
  const session = await host.make('codex');
  await host.call('start', session.id);
  const snapshot = join(host.directory, 'codex-' + session.id.sessionId + '.json');
  const before = await stat(snapshot);
  await appendFile(session.file, line({ type: 'response_item', payload: { type: 'reasoning', content: '🌲'.repeat(14000) } }));
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal((await stat(snapshot)).ino, before.ino);
  await appendFile(session.file, line({ type: 'response_item', payload: {
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '🌻'.repeat(7000) + ' sample' }]
  } }));
  await eventually(() => host.call('get'), model => model.selected.turns[0].reply.includes('🌻'));
  await session.prompt('Next');
  const model = await eventually(() => host.call('get'), model => model.selected.turns.length === 2);
  assert.ok(model.selected.turns[0].reply.includes('🌻'));
});

for (const provider of ['codex', 'claude']) {
  test(provider + ' analyzes in the tracking task while the panel is elsewhere and restores its graph after restart', async t => {
    const gate = Promise.withResolvers();
    let inFlight = 0;
    let peak = 0;
    const model = await localModel(t, async body => {
      inFlight++;
      peak = Math.max(inFlight, peak);
      await gate.promise;
      inFlight--;
      const input = JSON.parse(body.messages[1].content);
      return {events: input.turns.filter(turn => turn.prompt.includes('sandwich')).map(turn =>
        ({turn: turn.turn, kind: 'branch', quote: 'sandwich'}))};
    });
    t.after(() => gate.resolve());
    const host = await setup(t, {get: async () => ({localModelEndpoint: model.endpoint, localModel: model.model}),
      onDidChange: () => ({dispose() {}})});
    const session = await host.make(provider);
    await session.prompt('How much is a sandwich?');
    await session.prompt('Thank you.');
    const start = await host.call('start', session.id);
    assert.equal(start.selected.analysisStatus, 'pending');
    assert.equal(start.selected.graph.milestones[0].kind, 'goal');
    await eventually(async () => model.requests.length, length => length === 1);
    host.switchTo(host.other);
    await session.prompt('Continue writing the guide.');
    const source = await readFile(session.file);
    const file = join(host.directory, provider + '-' + session.id.sessionId + '.json');
    const read = async () => JSON.parse(await readFile(file, 'utf8'));
    const facts = await eventually(read, snapshot => snapshot.turns.length === 4);
    gate.resolve();
    const graphFile = file.replace(/\.json$/, '.graph.json');
    await eventually(async () => JSON.parse(await readFile(graphFile, 'utf8').catch(() => 'null')),
      result => result?.factRevision === facts.revision);
    assert.equal(model.requests.length, 2);
    assert.equal(peak, 1);
    host.switchTo(host.workspace);
    const accepted = (await host.call('get')).selected;
    assert.equal(accepted.analysisStatus, 'ready');
    assert.equal(accepted.analyzedThroughTurn, facts.turns[2].id);
    assert.deepEqual(accepted.graph.milestones.map(node => node.kind), ['goal', 'branch']);
    const turn = await host.call('turn', {...session.id, turnId: facts.turns[1].id, revision: facts.revision});
    assert.equal(turn.prompt, 'How much is a sandwich?');
    await host.restart();
    const restored = (await host.call('get')).selected;
    assert.deepEqual(restored.graph, accepted.graph);
    assert.equal(model.requests.length, 2);
    assert.deepEqual(await readFile(session.file), source);
  });
}

test('follow previews the exact focused session without a subscription and retains the manual pin', async t => {
  const model = await localModel(t, async () => ({events: []}));
  const host = await setup(t, {get: async () => ({localModelEndpoint: model.endpoint, localModel: model.model}),
    onDidChange: () => ({dispose() {}})});
  const first = await host.make('codex');
  const second = await host.make('claude', host.workspace, false);
  await second.prompt('By the way, where is the appendix?');
  const firstPr = 'https://github.com/example/guide/pull/1';
  const secondPr = 'https://github.com/example/guide/pull/2';
  await appendFile(first.file, line({ type: 'response_item', payload: { type: 'function_call',
    call_id: 'publish', name: 'mcp__github__create_pull_request', arguments: '{}' } }) +
    line({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'publish',
      output: JSON.stringify({ html_url: firstPr }) } }));
  const claudePrompt = JSON.parse((await readFile(second.file, 'utf8')).trim().split('\n').at(-1));
  const assistantId = randomUUID();
  await appendFile(second.file, line({ type: 'assistant', parentUuid: claudePrompt.uuid, uuid: assistantId,
    sessionId: second.id.sessionId, cwd: host.workspace.path, message: { role: 'assistant',
      content: [{ type: 'tool_use', id: 'publish', name: 'Bash', input: { command: 'gh pr create' } }] } }) +
    line({ type: 'user', parentUuid: assistantId, uuid: randomUUID(), sessionId: second.id.sessionId,
      cwd: host.workspace.path, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'publish',
        content: secondPr }] } }));
  await host.restart();
  await host.call('select', first.id);
  const before = await readFile(join(host.directory, 'tasks.json'), 'utf8');
  const follow = {follow: true};
  host.focusSession(first.id);
  const firstView = (await host.call('get', follow)).selected;
  assert.equal(firstView.sessionId, first.id.sessionId);
  assert.deepEqual(firstView.turns.flatMap(turn => turn.artifacts.map(a => a.url)), [firstPr]);
  host.focusSession(second.id);
  const {selected} = await host.call('get', follow);
  assert.equal(selected.sessionId, second.id.sessionId);
  assert.equal(selected.tracked, false);
  assert.deepEqual(selected.graph.milestones.map(node => node.kind), ['goal','branch']);
  assert.equal(selected.analysisStatus, 'rules');
  assert.deepEqual(selected.turns.flatMap(turn => turn.artifacts.map(a => a.url)), [secondPr]);
  const args = {...follow, ...second.id, revision: selected.revision, turnId: selected.turns[1].id};
  assert.equal((await host.call('turn', args)).prompt, 'By the way, where is the appendix?');
  assert.equal((await host.call('page', {...args, offset: 1})).turns.length, 1);
  assert.equal((await host.call('graphPage', {...args, revision: selected.graph.revision, offset: 1})).milestones.length, 1);
  await second.prompt('Back to the main task.');
  assert.equal((await host.call('get', follow)).selected.turns.length, 3);
  assert.equal((await host.call('get')).selected.sessionId, first.id.sessionId);
  assert.equal(await readFile(join(host.directory, 'tasks.json'), 'utf8'), before);
  await assert.rejects(stat(join(host.directory, 'claude-' + second.id.sessionId + '.json')), {code:'ENOENT'});
  assert.equal(model.requests.length, 0);
  host.focusSession(null);
  const unknown = await host.call('get', follow);
  assert.equal(unknown.sessions.length, 1);
  assert.equal(unknown.selected, null);
  assert.match(unknown.message, /session/i);
  await assert.rejects(host.call('start', {...second.id, ...follow}), /current tab/i);
  host.focusSession(second.id);
  host.switchTo(host.other);
  const foreign = await host.call('get', follow);
  assert.equal(foreign.selected, null);
  assert.deepEqual(foreign.sessions, []);
});

test('follow validates document receipts and preserves the stopped snapshot and manual pin', async t => {
  const host = await setup(t);
  const active = await host.make('codex');
  const pinned = await host.make('claude');
  await host.call('select', pinned.id);
  await writeFile(join(host.workspace.path, 'guide.md'), '# Guide');
  await appendFile(active.file, line({type:'event_msg', payload:{type:'patch_apply_end',
    success:true, changes:{'guide.md': {type:'add'}}}}));
  host.focusSession(active.id);
  const args = {...active.id, follow:true};
  const source = (await host.call('get', args)).selected.turns[0];
  const file = {...args, turnId:source.id, path:'guide.md'};
  assert.equal((await host.call('openFile', file)).path, 'guide.md');
  host.focusSession(pinned.id);
  await assert.rejects(host.call('openFile', file), /current tab/i);
  host.focusSession(active.id);
  assert.equal((await host.call('start', args)).selected.tracked, true);
  assert.equal((await host.call('get')).selected.sessionId, pinned.id.sessionId);
  assert.equal((await host.call('stop', args)).selected.tracked, false);
  await active.prompt('After Stop');
  assert.equal((await host.call('get', args)).selected.turns.length, 1);
});
