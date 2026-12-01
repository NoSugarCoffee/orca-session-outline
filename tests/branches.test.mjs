import assert from 'node:assert/strict';
import { localModel } from './support/local-model.mjs';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { analyzeOutline, buildOutline, createOutlineQueue } from '../src/branches.mjs';

function turn(id, prompt, extra = {}) {
  return { id, prompt, reply: '', complete: true, artifacts: [], ...extra };
}

const guide = {kind: 'document', action: 'created', title: 'Guide', path: 'docs/guide.md'};
const change = {kind: 'pull-request', action: 'created', title: 'Repair', url: 'https://example.org/review/4'};

test('the factual outline stays sparse as the user clarifies one goal', () => {
  const turns = [
    turn('a', 'Publish a field guide.'),
    turn('b', 'What about the diagrams?'),
    turn('c', 'Use the blue palette.'),
    turn('d', 'Write the guide.', {artifacts: [guide]}),
  ];
  const graph = buildOutline(turns);
  assert.equal(graph.goal, turns[0].prompt);
  assert.deepEqual(graph.milestones.map(n => n.kind), ['goal', 'artifact']);
  assert.deepEqual(graph.milestones[1].artifactRefs, [{turnId: 'd', index: 0}]);
  assert.equal(graph.throughTurn, 'd');
});

test('a nested parked topic ends on its own lane; only the incorporated result merges', async () => {
  const turns = JSON.parse(await readFile(new URL('../examples/field-guide.json', import.meta.url), 'utf8'));
  const nodes = buildOutline(turns).milestones;
  assert.deepEqual(nodes.map(n => [n.kind, n.lane]), [
    ['goal', 0], ['branch', 1], ['branch', 2], ['park', 2], ['artifact', 1], ['merge', 0],
  ]);
  assert.deepEqual(nodes[2].parents, [nodes[1].id]);
  assert.deepEqual(nodes[4].parents, [nodes[1].id]);
  assert.deepEqual(nodes[5].parents, [nodes[0].id, nodes[4].id]);
  assert.deepEqual(nodes[4].artifactRefs, [{turnId: 'change', index: 0}]);
  assert.deepEqual(nodes.map(n => n.turnRefs), turns.map(t => [t.id]));
});

test('returning to the goal does not imply an integration', () => {
  const nodes = buildOutline([
    turn('a', 'Sketch the schema.'), turn('b', 'Unrelated question: can we export CSV?'),
    turn('c', 'Back to the main task.'), turn('d', 'Keep the same schema.'),
  ]).milestones;
  assert.deepEqual(nodes.at(-1).parents, [nodes[0].id]);
  assert.equal(nodes.at(-1).kind, 'return');
});

test('no active topic means a mention of merging cannot fabricate a join', () => {
  const nodes = buildOutline([turn('a', 'Review the parser.'), turn('b', 'Merge this into the main task.')]).milestones;
  assert.equal(nodes.length, 1);
});

test('local classifications cite their source and cannot create artifact links', async t => {
  const config = await localModel(t, () => ({events:[{turn:1, kind:'branch', quote:'the cafeteria menu'}]}));
  const turns = [turn('a', 'Repair the queue.'), turn('b', 'Is the cafeteria menu online?'), turn('c', 'Open a change.', {artifacts:[change]})];
  const graph = await analyzeOutline(turns, config);
  assert.equal(graph.mode, 'local');
  assert.deepEqual(graph.milestones.map(n => n.lane), [0,1,1]);
  assert.deepEqual(graph.milestones.at(-1).artifactRefs, [{turnId:'c',index:0}]);
  assert(!JSON.stringify(config.requests).includes('https://example.org'));
  assert(!('tools' in config.requests[0]));
  await analyzeOutline(turns, {...config, previous:graph});
  assert.equal(config.requests.length, 1);
});

test('model references outside the supplied transcript are refused', async t => {
  const config = await localModel(t, () => ({events:[{turn:0, kind:'branch', quote:'not present'}]}));
  await assert.rejects(analyzeOutline([turn('a','Make a map.')], config), /evidence|quote/i);
});

test('inference accepts only loopback endpoints and never follows redirects', async t => {
  const turns=[turn('a','Make a map.')];
  await assert.rejects(analyzeOutline(turns,{endpoint:'https://example.org/v1/chat/completions',model:'mock'}), /loopback/i);
  const config=await localModel(t,(_body,_req,res)=>{
    res.writeHead(307, {Location:'http://example.org/v1/chat/completions'}); res.end();
  });
  await assert.rejects(analyzeOutline(turns,config));
});

test('an incomplete update needs no inference until a completed turn arrives', async t => {
  const config=await localModel(t,()=>({events:[]}));
  const turns=[turn('a','Plan the migration.', {complete:false})];
  await analyzeOutline(turns,config);
  assert.equal(config.requests.length,0);
  await analyzeOutline([{...turns[0],complete:true}],config);
  assert.equal(config.requests.length,1);
});

