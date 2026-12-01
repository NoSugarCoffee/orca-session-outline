import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readFocusedSession } from '../src/focus.mjs';

// These fixtures reproduce Electron’s POSIX SingletonLock symlink. Windows uses the session picker.
const desktopTest = process.platform === 'win32' ? test.skip : test;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'outline-focus-'));
  const profile = join(root, 'profiles', 'desktop');
  await mkdir(profile, { recursive: true });
  await writeFile(join(root, 'orca-profile-index.json'), JSON.stringify({ activeProfileId: 'desktop' }));
  await symlink(hostname() + '-' + process.pid, join(root, 'SingletonLock'));
  const state = new DatabaseSync(join(profile, 'profile-state.db'));
  const chats = new DatabaseSync(join(root, 'agent-session-domain.db'));
  t.after(async () => {
    chats.close();
    state.close();
    await rm(root, { recursive: true, force: true });
  });
  state.exec(
    'CREATE TABLE profile_state_document_parts(domain, part_key, payload, PRIMARY KEY(domain, part_key))'
  );
  chats.exec(
    'CREATE TABLE agent_session_records(session_id PRIMARY KEY, record_json); CREATE TABLE agent_session_tabs(tab_id PRIMARY KEY, session_id)'
  );
  const write = state.prepare('INSERT OR REPLACE INTO profile_state_document_parts VALUES(?,?,?)');
  const part = (key, value) => write.run('workspaceSession', JSON.stringify(key), JSON.stringify(value));
  const wt = 'repo::/project';
  const workspace = {
    id: 'identity:wt2:local:instance',
    path: '/project',
    hostId: 'local',
    kind: 'worktree'
  };
  write.run('worktreeMeta', JSON.stringify([wt]), JSON.stringify({ instanceId: 'instance' }));
  part(['activeWorkspaceKey'], 'worktree:' + wt);
  part(['activeWorktreeId'], wt);
  part(['activeWorkspaceExecutionHostId'], 'local');
  const tabs = [
    { id: 'split', groupId: 'left', entityId: 'shell', contentType: 'terminal', worktreeId: wt },
    { id: 'editor', groupId: 'left', entityId: 'doc', contentType: 'editor', worktreeId: wt },
    { id: 'chat', groupId: 'right', entityId: 'orca-id', contentType: 'agent-session', worktreeId: wt }
  ];
  part(['unifiedTabs', wt], tabs);
  function activate(tab) {
    const current = tabs.find((item) => item.id === tab);
    part(['activeGroupIdByWorktree', wt], current.groupId);
    part(
      ['tabGroups', wt],
      [
        {
          id: 'left',
          worktreeId: wt,
          activeTabId: tab === 'editor' ? 'editor' : 'split',
          tabOrder: ['split', 'editor']
        },
        { id: 'right', worktreeId: wt, activeTabId: 'chat', tabOrder: ['chat'] }
      ]
    );
  }
  activate('split');
  const pane = (leaf, handle) => ({
    worktreeId: wt,
    tabId: 'shell',
    leafId: leaf,
    ptyId: 'pty-' + leaf,
    incarnationId: 'inc-' + leaf,
    handle,
    executionHostId: 'local',
    connected: true,
    orphaned: false
  });
  const panes = [pane('left', 'term_a'), pane('right', 'term_b')];
  const agents = [
    { agent: 'codex', sessionId: randomUUID(), terminalId: 'term_a' },
    { agent: 'claude', sessionId: randomUUID(), terminalId: 'term_b' }
  ];
  function split(leaf) {
    part(['terminalLayoutsByTabId', 'shell'], {
      activeLeafId: leaf,
      ptyIdsByLeafId: { left: 'pty-left', right: 'pty-right' },
      root: {
        type: 'split',
        first: { type: 'leaf', leafId: 'left' },
        second: { type: 'leaf', leafId: 'right' }
      }
    });
    part(['terminalPtyIncarnationsByPaneKey', 'shell:' + leaf], 'inc-' + leaf);
  }
  split('left');
  const run = (overrides = {}) =>
    readFocusedSession(workspace, agents, {
      dataRoot: root,
      ownerPid: process.pid,
      terminals: async () => panes,
      ...overrides
    });
  return { activate, split, run, panes, part, agents, wt, chats, workspace };
}

desktopTest('follows the exact active group and split leaf and rejects a stale runtime pane', async (t) => {
  const f = await fixture(t);
  const expected = (i) => ({ provider: f.agents[i].agent, sessionId: f.agents[i].sessionId });
  assert.deepEqual(await f.run(), expected(0));
  f.split('right');
  f.part(['activeWorkspaceExecutionHostId'], null);
  assert.deepEqual(await f.run(), expected(1));
  f.part(['activeWorkspaceExecutionHostId'], 'ssh:other');
  assert.equal(await f.run(), null);
  f.part(['activeWorkspaceExecutionHostId'], 'local');
  f.panes[1].incarnationId = 'retired';
  assert.equal(await f.run(), null);
  f.panes[1].incarnationId = 'inc-right';
  f.activate('editor');
  assert.equal(await f.run(), null);
  f.activate('split');
  assert.equal(
    await f.run({
      terminals: async () => {
        f.activate('editor');
        return f.panes;
      }
    }),
    null
  );
});

desktopTest('falls back for a different desktop, workspace, ambiguous agent or missing active leaf', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run({ ownerPid: process.pid + 100 }), null);
  f.workspace.id = 'identity:wt2:local:different';
  assert.equal(await f.run(), null);
  f.workspace.id = 'identity:wt2:local:instance';
  f.agents.push({ ...f.agents[0], sessionId: randomUUID() });
  assert.equal(await f.run(), null);
  f.agents.pop();
  f.split(null);
  assert.equal(await f.run(), null);
});

for (const provider of ['codex', 'claude']) {
  desktopTest('reads the proven ' + provider + ' handle of the active native tab', async (t) => {
    const f = await fixture(t);
    f.activate('chat');
    const id = randomUUID();
    const handle = provider === 'codex' ? { provider, threadId: id } : { provider, sessionId: id };
    const record = {
      provider,
      location: { workspaceId: f.wt, executionHostId: 'local', wslDistro: null },
      lease: { provenHandleLinkId: 'current' },
      providerHandleChain: [
        { linkId: 'previous', handle: { ...handle } },
        { linkId: 'current', handle }
      ]
    };
    const save = () =>
      f.chats
        .prepare('INSERT OR REPLACE INTO agent_session_records VALUES(?,?)')
        .run('orca-id', JSON.stringify(record));
    save();
    f.chats.prepare('INSERT INTO agent_session_tabs VALUES(?,?)').run('chat', 'orca-id');
    assert.deepEqual(await f.run(), { provider, sessionId: id });
    record.lease.provenHandleLinkId = 'previous';
    save();
    assert.equal(await f.run(), null);
    record.lease.provenHandleLinkId = 'current';
    record.location.workspaceId = 'repo::/other';
    save();
    assert.equal(await f.run(), null);
    record.location.workspaceId = f.wt;
    record.providerHandleChain.at(-1).handle = {
      agent: provider,
      transport: provider === 'codex' ? 'codex-app-server' : 'claude-sdk',
      nativeId: id
    };
    save();
    assert.deepEqual(await f.run(), { provider, sessionId: id });
  });
}
