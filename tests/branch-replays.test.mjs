import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../scripts/evaluate.mjs';

test('both provider replays preserve the labeled explicit branch starts', async () => {
  const results = await evaluate();
  for (const provider of ['codex', 'claude']) {
    assert.equal(results[provider].sessions, 12);
    assert.equal(results[provider].precision, 1);
    assert.equal(results[provider].inventedMerges, 0);
    assert(results[provider].recall >= 0.8);
  }
});

test('independently labeled holdout replays identify starts without inventing merges', async () => {
  const file = new URL('../examples/branch-holdout.json', import.meta.url);
  const result = await evaluate({}, file);
  for (const provider of ['codex', 'claude']) {
    const sample = result[provider];
    assert.equal(sample.sessions, 4);
    assert.equal(sample.inventedMerges, 0);
    assert.equal(sample.matched, sample.expected);
    assert.equal(sample.matched, sample.predicted);
  }
});
