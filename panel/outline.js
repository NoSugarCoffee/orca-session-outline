const host = window.orca;
const sessions = document.querySelector('#sessions');
const track = document.querySelector('#track');
const notice = document.querySelector('#notice');
const timeline = document.querySelector('#timeline');
let view;
let version = 0;
let busy = false;
let reading = false;
let workspaceId;
let fingerprint = '';

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function sessionKey(session) {
  return JSON.stringify([session.provider, session.sessionId]);
}

function localTime(time) {
  const date = new Date(time);
  return time && Number.isFinite(date.getTime()) ? date.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'}) : '';
}

function artifactControl(artifact, turnId, selected) {
  let target;
  try { target = new URL(artifact.url); } catch { /* Local artifacts have a path. */ }
  const remote = target && ['https:', 'http:'].includes(target.protocol);
  if (!remote && !artifact.path) return element('span', artifact.title);
  const control = element(remote ? 'a' : 'button', '', 'asset');
  const number = remote && target.pathname.match(/\/(\d+)\/?$/)?.[1];
  const types = {'pull-request': 'PR', 'merge-request': 'MR', document: 'Document'};
  const label = types[artifact.kind] || 'Artifact';
  const caption = element('span', artifact.title || artifact.path || target.href);
  const tag = element('small', label + (artifact.kind !== 'document' && number ? ' #' + number : ''), 'asset-kind');
  caption.prepend(tag);
  control.append(caption);
  const mark = element('span', '↗');
  mark.setAttribute('aria-hidden', 'true');
  control.append(mark);
  if (remote) {
    control.href = target.href;
    control.target = '_blank';
    control.rel = 'noopener noreferrer';
  }
  control.addEventListener('click', async event => {
    event.preventDefault();
    try {
      if (remote) {
        const result = await host.host.call('shell.openExternal', {url: target.href});
        if (!result.opened && result.reason !== 'cancelled') notice.textContent = 'Orca could not open the link.';
      } else {
        await host.plugin.request('outline.openFile', {provider: selected.provider, sessionId: selected.sessionId, turnId, path: artifact.path});
      }
    } catch (error) { notice.textContent = error.message || 'Could not open this artifact.'; }
  });
  return control;
}

function source(turn, index, expanded) {
  const detail = document.createElement('details');
  detail.dataset.turn = turn.id;
  detail.open = expanded.has(turn.id);
  detail.append(element('summary', 'Turn ' + (index + 1)), element('p', turn.prompt));
  if (turn.omittedArtifactCount) {
    detail.append(element('p', turn.omittedArtifactCount + ' more artifact links are recorded in the local transcript.'));
  }
  return detail;
}

function renderTimeline(selected, expanded) {
  const turns = selected.turns || [];
  document.querySelector('#goal').textContent = turns[0]?.prompt?.split('\n')[0]?.slice(0, 180) || 'Waiting for the first prompt';
  const nodes = [];
  turns.forEach((turn, index) => {
    const artifacts = turn.artifacts || [];
    if (index && !artifacts.length) return;
    const row = document.createElement('li');
    row.append(element('div', [localTime(turn.time), index === 0 ? 'Goal' : 'Output'].filter(Boolean).join(' · '), 'meta'));
    for (const artifact of artifacts) row.append(artifactControl(artifact, turn.id, selected));
    row.append(source(turn, index, expanded));
    nodes.push(row);
  });
  timeline.replaceChildren(...nodes);
}

