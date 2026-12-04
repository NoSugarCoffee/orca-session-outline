import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { inside, keyOf, providerRoots, SourceIndex, validIdentity } from './sources.mjs';
import { Tracker, readJson, replaceJson } from './tracker.mjs';
import { OutlineAnalysis, graphPage } from './analysis.mjs';
import { buildOutline } from './branches.mjs';
import { readFocusedSession } from './focus.mjs';

const pollInterval = 2000;
const previewIdleMs = 30_000;
let stopWorker;

// Leave room for the workspace catalog and RPC envelope under Orca's 1 MiB limit.
const pageBytes = 320 * 1024;

function page(snapshot, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > snapshot.turns.length) {
    throw new Error('Invalid outline page offset.');
  }
  let index = offset;
  let bytes = 0;
  const turns = [];
  for (; index < snapshot.turns.length && turns.length < 500; index++) {
    const turn = snapshot.turns[index];
    let display = turn;
    let size = Buffer.byteLength(JSON.stringify(turn)) + 1;
    if (size > pageBytes) {
      // An unusually large tool batch must still leave its turn and source excerpt accessible.
      display = { ...turn, artifacts: [], omittedArtifactCount: turn.artifacts.length };
      size = Buffer.byteLength(JSON.stringify(display)) + 1;
      for (const artifact of turn.artifacts) {
        const artifactBytes = Buffer.byteLength(JSON.stringify(artifact)) + 1;
        if (size + artifactBytes > pageBytes) break;
        display.artifacts.push(artifact);
        display.omittedArtifactCount--;
        size += artifactBytes;
      }
    }
    if (bytes + size > pageBytes) break;
    bytes += size;
    turns.push(display);
  }
  return { turns, revision: snapshot.revision, nextOffset: index < snapshot.turns.length ? index : null };
}

export async function sessionDirectory(orca) {
  const { value } = await orca.host.call('storage.get', { key: 'cache-profile' });
  let profile = value;
  if (typeof profile !== 'string' || !/^[a-f0-9-]{36}$/.test(profile)) {
    profile = randomUUID();
    await orca.host.call('storage.set', { key: 'cache-profile', value: profile });
  }
  return join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
    'orca-session-outline', profile);
}

