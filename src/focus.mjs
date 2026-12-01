import { execFile } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { validIdentity } from './sources.mjs';

const execute = promisify(execFile);

function desktopDataRoot() {
  if (process.env.ORCA_USER_DATA_PATH) return resolve(process.env.ORCA_USER_DATA_PATH);
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'orca');
  if (process.platform === 'linux')
    return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orca');
  return null;
}

async function listTerminals(worktree) {
  // The packaged Mac worker runs inside the same app as this CLI. Linux's bare "orca" can be a screen reader.
  const contents = process.execPath.indexOf('.app/Contents/');
  const cli =
    process.platform === 'darwin'
      ? join(process.execPath.slice(0, contents + '.app/Contents'.length), 'Resources', 'bin', 'orca')
      : 'orca-ide';
  if (process.platform === 'darwin' && contents < 0) return [];
  const selector = worktree.startsWith('folder:') ? worktree : 'id:' + worktree;
  const { stdout } = await execute(
    cli,
    ['terminal', 'list', '--worktree', selector, '--environment', 'local', '--json'],
    { timeout: 2500, maxBuffer: 4 * 1024 * 1024 }
  );
  const answer = JSON.parse(stdout);
  return answer.ok ? answer.result?.terminals : [];
}

function one(items) {
  return items?.length === 1 ? items[0] : null;
}

function focusInProfile(DatabaseSync, path, workspace) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const query = db.prepare(
      'SELECT payload FROM profile_state_document_parts WHERE domain = ? AND part_key = ?'
    );
    const session = (...keys) =>
      JSON.parse(query.get('workspaceSession', JSON.stringify(keys))?.payload ?? 'null');
    const key = session('activeWorkspaceKey');
    const executionHost = session('activeWorkspaceExecutionHostId');
    if (typeof key !== 'string' || (executionHost != null && executionHost !== 'local')) return null;
    const worktree = key.startsWith('worktree:') ? key.slice('worktree:'.length) : key;
    if (key.startsWith('folder:')) {
      if (workspace.kind !== 'folder' || workspace.id !== key) return null;
    } else {
      if (!key.startsWith('worktree:') || worktree !== session('activeWorktreeId')) return null;
      const separator = worktree.indexOf('::');
      if (separator < 0 || worktree.slice(separator + 2) !== workspace.path) return null;
      const instance = db
        .prepare(
          "SELECT json_extract(payload, '$.instanceId') AS id FROM profile_state_document_parts WHERE domain='worktreeMeta' AND part_key=?"
        )
        .get(JSON.stringify([worktree]))?.id;
      if (
        workspace.id !== worktree &&
        (!instance || workspace.id !== 'identity:wt2:local:' + encodeURIComponent(instance))
      )
        return null;
    }
    const groupId = session('activeGroupIdByWorktree', worktree);
    if (!groupId) return null;
    const groups = db
      .prepare(`
      SELECT json_extract(g.value,'$.activeTabId') AS active
      FROM profile_state_document_parts p, json_each(p.payload) g
      WHERE p.domain='workspaceSession' AND p.part_key=? AND json_extract(g.value,'$.id')=?
        AND json_extract(g.value,'$.worktreeId')=?
        AND EXISTS(SELECT 1 FROM json_each(g.value,'$.tabOrder') o WHERE o.value=json_extract(g.value,'$.activeTabId'))
    `)
      .all(JSON.stringify(['tabGroups', worktree]), groupId, worktree);
    const activeTab = one(groups)?.active;
    if (!activeTab) return null;
    const tab = one(
      db
        .prepare(`
      SELECT json_extract(t.value,'$.id') AS id, json_extract(t.value,'$.entityId') AS entityId,
             json_extract(t.value,'$.contentType') AS contentType, json_extract(t.value,'$.executionHostId') AS executionHostId
      FROM profile_state_document_parts p, json_each(p.payload) t
      WHERE p.domain='workspaceSession' AND p.part_key=? AND json_extract(t.value,'$.id')=?
        AND json_extract(t.value,'$.groupId')=? AND json_extract(t.value,'$.worktreeId')=?
    `)
        .all(JSON.stringify(['unifiedTabs', worktree]), activeTab, groupId, worktree)
    );
    if (!tab?.entityId || (tab.executionHostId && tab.executionHostId !== 'local')) return null;
    if (tab.contentType === 'agent-session')
      return { kind: 'chat', worktree, tabId: tab.id, entityId: tab.entityId };
    if (tab.contentType !== 'terminal') return null;
    // A terminal layout can also hold scrollback. Select only its active leaf and matching PTY binding.
    const pane = one(
      db
        .prepare(`
      SELECT json_extract(p.payload,'$.activeLeafId') AS leafId, b.value AS ptyId
      FROM profile_state_document_parts p, json_each(p.payload,'$.ptyIdsByLeafId') b
      WHERE p.domain='workspaceSession' AND p.part_key=? AND b.key=json_extract(p.payload,'$.activeLeafId')
        AND (json_extract(p.payload,'$.expandedLeafId') IS NULL OR json_extract(p.payload,'$.expandedLeafId')=b.key)
        AND EXISTS(SELECT 1 FROM json_tree(p.payload,'$.root') n WHERE n.key='leafId' AND n.value=b.key)
    `)
        .all(JSON.stringify(['terminalLayoutsByTabId', tab.entityId]))
    );
    if (!pane?.leafId || !pane.ptyId) return null;
    const { leafId, ptyId } = pane;
    const incarnation = session('terminalPtyIncarnationsByPaneKey', tab.entityId + ':' + leafId);
    return { kind: 'terminal', worktree, tabId: tab.entityId, leafId, ptyId, incarnation };
  } finally {
    db.close();
  }
}

