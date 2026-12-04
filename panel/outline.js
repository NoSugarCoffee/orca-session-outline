const host = window.orca;
const sessions = document.querySelector('#sessions');
const track = document.querySelector('#track');
const follow = document.querySelector('#follow-tab');
const notice = document.querySelector('#notice');
const timeline = document.querySelector('#timeline');
let view;
let version = 0;
let busy = false;
let reading = false;
let changePending = false;
let workspaceId;
let initialized = false;
let preferenceWrite = Promise.resolve();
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
        await host.plugin.request('outline.openFile', {provider: selected.provider, sessionId: selected.sessionId, turnId, path: artifact.path, follow: follow.checked});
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

const mainOnly = document.querySelector('#main-only');
const showDeep = document.querySelector('#show-deep');
const rails = document.querySelector('#rails');
let drawn = [];
const laneColors = ['var(--green)', 'var(--amber)', 'var(--violet)', 'var(--blue)'];

function railShape(tag, attributes) {
  const shape = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) shape.setAttribute(key, value);
  return shape;
}

function drawRails() {
  const top = timeline.getBoundingClientRect().top;
  const points = new Map();
  const paths = [];
  const dots = [];
  const maxLane = drawn.reduce((max, entry) => Math.max(max, entry.item.lane), 0);
  const width = rails.clientWidth || 52;
  const step = Math.min(17, (width - 12) / Math.max(1, maxLane));
  for (const {item, row} of drawn) {
    const x = 6 + item.lane * step;
    const y = row.getBoundingClientRect().top - top + 9;
    for (const id of item.parents) {
      const parent = points.get(id);
      if (!parent) continue;
      const dx = x - parent.x;
      let path = 'M' + parent.x + ' ' + parent.y;
      if (dx > 0) path += ' l' + dx + ' ' + dx;
      if (dx < 0) path += ' V' + (y + dx);
      path += ' L' + x + ' ' + y;
      paths.push(railShape('path', {d:path, fill:'none', stroke:laneColors[Math.max(item.lane,parent.lane) % laneColors.length], 'stroke-width':2}));
    }
    const color = laneColors[item.lane % laneColors.length];
    dots.push(railShape('circle', {cx:x, cy:y, r:3.5, stroke:color, 'stroke-width':2, fill:item.kind === 'park' ? color : 'var(--bg)'}));
    points.set(item.id,{x,y,lane:item.lane});
  }
  rails.replaceChildren(...paths, ...dots);
}

const kindLabels = {goal:'Started', branch:'Side topic', park:'Parked', return:'Back to main task', merge:'Rejoined', decision:'Decision', artifact:'Output'};

function renderTimeline(selected, expanded) {
  const turns = selected.turns || [];
  const graph = selected.graph;
  const turnIndex = new Map(turns.map((t,index) => [t.id, {turn:t,index}]));
  document.querySelector('#goal').textContent = graph?.goal || turns[0]?.prompt?.split('\n')[0]?.slice(0,180) || 'Waiting for the first prompt';
  const through = turnIndex.get(selected.analyzedThroughTurn);
  const pending = through ? 'Checked through turn ' + (through.index + 1) + '. Checking newer turns…' : 'Checking for topic changes…';
  const analysisText = {pending, unavailable:'Local analysis is unavailable. Showing the latest outline.'};
  document.querySelector('#analysis').textContent = analysisText[selected.analysisStatus] || '';
  const milestones = graph?.milestones || [];
  const hasBranches = milestones.some(m => m.lane > 0);
  document.querySelector('#main-filter').hidden = !hasBranches;
  document.querySelector('#deep-filter').hidden = mainOnly.checked || !milestones.some(m => m.lane > 2);
  drawn = [];
  for (const item of milestones) {
    if (mainOnly.checked && item.lane || !showDeep.checked && item.lane > 2) continue;
    const evidence = turnIndex.get(item.turnRefs[0]);
    if (!evidence) continue;
    const {turn, index} = evidence;
    const row = document.createElement('li');
    row.style.setProperty('--lane-color', laneColors[item.lane % laneColors.length]);
    row.append(element('div',[localTime(turn.time), (item.kind === 'return' && item.lane > 0 ? 'Back to parent topic' : kindLabels[item.kind]) || item.kind].filter(Boolean).join(' · '),'meta'));
    if (item.kind !== 'goal' && (item.kind !== 'artifact' || !item.artifactRefs.length)) row.append(element('p',item.title,'event-title'));
    for (const ref of item.artifactRefs) {
      const artifact = turnIndex.get(ref.turnId)?.turn.artifacts?.[ref.index];
      if (artifact) row.append(artifactControl(artifact,ref.turnId,selected));
    }
    row.append(source(turn,index,expanded));
    drawn.push({item,row});
  }
  timeline.replaceChildren(...drawn.map(entry => entry.row));
  const maxLane = drawn.reduce((max, entry) => Math.max(max, entry.item.lane), 0);
  timeline.style.setProperty('--graph-gutter', Math.min(56, 18 + 17 * maxLane) + 'px');
  drawRails();
}

