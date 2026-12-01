import {execFile} from 'node:child_process';
import {readFile, readlink} from 'node:fs/promises';
import {homedir, hostname} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {validIdentity} from './sources.mjs';

const execute = promisify(execFile);

function desktopDataRoot() {
  if (process.env.ORCA_USER_DATA_PATH) return resolve(process.env.ORCA_USER_DATA_PATH);
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'orca');
  if (process.platform === 'linux') return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orca');
  return null;
}

async function listTerminals(worktree) {
  // The packaged Mac worker runs inside the same app as this CLI. Linux's bare "orca" can be a screen reader.
  const cli = process.platform === 'darwin'
    ? join(dirname(process.execPath), '..', 'Resources', 'bin', 'orca') : 'orca-ide';
  const selector = worktree.startsWith('folder:') ? worktree : 'id:' + worktree;
  const {stdout} = await execute(cli, ['terminal','list','--worktree',selector,'--environment','local','--json'],
    {timeout: 2500, maxBuffer: 4 * 1024 * 1024});
  const answer = JSON.parse(stdout);
  return answer.ok ? answer.result?.terminals : [];
}

function one(items) {
  return items?.length === 1 ? items[0] : null;
}

function focusInProfile(DatabaseSync, path, workspace) {
  const db = new DatabaseSync(path, {readOnly: true});
  try {
    db.exec('BEGIN');
    const query = db.prepare('SELECT payload FROM profile_state_document_parts WHERE domain = ? AND part_key = ?');
    const part = (domain, ...keys) => JSON.parse(query.get(domain, JSON.stringify(keys))?.payload ?? 'null');
    const session = (...keys) => part('workspaceSession', ...keys);
    const key = session('activeWorkspaceKey');
    if (typeof key !== 'string' || session('activeWorkspaceExecutionHostId') !== 'local') return null;
    const worktree = key.startsWith('worktree:') ? key.slice('worktree:'.length) : key;
    if (key.startsWith('folder:')) {
      if (workspace.kind !== 'folder' || workspace.id !== key) return null;
    } else {
      if (!key.startsWith('worktree:') || worktree !== session('activeWorktreeId')) return null;
      const separator = worktree.indexOf('::');
      if (separator < 0 || worktree.slice(separator + 2) !== workspace.path) return null;
      const instance = part('worktreeMeta', worktree)?.instanceId;
      if (workspace.id !== worktree && (!instance || workspace.id !== 'identity:wt2:local:' + encodeURIComponent(instance))) return null;
    }
    const groupId = session('activeGroupIdByWorktree', worktree);
    if (!groupId) return null;
    const group = one(session('tabGroups', worktree)?.filter(g => g.id === groupId && g.worktreeId === worktree));
    if (!group?.activeTabId || !group.tabOrder?.includes(group.activeTabId)) return null;
    const tab = one(session('unifiedTabs', worktree)?.filter(t =>
      t.id === group.activeTabId && t.groupId === groupId && t.worktreeId === worktree));
    if (!tab?.entityId || (tab.executionHostId && tab.executionHostId !== 'local')) return null;
    if (tab.contentType === 'agent-session') return {kind: 'chat', worktree, tabId: tab.id, entityId: tab.entityId};
    if (tab.contentType !== 'terminal') return null;
    const layout = session('terminalLayoutsByTabId', tab.entityId);
    const leafId = layout?.activeLeafId;
    const ptyId = layout?.ptyIdsByLeafId?.[leafId];
    if (!leafId || !ptyId) return null;
    const incarnation = session('terminalPtyIncarnationsByPaneKey', tab.entityId + ':' + leafId);
    return {kind: 'terminal', worktree, tabId: tab.entityId, leafId, ptyId, incarnation};
  } finally {
    db.close();
  }
}

function nativeSession(DatabaseSync, path, focus) {
  const db = new DatabaseSync(path, {readOnly: true});
  try {
    // Query only location, provider and the last adopted handle of the exact tab.
    const match = db.prepare(`
      SELECT json_extract(r.record_json, '$.provider') AS provider,
             json_extract(r.record_json, '$.providerHandleChain[#-1].handle') AS handle
      FROM agent_session_tabs t JOIN agent_session_records r ON r.session_id=t.session_id
      WHERE t.tab_id=? AND t.session_id=?
        AND json_extract(r.record_json, '$.location.workspaceId')=?
        AND json_extract(r.record_json, '$.location.executionHostId')='local'
        AND json_extract(r.record_json, '$.location.wslDistro') IS NULL
        AND json_extract(r.record_json, '$.lease.provenHandleLinkId') =
            json_extract(r.record_json, '$.providerHandleChain[#-1].linkId')
    `).get(focus.tabId, focus.entityId, focus.worktree);
    if (!match) return null;
    const {provider} = match;
    const handle = JSON.parse(match.handle);
    const transport = {codex: 'codex-app-server', claude: 'claude-sdk'}[provider];
    const sessionId = handle.provider === provider
      ? (provider === 'codex' ? handle.threadId : handle.sessionId)
      : handle.agent === provider && handle.transport === transport ? handle.nativeId : null;
    return validIdentity({provider, sessionId}) ? {provider, sessionId} : null;
  } finally {
    db.close();
  }
}

function terminalSession(focus, rows, agents) {
  const pane = one(rows?.filter(row => row.worktreeId === focus.worktree && row.tabId === focus.tabId &&
    row.leafId === focus.leafId && row.ptyId === focus.ptyId && row.connected && !row.orphaned &&
    row.executionHostId === 'local' && (!focus.incarnation || focus.incarnation === row.incarnationId)));
  if (!pane?.handle) return null;
  const agent = one(agents.filter(a => a.terminalId === pane.handle));
  if (!agent || !validIdentity({provider: agent.agent, sessionId: agent.sessionId})) return null;
  return {provider: agent.agent, sessionId: agent.sessionId};
}

// Resolve only the Electron desktop process that actually spawned this trusted worker.
export async function readFocusedSession(workspace, agents, {
  dataRoot = desktopDataRoot(), ownerPid = process.ppid, terminals = listTerminals
} = {}) {
  if (!dataRoot || !workspace?.id || (workspace.hostId && workspace.hostId !== 'local')) return null;
  try {
    if (await readlink(join(dataRoot, 'SingletonLock')) !== hostname() + '-' + ownerPid) return null;
    const profileId = async () => JSON.parse(await readFile(join(dataRoot, 'orca-profile-index.json'), 'utf8')).activeProfileId;
    const profile = await profileId();
    if (typeof profile !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(profile)) return null;
    const {DatabaseSync} = await import('node:sqlite');
    const path = join(dataRoot, 'profiles', profile, 'profile-state.db');
    const focus = focusInProfile(DatabaseSync, path, workspace);
    if (!focus) return null;
    const result = focus.kind === 'chat'
      ? nativeSession(DatabaseSync, join(dataRoot, 'agent-session-domain.db'), focus)
      : terminalSession(focus, await terminals(focus.worktree), agents);
    if (!result || await profileId() !== profile) return null;
    // A tab switch can complete while the terminal inventory request is outstanding.
    return JSON.stringify(focusInProfile(DatabaseSync, path, workspace)) === JSON.stringify(focus) ? result : null;
  } catch {
    return null;
  }
}
