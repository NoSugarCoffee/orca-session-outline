import assert from 'node:assert/strict';
import test from 'node:test';
import { OutlineAnalysis, graphPage } from '../src/analysis.mjs';
import { buildOutline } from '../src/branches.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const turns = [{id: 'a', prompt: 'Review the colors.', complete: true, artifacts: []}];
const source = {revision: 'r1', turns};
const settings = {endpoint: 'http://127.0.0.1/api', model: 'test'};
const rules = {endpoint: '', model: ''};

function runner() {
  const disk = new Map();
  const requests = [];
  const analysis = new OutlineAnalysis({
    async load(key) { return disk.get(key); },
    async save(key, value) { disk.set(key, value); },
    serialize: operation => operation(),
    changed() {},
    analyze(input, options) {
      return new Promise((resolve, reject) => requests.push({input, options, resolve, reject}));
    }
  });
  return {analysis, disk, requests};
}

test('facts publish before inference and accepted results survive stop and restart', async () => {
  const {analysis, requests, disk} = runner();
  await analysis.update('codex/session', source, settings);
  const immediate = await analysis.view('codex/session', source);
  assert.equal(immediate.analysisStatus, 'pending');
  assert.equal(immediate.graph.milestones[0].title, turns[0].prompt);
  const graph = {...buildOutline(turns), mode: 'local', analysis: {throughTurn: 'a', records: []}};
  requests[0].resolve(graph);
  await flush();
  const accepted = await analysis.view('codex/session', source);
  assert.equal(accepted.analysisStatus, 'ready');
  assert.equal(accepted.analyzedThroughTurn, 'a');
  assert(!('analysis' in accepted.graph));
  assert.equal(disk.size, 1);
  analysis.stop('codex/session');
  assert.deepEqual(await analysis.view('codex/session', source), accepted);
  await analysis.update('codex/session', source, settings);
  assert.equal(requests.length, 1);
  analysis.close();
});

test('settings changes cancel the old request and no late output can overwrite the factual graph', async () => {
  const {analysis, requests, disk} = runner();
  await analysis.update('claude/session', source, settings);
  await analysis.update('claude/session', source, rules);
  assert(requests[0].options.signal.aborted);
  requests[0].resolve(buildOutline(turns));
  await flush();
  assert.equal(disk.size, 0);
  assert.equal((await analysis.view('claude/session', source)).analysisStatus, 'rules');
  analysis.close();
});

test('a classifier failure leaves factual milestones accessible', async () => {
  const {analysis, requests} = runner();
  await analysis.update('codex/session', source, settings);
  requests[0].reject(new Error('unavailable'));
  await flush();
  const result = await analysis.view('codex/session', source);
  assert.equal(result.analysisStatus, 'unavailable');
  assert.equal(result.graph.mode, 'rules');
  assert.equal(result.graph.milestones[0].title, turns[0].prompt);
  analysis.close();
});

test('large milestone histories page on stable offsets', () => {
  const all = Array.from({length: 1500}, (_, i) => ({...turns[0], id: String(i), prompt: 'Decision: choose ' + i}));
  const graph = buildOutline(all);
  let offset = 0;
  const milestones = [];
  do {
    const page = graphPage(graph, offset);
    assert(Buffer.byteLength(JSON.stringify(page)) < 70 * 1024);
    milestones.push(...page.milestones);
    offset = page.nextOffset;
  } while (offset !== null);
  assert.deepEqual(milestones, graph.milestones);
});

test('a single milestone with thousands of receipts keeps a bounded prefix of references', () => {
  const artifacts = Array.from({length: 5000}, (_, id) =>
    ({kind: 'document', action: 'created', title: 'Guide ' + id, path: 'docs/' + id + '.md'}));
  const graph = buildOutline([{...turns[0], artifacts}]);
  const page = graphPage(graph);
  assert(Buffer.byteLength(JSON.stringify(page)) < 66 * 1024);
  const projected = page.milestones[0];
  assert(projected.omittedArtifactCount > 0);
  assert.equal(projected.omittedArtifactCount + projected.artifactRefs.length, artifacts.length);
  assert.deepEqual(projected.artifactRefs, graph.milestones[0].artifactRefs.slice(0, projected.artifactRefs.length));
});
