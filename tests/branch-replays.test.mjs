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
