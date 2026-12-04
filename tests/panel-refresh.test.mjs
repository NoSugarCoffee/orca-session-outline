import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../panel/outline.js', import.meta.url), 'utf8');

async function openPanel() {
  const nodes = new Map();
  function node(selector) {
    if (!nodes.has(selector)) nodes.set(selector, Object.assign(new EventTarget(), {replaceChildren() {}}));
    return nodes.get(selector);
  }
  const events = new Map();
  const on = (name, callback) => events.set(name, callback);
  const requests = [];
  const document = Object.assign(new EventTarget(), {querySelector: node, hidden: false});
  const host = {
    on,
    host: {call: async () => ({value: false})},
    plugin: {on, request(name) {
      const pending = Promise.withResolvers();
      requests.push({name, ...pending});
      return pending.promise;
    }}
  };
  runInNewContext(script, {
    window: {orca: host},
    document,
    Option: class {}, ResizeObserver: class {observe() {}},
    setTimeout() {} // Hold the fallback poll so only a delivered change can refresh the panel.
  });
  await settle();
  return {node, events, requests, document};
}

test('holds a pending change while hidden and refreshes when the panel is visible', async () => {
  const {document, events, requests, node} = await openPanel();
  const changed = events.get('outline.changed');
  changed();
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  reply(requests[0], 'Before the update');
  await settle();
  changed();
  assert.equal(requests.length, 1, 'a hidden preview should stay idle');
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(requests.length, 2);
  reply(requests[1], 'Latest update');
  await settle();
  assert.equal(node('#notice').textContent, 'Latest update');
  assert.equal(requests.length, 2);
});

function reply(request, message) {
  request.resolve({sessions: [], selected: null, message});
}

for (const pending of ['read', 'selection']) {
  test('refreshes once for changes received during a pending ' + pending, async () => {
    const {node, events, requests} = await openPanel();
    if (pending === 'selection') {
      reply(requests[0], 'Ready');
      await settle();
      const picker = node('#sessions');
      picker.value = JSON.stringify(['codex', 'example']);
      picker.dispatchEvent(new Event('change'));
    }
    const count = requests.length;
    const current = requests.at(-1);
    assert.equal(current.name, pending === 'read' ? 'outline.get' : 'outline.select');
    const changed = events.get('outline.changed');
    changed();
    changed();
    assert.equal(requests.length, count, 'a read must wait for the current request');
    reply(current, 'Before the update');
    await settle();
    assert.equal(requests.length, count + 1, 'a missed notification must start a single follow-up read');
    assert.equal(requests.at(-1).name, 'outline.get');
    reply(requests.at(-1), 'Latest update');
    await settle();
    assert.equal(node('#notice').textContent, 'Latest update');
    assert.equal(requests.length, count + 1);
  });
}