function render(next) {
  const stamp = JSON.stringify(next);
  if (fingerprint === stamp) return;
  const selected = next.selected;
  const sameSession = selected && view?.selected && sessionKey(selected) === sessionKey(view.selected);
  const expanded = new Set(sameSession ? [...timeline.querySelectorAll('details[open]')].map(item => item.dataset.turn) : []);
  fingerprint = stamp;
  view = next;
  const choices = next.sessions || [];
  const options = choices.map(candidate => {
    const provider = candidate.provider === 'claude' ? 'Claude Code' : 'Codex';
    const title = candidate.title && candidate.title !== candidate.sessionId ? candidate.title : 'Session';
    return new Option(provider + ' · ' + title + ' · ' + candidate.sessionId.slice(0, 8), sessionKey(candidate));
  });
  sessions.replaceChildren(new Option(choices.length ? 'Choose a session' : 'No sessions found', ''), ...options);
  sessions.value = selected ? sessionKey(selected) : '';
  sessions.disabled = busy || !choices.length;
  track.hidden = !selected;
  track.disabled = busy;
  track.textContent = selected?.tracked ? 'Stop tracking' : 'Track session';
  document.querySelector('#tracking').textContent = selected?.tracked ? 'Tracking' : '';
  document.querySelector('#outline').hidden = !selected || (!selected.tracked && !selected.turns?.length);
  notice.textContent = selected?.error || next.message || (!selected ? (choices.length ? 'Select a session in this workspace.' : 'Open a local Codex or Claude Code session in this workspace.') : (!selected.tracked && !selected.turns?.length ? 'Start tracking to see milestones.' : ''));
  if (selected) renderTimeline(selected, expanded);
}

async function completeView(next, request) {
  const selected = next.selected;
  const previous = view?.selected;
  if (selected?.revision && previous?.revision === selected.revision && sessionKey(previous) === sessionKey(selected)) {
    selected.turns = previous.turns;
    return next;
  }
  let offset = selected?.nextOffset;
  while (offset != null && request === version) {
    const page = await host.plugin.request('outline.page', {
      provider: selected.provider, sessionId: selected.sessionId, revision: selected.revision, offset
    });
    if (page.revision !== selected.revision || (page.nextOffset != null && page.nextOffset <= offset)) {
      throw new Error('The outline changed. Refreshing…');
    }
    selected.turns.push(...page.turns);
    offset = page.nextOffset;
  }
  return next;
}

async function refresh() {
  if (!host || busy || reading) return;
  reading = true;
  const request = version;
  try {
    const next = await completeView(await host.plugin.request('outline.get', {}), request);
    if (request === version) render(next);
  } catch (error) { if (request === version) notice.textContent = error.message || 'Could not read this workspace.'; }
  finally { reading = false; if (request !== version && !busy) void refresh(); }
}

async function act(name, input) {
  if (busy) return;
  busy = true;
  const request = ++version;
  sessions.disabled = track.disabled = true;
  try {
    const next = await completeView(await host.plugin.request(name, input), request);
    busy = false;
    if (request !== version) { void refresh(); return; }
    fingerprint = '';
    render(next);
  } catch (error) {
    busy = false;
    sessions.disabled = !view?.sessions?.length;
    track.disabled = false;
    notice.textContent = error.message || 'The session action failed.';
  }
}

sessions.addEventListener('change', () => {
  if (!sessions.value) { if (view?.selected) sessions.value = sessionKey(view.selected); return; }
  const [provider, sessionId] = JSON.parse(sessions.value);
  void act('outline.select', {provider, sessionId});
});
track.addEventListener('click', () => {
  const {provider, sessionId, tracked} = view.selected;
  void act(tracked ? 'outline.stop' : 'outline.start', {provider, sessionId});
});

document.querySelector('#bind').addEventListener('submit', async event => {
  event.preventDefault();
  const provider = document.querySelector('#provider').value;
  const sessionId = document.querySelector('#session-id').value.trim();
  await act('outline.bind', {provider, sessionId});
  if (view?.selected && sessionKey(view.selected) === sessionKey({provider, sessionId})) {
    document.querySelector('#lookup').open = false;
  }
});

if (host) {
  host.on('workspace.changed', payload => {
    const id = payload?.context?.workspaceId;
    if (id !== workspaceId) {
      workspaceId = id;
      version++;
      render({sessions: [], selected: null, message: 'Looking for local sessions…'});
    }
    void refresh();
  });
  host.plugin.on('outline.changed', () => { void refresh(); });
  void refresh();
  setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
} else {
  notice.textContent = 'Open Session Outline in Orca to track a session.';
}