export async function createWorker(orca, options = {}) {
  const index = new SourceIndex(options.roots || providerRoots());
  const changed = () => orca.panels.post('outline.changed', {});
  const directory = options.directory || await sessionDirectory(orca);
  const pendingSnapshots = new Map();
  const tracker = new Tracker({ directory, index, changed(task, snapshot) {
    if (snapshot) pendingSnapshots.set(keyOf(task), snapshot);
    changed();
  } });
  await tracker.init();
  const graphPath = key => join(directory, key.replace('/', '-') + '.graph.json');
  const analysis = new OutlineAnalysis({
    load: key => readJson(graphPath(key), null).catch(error => {
      if (error instanceof SyntaxError) return null;
      throw error;
    }),
    save: (key, graph) => replaceJson(graphPath(key), graph),
    serialize: operation => tracker.run(operation), changed
  });
  const resolveFocus = options.readFocusedSession ?? readFocusedSession;
  let preview;
  let cached;
  let active = true;
  let timer;
  let settings;
  const watches = new Map();
  async function readSettings() {
    const values = await orca.settings?.get() ?? {};
    return {endpoint: values.localModelEndpoint?.trim() || '', model: values.localModel?.trim() || ''};
  }
  settings = await readSettings();

  async function flushSnapshots() {
    for (const [key, snapshot] of pendingSnapshots) {
      if (active && tracker.tasks.get(key)?.tracked) await analysis.update(key, snapshot, settings);
      pendingSnapshots.delete(key);
    }
  }

  async function refreshPreview() {
    try {
      const update = await tracker.readChanges(preview, preview.memory);
      if (!update) return false;
      preview.memory = update.memory;
      if (!update.snapshot) return false;
      preview.snapshot = update.snapshot;
      preview.graph = null;
      return true;
    } catch (error) {
      preview = null;
      throw error;
    }
  }

  function watchTranscript(task, inode) {
    let watcher;
    let queued = false;
    function enqueue() {
      if (queued) return;
      queued = true;
      void tracker.run(async () => {
        queued = false;
        if (!active || watches.get(task)?.watcher !== watcher) return;
        if (task === preview) {
          const updated = await refreshPreview().catch(() => false);
          if (updated || !preview) changed();
        } else {
          await tracker.catchUp([task]);
          await flushSnapshots();
        }
        syncWatches();
      }).catch(() => {});
    }
    try {
      watcher = watch(task.file, { persistent: false }, enqueue);
    } catch {
      return; // The periodic scan also retries unavailable watches.
    }
    watcher.on('error', () => watcher.close());
    watcher.on('close', () => {
      if (watches.get(task)?.watcher === watcher) watches.delete(task);
    });
    watches.set(task, { watcher, inode });
    enqueue(); // Cover writes between the last read and installing the watch.
  }

  function syncWatches() {
    const wanted = new Map();
    if (active) {
      for (const [key, task] of tracker.tasks) {
        if (task.tracked) wanted.set(task, tracker.memory.get(key)?.inode);
      }
      if (preview) wanted.set(preview, preview.memory?.inode);
    }
    for (const [task, { watcher, inode }] of watches) {
      if (wanted.has(task) && wanted.get(task) === inode) continue;
      watches.delete(task);
      watcher.close();
    }
    for (const [task, inode] of wanted) if (!watches.has(task) && inode) watchTranscript(task, inode);
  }

  const settingsListener = orca.settings?.onDidChange(() => {
    void tracker.run(async () => {
      if (!active) return;
      settings = await readSettings();
      for (const [key, task] of tracker.tasks) {
        if (task.tracked) pendingSnapshots.set(key, await tracker.snapshot(task));
      }
      await flushSnapshots();
      changed();
    }).catch(() => {});
  });

  async function liveAgents(id) {
    const response = await orca.host.call('agents.list', { workspaceId: id }).catch(() => ({ agents: [] }));
    return response.agents;
  }

  async function catalog() {
    const context = await orca.host.call('workspace.readContext', {});
    const id = context?.workspaceId;
    if (!id) return { workspace: null, candidates: [] };
    if (cached?.id === id && Date.now() < cached.until) return cached.value;
    const inventory = await orca.host.call('workspace.list', {});
    const workspace = inventory.workspaces.find(item => item.id === id && (!item.hostId || item.hostId === 'local'));
    if (!workspace?.path) return { workspace: null, candidates: [] };
    const [live, history] = await Promise.all([
      liveAgents(id),
      orca.host.call('agent.listSessions', { workspaceId: id, limit: 100 }).catch(() => ({ sessions: [] }))
    ]);
    const candidates = new Map();
    for (const item of [...live, ...history.sessions.filter(item => item.workspaceId === id)]) {
      const candidate = { provider: item.agent, sessionId: item.sessionId, title: item.title?.slice(0, 180) || item.sessionId };
      if (validIdentity(candidate) && !candidates.has(keyOf(candidate))) candidates.set(keyOf(candidate), candidate);
    }
    const value = { workspace, candidates: [...candidates.values()] };
    cached = { id, until: Date.now() + 5000, value };
    return { ...value, agents: live };
  }

  function choices({ workspace, candidates }) {
    const choices = new Map(candidates.map(candidate => [keyOf(candidate), { ...candidate, tracked: false }]));
    for (const [key, task] of tracker.tasks) {
      if (task.workspaceId !== workspace.id || task.workspacePath !== workspace.path) continue;
      choices.set(key, { provider: task.provider, sessionId: task.sessionId, title: task.title, tracked: task.tracked });
    }
    const pinned = tracker.selections.get(workspace.id);
    if (pinned && !choices.has(pinned)) {
      const [provider, sessionId] = pinned.split('/');
      if (validIdentity({ provider, sessionId })) choices.set(pinned, { provider, sessionId, title: sessionId, tracked: false });
    }
    return choices;
  }

  function ownedTask(workspace, key) {
    const task = tracker.tasks.get(key);
    return task?.workspaceId === workspace.id && task.workspacePath === workspace.path ? task : null;
  }

  async function focusFor(workspace, agents) {
    const focus = await resolveFocus(workspace, agents ?? await liveAgents(workspace.id)).catch(() => null);
    if (!validIdentity(focus ?? {})) return null;
    return { provider: focus.provider, sessionId: focus.sessionId, title: focus.sessionId, tracked: false };
  }

  async function snapshotFor(scope, candidate, task) {
    if (task) return tracker.snapshot(task);
    if (!scope.focus || keyOf(scope.focus) !== keyOf(candidate)) {
      throw new Error('No snapshot exists for this workspace and session.');
    }
    const { workspace } = scope;
    if (!preview) {
      const file = await index.resolve(candidate, workspace.path);
      preview = { ...candidate, workspaceId: workspace.id, workspacePath: workspace.path, file };
    }
    await refreshPreview();
    preview.lastRead = Date.now();
    return preview.snapshot;
  }

  function graphFor(candidate, snapshot, task) {
    if (task) return analysis.view(keyOf(candidate), snapshot, settings);
    preview.graph ??= { ...buildOutline(snapshot.turns), revision: snapshot.revision };
    return { graph: preview.graph, analysisStatus: 'rules', analyzedThroughTurn: null };
  }

  const noFocus = 'The current tab has no verified local session. Choose a session to pin it.';

  async function model(scope) {
    const { workspace } = scope;
    if (!workspace) return { sessions: [], selected: null };
    const possible = choices(scope);
    const sessions = [...possible.values()];
    const manual = possible.get(tracker.selections.get(workspace.id)) || (sessions.length === 1 ? sessions[0] : null);
    const selected = scope.follow
      ? scope.focus && (possible.get(keyOf(scope.focus)) || scope.focus)
      : manual;
    if (!selected) return scope.follow ? { sessions, selected: null, message: noFocus } : { sessions, selected: null };
    const task = ownedTask(workspace, keyOf(selected));
    let snapshot = { turns: [], revision: null };
    if (task || scope.follow) {
      try {
        snapshot = await snapshotFor(scope, selected, task);
      } catch (error) {
        if (!scope.follow || task) throw error;
        return { sessions, selected: null, message: noFocus };
      }
    }
    const detail = { ...selected, ...page(snapshot) };
    if (task || scope.follow) {
      const result = await graphFor(selected, snapshot, task);
      Object.assign(detail, result, { graph: graphPage(result.graph) });
    }
    const error = task && tracker.errors.get(keyOf(selected));
    if (error) detail.error = error;
    if (!possible.has(keyOf(selected))) sessions.push(selected);
    return { sessions, selected: detail };
  }

  async function action(name, input) {
    const current = await catalog();
    const follow = input?.follow === true;
    const focus = follow && current.workspace ? await focusFor(current.workspace, current.agents) : null;
    const scope = { ...current, follow, focus };
    if (preview && (!focus || keyOf(preview) !== keyOf(focus) ||
        preview.workspaceId !== current.workspace.id || preview.workspacePath !== current.workspace.path)) preview = null;
    if (name === 'get') return model(scope);
    const workspace = scope.workspace;
    if (!workspace) throw new Error('Open a local workspace to track a conversation.');
    if (!validIdentity(input)) throw new Error('Choose a valid provider session ID.');
    const key = keyOf(input);
    if (follow && (!focus || keyOf(focus) !== key)) throw new Error('The current tab changed. Refresh the outline.');
    const possible = choices(scope);
    const candidate = possible.get(key) || focus;
    if (name === 'bind') {
      const manual = candidate || { provider: input.provider, sessionId: input.sessionId, title: input.sessionId };
      await index.refresh(true);
      await index.resolve(manual, workspace.path);
      await tracker.select(workspace.id, manual);
      return model(scope);
    }
    if (!candidate) throw new Error('This session is not in the current workspace.');
    if (name === 'start') {
      await tracker.start(workspace, candidate, { pin: !follow });
      preview = null;
      await flushSnapshots();
      await status();
    } else if (name === 'select') {
      await tracker.select(workspace.id, candidate);
    } else {
      const task = ownedTask(workspace, key);
      if (!task && (!follow || name === 'stop')) throw new Error('No snapshot exists for this workspace and session.');
      if (name === 'graphPage') {
        const snapshot = await snapshotFor(scope, candidate, task);
        const {graph} = await graphFor(candidate, snapshot, task);
        if (graph.revision !== input.revision) throw new Error('The graph changed. Refresh it to load more milestones.');
        return graphPage(graph, input.offset);
      }
      if (name === 'turn') {
        const snapshot = await snapshotFor(scope, candidate, task);
        if (input.revision && snapshot.revision !== input.revision) throw new Error('The outline changed. Refresh the source.');
        const turn = snapshot.turns.find(turn => turn.id === input.turnId);
        if (!turn) throw new Error('The source turn is unavailable.');
        return page({ ...snapshot, turns: [turn] }).turns[0];
      }
      if (name === 'page') {
        const snapshot = await snapshotFor(scope, candidate, task);
        if (snapshot.revision !== input.revision) throw new Error('The outline changed. Refresh it to load more turns.');
        return page(snapshot, input.offset);
      }
      if (name === 'stop') {
        await tracker.stop(task);
        analysis.stop(key);
        await status();
      } else if (name === 'openFile') {
        const turn = (await snapshotFor(scope, candidate, task)).turns.find(turn => turn.id === input.turnId);
        if (typeof input.path !== 'string' || !turn?.artifacts.some(item => item.path === input.path)) {
          throw new Error('This file is not an artifact of the selected turn.');
        }
        const root = await realpath(workspace.path);
        const file = await realpath(resolve(root, input.path)).catch(() => null);
        if (!file || !inside(root, file) || !(await stat(file)).isFile()) {
          throw new Error('This file is unavailable in the current workspace.');
        }
        return orca.host.call('editor.open', { workspaceId: workspace.id, path: relative(root, file) });
      }
    }
    return model(scope);
  }

  function statusText() {
    const count = [...tracker.tasks.values()].filter(task => task.tracked).length;
    return count + (count === 1 ? ' session tracked' : ' sessions tracked');
  }

  async function status() {
    await orca.host.call('statusBar.update', { id: 'tracking', text: 'Outline · ' + statusText(),
      tooltip: 'Session Outline tracks conversations while the sidebar is closed.' });
  }

  async function tick() {
    try {
      await tracker.run(async () => {
        if (preview && Date.now() - preview.lastRead >= previewIdleMs) preview = null;
        await tracker.catchUp();
        syncWatches();
        await flushSnapshots();
      });
    } finally {
      if (active) {
        timer = setTimeout(tick, options.pollInterval ?? pollInterval);
        timer.unref?.();
      }
    }
  }

  for (const name of ['get', 'select', 'bind', 'start', 'stop', 'page', 'graphPage', 'turn', 'openFile']) {
    orca.panels.handle('outline.' + name, input => tracker.run(() => action(name, input).finally(syncWatches)));
  }
  orca.commands.register('outline.status', statusText);
  await status();
  void tick();
  return async () => {
    active = false;
    syncWatches();
    settingsListener?.dispose();
    analysis.close();
    clearTimeout(timer);
    await tracker.serial;
  };
}

export default async function activate(orca) {
  stopWorker = await createWorker(orca);
}

export async function deactivate() {
  await stopWorker?.();
}