function changeFilter() {
  if (!view?.selected) return;
  const expanded = new Set([...timeline.querySelectorAll('details[open]')].map(item => item.dataset.turn));
  renderTimeline(view.selected, expanded);
}
mainOnly.addEventListener('change', changeFilter);
showDeep.addEventListener('change', changeFilter);
new ResizeObserver(drawRails).observe(timeline);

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
  if (!selected) return next;
  const previous = view?.selected;
  const same = previous && sessionKey(previous) === sessionKey(selected);
  async function hydrate(target, prior, field, method) {
    if (!target) return;
    if (target.revision && same && target.revision === prior?.revision) {
      target[field] = prior[field];
      return;
    }
    let offset = target.nextOffset;
    while (offset != null && request === version) {
      const page = await host.plugin.request(method, {
        provider: selected.provider, sessionId: selected.sessionId, revision: target.revision, offset, follow: follow.checked
      });
      if (page.revision !== target.revision || (page.nextOffset != null && page.nextOffset <= offset)) {
        throw new Error('The outline changed. Refreshing…');
      }
      target[field].push(...page[field]);
      offset = page.nextOffset;
    }
  }
  await Promise.all([
    hydrate(selected, previous, 'turns', 'outline.page'),
    hydrate(selected.graph, previous?.graph, 'milestones', 'outline.graphPage')
  ]);
  return next;
}

async function refresh() {
  if (!host || !initialized || document.hidden || busy || reading) return;
  changePending = false;
  reading = true;
  const request = version;
  try {
    const first = await host.plugin.request('outline.get', {follow: follow.checked});
    if (request !== version) return;
    if (follow.checked && view?.selected && (!first.selected || sessionKey(first.selected) !== sessionKey(view.selected))) {
      render({sessions: first.sessions, selected: null, message: first.message || 'Loading the current tab…'});
    }
    const next = await completeView(first, request);
    if (request === version) render(next);
  } catch (error) {
    if (request === version) {
      if (follow.checked) render({sessions: view?.sessions || [], selected: null});
      notice.textContent = error.message || 'Could not read this workspace.';
    }
  }
  finally {
    reading = false;
    if (request !== version || changePending) void refresh();
  }
}

async function act(name, input) {
  if (busy) return;
  busy = true;
  const request = ++version;
  sessions.disabled = track.disabled = follow.disabled = true;
  try {
    const next = await completeView(await host.plugin.request(name, input), request);
    busy = false;
    follow.disabled = false;
    if (request !== version) return;
    fingerprint = '';
    render(next);
  } catch (error) {
    busy = false;
    follow.disabled = false;
    sessions.disabled = !view?.sessions?.length;
    track.disabled = false;
    if (request === version) notice.textContent = error.message || 'The session action failed.';
  } finally {
    if (request !== version || changePending) void refresh();
  }
}

function rememberFollow(enabled) {
  follow.checked = enabled;
  preferenceWrite = preferenceWrite.catch(() => {}).then(() =>
    host.host.call('storage.set', {key: 'follow-current-tab', value: enabled})
  ).catch(() => { notice.textContent = 'Could not save the tab-following preference.'; });
}

follow.addEventListener('change', () => {
  ++version;
  rememberFollow(follow.checked);
  render({sessions: view?.sessions || [], selected: null, message: 'Loading the outline…'});
  void refresh();
});

sessions.addEventListener('change', () => {
  if (!sessions.value) { if (view?.selected) sessions.value = sessionKey(view.selected); return; }
  const [provider, sessionId] = JSON.parse(sessions.value);
  if (follow.checked) rememberFollow(false);
  void act('outline.select', {provider, sessionId});
});
track.addEventListener('click', () => {
  const {provider, sessionId, tracked} = view.selected;
  void act(tracked ? 'outline.stop' : 'outline.start', {provider, sessionId, follow: follow.checked});
});

document.querySelector('#bind').addEventListener('submit', async event => {
  event.preventDefault();
  const provider = document.querySelector('#provider').value;
  const sessionId = document.querySelector('#session-id').value.trim();
  if (follow.checked) rememberFollow(false);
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
  host.plugin.on('outline.changed', () => {
    changePending = true;
    void refresh();
  });
  async function initialize() {
    const stored = await host.host.call('storage.get', {key: 'follow-current-tab'}).catch(() => ({}));
    follow.checked = stored?.value === true;
    initialized = true;
    follow.disabled = false;
    void refresh();
  }
  void initialize();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
  function poll() {
    setTimeout(() => {
      if (!document.hidden) void refresh();
      poll();
    }, follow.checked ? 1500 : 5000);
  }
  poll();
} else {
  notice.textContent = 'Open Session Outline in Orca to track a session.';
}