test('the same task coalesces revisions and stops without publishing stale analysis', async () => {
  const requests=[];
  const published=[];
  const queue=createOutlineQueue({
    analyze(turns, {signal}) {
      return new Promise(resolve => requests.push({turns,signal,resolve}));
    },
    publish(revision, graph) { published.push([revision, graph]); },
  });
  queue.update('1', [], {});
  queue.update('2', [], {});
  queue.update('3', [], {});
  assert.equal(requests.length,1);
  requests[0].resolve('old');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests.length,2);
  assert.deepEqual(published,[]);
  requests[1].resolve('latest');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(published,[['3','latest']]);
  queue.update('4', [], {});
  queue.stop();
  assert(requests[2].signal.aborted);
  requests[2].resolve('discard');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(published.length,1);
});

test('bounded requests backfill a long session and reuse only unchanged evidence after a fork', async t => {
  const config = await localModel(t, body => {
    const {turns} = JSON.parse(body.messages[1].content);
    return {events: turns.filter(turn => turn.prompt.startsWith('Locate')).map(turn => ({
      turn: turn.turn, kind: 'branch', quote: 'Locate'
    }))};
  });
  const turns = Array.from({length: 65}, (_, index) =>
    turn(String(index), index === 30 ? 'Locate the meeting room.' : 'Review the guide. ' + 'x'.repeat(600),
      {reply: 'y'.repeat(400)}));
  const graph = await analyzeOutline(turns, config);
  assert.equal(config.requests.length, 3);
  const batches = config.requests.map(req => JSON.parse(req.messages[1].content));
  assert.deepEqual(batches.map(batch => batch.turns.length), [24, 24, 17]);
  assert(batches.every(batch => batch.context.length <= 3 &&
    batch.turns.every(turn => turn.prompt.length <= 500 && turn.reply.length <= 300)));
  assert.equal(graph.analysis.throughTurn, '64');
  assert.equal(graph.milestones[1].kind, 'branch');
  const fork = turns.slice(0, 33);
  fork[30] = turn('30', 'Review the guide.');
  assert.equal(buildOutline(fork, graph).milestones.length, 1);
  const revised = await analyzeOutline(fork, {...config, previous: graph});
  assert.equal(revised.milestones.length, 1);
  assert.equal(config.requests.length, 4);
  assert.equal(JSON.parse(config.requests.at(-1).messages[1].content).turns.length, 3);
});

test('classification proposals cannot add parents or destinations', async t => {
  const config = await localModel(t, () => ({events:[{
    turn: 1, kind: 'branch', quote: 'Where', parents: ['future'], url: 'https://example.org/fabrication'
  }]}));
  await assert.rejects(analyzeOutline([turn('one', 'Test imports.'), turn('two', 'Where is lunch?')], config));
});

test('a nested return to the previous topic resumes its parent lane', () => {
  const graph = buildOutline([
    turn('a', 'Review delivery.'), turn('b', 'Side topic: retries.'),
    turn('c', 'Side topic: timeouts.'), turn('d', 'Back to the previous topic.')
  ]);
  assert.deepEqual(graph.milestones.at(-1).parents, ['turn:b']);
  assert.equal(graph.milestones.at(-1).lane, 1);
});

test('a nested result can be incorporated directly into the main task', () => {
  const graph = buildOutline([
    turn('a', 'Review delivery.'), turn('b', 'Side topic: retries.'),
    turn('c', 'Side topic: timeouts.'), turn('d', 'Merge this finding into the main task.')
  ]);
  assert.deepEqual(graph.milestones.at(-1).parents, ['turn:a', 'turn:c']);
  assert.equal(graph.milestones.at(-1).lane, 0);
});

test('an explicit, named park corroborates an earlier question and retains both source references', () => {
  const turns = [turn('a', 'Repair the message queue.'), turn('b', 'How much does a train ticket cost?')];
  assert.equal(buildOutline(turns).milestones.length, 1);
  const graph = buildOutline([...turns, turn('c', 'Defer the train ticket question.')]);
  assert.deepEqual(graph.milestones.map(node => node.kind), ['goal', 'branch', 'park']);
  assert.deepEqual(graph.milestones[1].turnRefs, ['b', 'c']);
});

test('a repeated main objective prevents a named return from classifying its own clarification as a detour', () => {
  const graph = buildOutline([turn('a', 'Repair the data queue.'), turn('b', 'Does the queue accept duplicate keys?'),
    turn('c', 'Back to the data queue.')]);
  assert.deepEqual(graph.milestones.map(node => node.kind), ['goal']);
});

test('an unavailable model retries three times with increasing delays and then stays idle', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let failures = 0;
  const queue = createOutlineQueue({
    async analyze() { throw new Error('busy'); },
    async publish() { assert.fail('failed revisions cannot publish'); },
    onError() { failures++; }
  });
  queue.update('one', [], {});
  await new Promise(resolve => setImmediate(resolve));
  for (const delay of [1000, 2000, 4000]) {
    const before = failures;
    t.mock.timers.tick(delay - 1);
    assert.equal(failures, before);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(failures, before + 1);
  }
  t.mock.timers.tick(100000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(failures, 4);
  queue.stop();
});