function nativeSession(DatabaseSync, path, focus) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    // Query only location, provider and the last adopted handle of the exact tab.
    const match = db
      .prepare(`
      SELECT json_extract(r.record_json, '$.provider') AS provider,
             json_extract(r.record_json, '$.providerHandleChain[#-1].handle') AS handle
      FROM agent_session_tabs t JOIN agent_session_records r ON r.session_id=t.session_id
      WHERE t.tab_id=? AND t.session_id=?
        AND json_extract(r.record_json, '$.location.workspaceId')=?
        AND json_extract(r.record_json, '$.location.executionHostId')='local'
        AND json_extract(r.record_json, '$.location.wslDistro') IS NULL
        AND json_extract(r.record_json, '$.lease.provenHandleLinkId') =
            json_extract(r.record_json, '$.providerHandleChain[#-1].linkId')
    `)
      .get(focus.tabId, focus.entityId, focus.worktree);
    if (!match) return null;
    const { provider } = match;
    const handle = JSON.parse(match.handle);
    const transport = { codex: 'codex-app-server', claude: 'claude-sdk' }[provider];
    const sessionId =
      handle.provider === provider
        ? provider === 'codex'
          ? handle.threadId
          : handle.sessionId
        : handle.agent === provider && handle.transport === transport
          ? handle.nativeId
          : null;
    return validIdentity({ provider, sessionId }) ? { provider, sessionId } : null;
  } finally {
    db.close();
  }
}

function terminalSession(focus, rows, agents) {
  const pane = one(
    rows?.filter(
      (row) =>
        row.worktreeId === focus.worktree &&
        row.tabId === focus.tabId &&
        row.leafId === focus.leafId &&
        row.ptyId === focus.ptyId &&
        row.connected &&
        !row.orphaned &&
        row.executionHostId === 'local' &&
        (!focus.incarnation || focus.incarnation === row.incarnationId)
    )
  );
  if (!pane?.handle) return null;
  const agent = one(agents.filter((a) => a.terminalId === pane.handle));
  if (!agent || !validIdentity({ provider: agent.agent, sessionId: agent.sessionId })) return null;
  return { provider: agent.agent, sessionId: agent.sessionId };
}

// Resolve only the Electron desktop process that actually spawned this trusted worker.
export async function readFocusedSession(
  workspace,
  agents,
  { dataRoot = desktopDataRoot(), ownerPid = process.ppid, terminals = listTerminals } = {}
) {
  if (!dataRoot || !workspace?.id || (workspace.hostId && workspace.hostId !== 'local')) return null;
  try {
    if ((await readlink(join(dataRoot, 'SingletonLock'))) !== hostname() + '-' + ownerPid) return null;
    const profileId = async () =>
      JSON.parse(await readFile(join(dataRoot, 'orca-profile-index.json'), 'utf8')).activeProfileId;
    const profile = await profileId();
    if (typeof profile !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(profile)) return null;
    const { DatabaseSync } = await import('node:sqlite');
    const path = join(dataRoot, 'profiles', profile, 'profile-state.db');
    const focus = focusInProfile(DatabaseSync, path, workspace);
    if (!focus) return null;
    const result =
      focus.kind === 'chat'
        ? nativeSession(DatabaseSync, join(dataRoot, 'agent-session-domain.db'), focus)
        : terminalSession(focus, await terminals(focus.worktree), agents);
    if (!result || (await profileId()) !== profile) return null;
    // A tab switch can complete while the terminal inventory request is outstanding.
    return JSON.stringify(focusInProfile(DatabaseSync, path, workspace)) === JSON.stringify(focus)
      ? result
      : null;
  } catch {
    return null;
  }
}
