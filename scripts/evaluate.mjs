import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { analyzeOutline } from '../src/branches.mjs';
import { parseTranscript } from '../src/transcript.mjs';

export function replay(provider, sample) {
  const id = sample.case;
  const rows = [];
  if (provider === 'codex') {
    rows.push({type: 'session_meta', payload: {id, cwd: '/example'}});
    for (const [i, prompt] of sample.prompts.entries()) {
      const turn = id + '-' + i;
      rows.push({type: 'event_msg', payload: {type: 'user_message', turn_id: turn, message: prompt}},
        {type: 'event_msg', payload: {type: 'task_complete', turn_id: turn}});
    }
  } else {
    let parent = null;
    for (const [i, prompt] of sample.prompts.entries()) {
      const turn = id + '-' + i;
      rows.push({type: 'user', uuid: turn, parentUuid: parent, sessionId: id, cwd: '/example', message: {content: prompt}},
        {type: 'assistant', uuid: turn + '-reply', parentUuid: turn, sessionId: id, cwd: '/example',
          message: {content: [{type:'text', text:'Understood.'}], stop_reason:'end_turn'}});
      parent = turn + '-reply';
    }
  }
  return parseTranscript(provider, rows, id).turns;
}

function matches(expected, actual) {
  const remaining = new Set(expected);
  let found = 0;
  for (const position of actual) {
    const nearest = [...remaining].sort((a, b) => Math.abs(a - position) - Math.abs(b - position))[0];
    if (Math.abs(nearest - position) <= 1) {
      remaining.delete(nearest);
      found++;
    }
  }
  return found;
}

export async function evaluate(settings = {}, file = new URL('../examples/branch-replays.json', import.meta.url)) {
  const corpus = JSON.parse(await readFile(file, 'utf8'));
  const results = {};
  for (const provider of ['codex', 'claude']) {
    const report = {sessions: 0, expected: 0, predicted: 0, matched: 0, inventedMerges: 0, disagreements: []};
    for (const sample of corpus[provider]) {
      const turns = replay(provider, sample);
      if (turns.length !== sample.prompts.length) throw new Error('Replay lost a source turn in ' + sample.case);
      const graph = await analyzeOutline(turns, settings);
      const positions = kind => graph.milestones.filter(node => node.kind === kind)
        .map(node => turns.findIndex(turn => turn.id === node.turnRefs[0]));
      const actual = positions('branch');
      const found = matches(sample.branches, actual);
      report.sessions++;
      report.expected += sample.branches.length;
      report.predicted += actual.length;
      report.matched += found;
      report.inventedMerges += positions('merge').filter(position => !sample.merges?.includes(position)).length;
      if (found !== actual.length || found !== sample.branches.length) report.disagreements.push(sample.case);
    }
    results[provider] = {...report, precision: report.predicted ? report.matched / report.predicted : null,
      recall: report.expected ? report.matched / report.expected : null};
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = await evaluate({endpoint: process.env.OUTLINE_MODEL_ENDPOINT, model: process.env.OUTLINE_MODEL}, process.argv[2]);
  console.log(JSON.stringify(results, null, 2));
}
