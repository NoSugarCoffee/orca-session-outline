import { constants } from 'node:fs';
import { open, readFile, mkdir, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { keyOf, validIdentity, verifySource } from './sources.mjs';
import { parseTranscript } from './transcript.mjs';
import { projectRecord } from './record-projection.mjs';

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export async function replaceJson(file, value) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(value), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

function revisionOf(turns) {
  return createHash('sha256').update(JSON.stringify(turns)).digest('hex');
}

async function suffix(handle, offset) {
  const length = Math.min(128, offset);
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, offset - length);
  return createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex');
}

class RecordRange {
  constructor(start, length) {
    this.start = start;
    this.length = length;
  }

  async read(handle, provider) {
    const buffer = Buffer.alloc(this.length);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, this.start + offset);
      if (!bytesRead) throw new Error('The transcript changed during replay.');
      offset += bytesRead;
    }
    return projectRecord(provider, JSON.parse(buffer.toString('utf8')));
  }
}

async function readRecords(handle, start, end, provider, calls) {
  const cache = [];
  const records = [];
  const buffer = Buffer.alloc(256 * 1024);
  const decoder = new TextDecoder();
  let position = start;
  let cursor = start;
  let tail = '';
  while (position < end) {
    const size = Math.min(buffer.length, end - position);
    const { bytesRead } = await handle.read(buffer, 0, size, position);
    if (!bytesRead) break;
    const chunk = buffer.subarray(0, bytesRead);
    const lines = (tail + decoder.decode(chunk, { stream: true })).split('\n');
    tail = lines.pop();
    for (const line of lines) {
      const length = Buffer.byteLength(line);
      if (line.trim()) {
        const record = projectRecord(provider, JSON.parse(line), calls);
        records.push(record);
        // Large tool receipts remain available for delayed calls and alternate Claude lineages.
        const large = record && length > 8192 && Buffer.byteLength(JSON.stringify(record)) > 8192;
        cache.push(large ? new RecordRange(cursor, length) : record);
      }
      cursor += length + 1;
    }
    position += bytesRead;
  }
  return { records, cache, cursor };
}

export class Tracker {
  constructor({ directory, index, changed = () => {}, parse = parseTranscript }) {
    this.directory = directory;
    this.index = index;
    this.changed = changed;
    this.parse = parse;
    this.tasks = new Map();
    this.memory = new Map();
    this.selections = new Map();
    this.errors = new Map();
    this.serial = Promise.resolve();
  }

  run(operation) {
    const result = this.serial.then(operation);
    this.serial = result.catch(() => {});
    return result;
  }

  async init() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const state = await readJson(join(this.directory, 'tasks.json'), { tasks: [], selections: [] });
    this.tasks = new Map(state.tasks.filter(validIdentity).map(task => [keyOf(task), task]));
    this.selections = new Map(state.selections);
  }

  async save() {
    await replaceJson(join(this.directory, 'tasks.json'), {
      tasks: [...this.tasks.values()], selections: [...this.selections]
    });
  }

  snapshotPath(task) {
    return join(this.directory, task.provider + '-' + task.sessionId + '.json');
  }

  async snapshot(task) {
    const snapshot = await readJson(this.snapshotPath(task), { cursor: 0, turns: [] });
    // Sessions saved by earlier versions acquire a stable revision on their first read.
    snapshot.revision ??= revisionOf(snapshot.turns);
    return snapshot;
  }

  async view(task) {
    return (await this.snapshot(task)).turns;
  }

  async select(workspaceId, candidate) {
    const previous = this.selections.get(workspaceId);
    this.selections.set(workspaceId, keyOf(candidate));
    try {
      await this.save();
    } catch (error) {
      if (previous === undefined) this.selections.delete(workspaceId);
      else this.selections.set(workspaceId, previous);
      throw error;
    }
  }

  async start(workspace, candidate, { pin = true } = {}) {
    if (!validIdentity(candidate)) throw new Error('Invalid session ID.');
    const key = keyOf(candidate);
    const previous = this.tasks.get(key);
    if (previous && (previous.workspaceId !== workspace.id || previous.workspacePath !== workspace.path)) {
      throw new Error('A different workspace already owns this provider session ID.');
    }
    const file = await this.index.resolve(candidate, workspace.path);
    const task = { provider: candidate.provider, sessionId: candidate.sessionId, title: candidate.title,
      workspacePath: workspace.path, workspaceId: workspace.id, file, tracked: true };
    await this.refresh(task);
    this.tasks.set(key, task);
    try {
      if (pin) await this.select(workspace.id, candidate);
      else await this.save();
    } catch (error) {
      if (previous) this.tasks.set(key, previous);
      else this.tasks.delete(key);
      throw error;
    }
  }

  async stop(task) {
    const key = keyOf(task);
    const stopped = { ...task, tracked: false };
    this.tasks.set(key, stopped);
    try {
      await this.save();
    } catch (error) {
      this.tasks.set(key, task);
      throw error;
    }
    this.memory.delete(key);
    this.errors.delete(key);
  }

  async catchUp(tasks = this.tasks.values()) {
    for (const task of tasks) {
      if (!task.tracked) continue;
      const key = keyOf(task);
      try {
        try {
          await this.refresh(task);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          const file = await this.index.resolve(task, task.workspacePath);
          const moved = { ...task, file };
          await this.refresh(moved);
          this.tasks.set(key, moved);
          try {
            await this.save();
          } catch (saveError) {
            this.tasks.set(key, task);
            throw saveError;
          }
        }
        if (this.errors.delete(key)) this.changed(task);
      } catch {
        if (!this.errors.has(key)) {
          this.errors.set(key, 'Waiting for a readable matching transcript.');
          this.changed(task);
        }
      }
    }
  }

  async refresh(task) {
    const key = keyOf(task);
    const update = await this.readChanges(task, this.memory.get(key));
    if (!update) return;
    if (update.snapshot) {
      await replaceJson(this.snapshotPath(task), update.snapshot);
      this.changed(task, update.snapshot);
    }
    this.memory.set(key, update.memory);
  }

  async readChanges(task, prior) {
    const handle = await open(task.file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const stat = await handle.stat();
      const signature = [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':');
      if (prior?.signature === signature) return;
      const inode = stat.dev + ':' + stat.ino;
      const append = prior && prior.inode === inode && prior.cursor < stat.size &&
        (await suffix(handle, prior.cursor)) === prior.suffix;
      if (!append && !(await verifySource(task, task.workspacePath, task.file, this.index.roots))) {
        throw new Error('Transcript identity changed.');
      }
      // Rebuild the parser context from the source on activation or rotation.
      const calls = new Set(append ? prior.calls : []);
      const { records, cache, cursor } = await readRecords(handle, append ? prior.cursor : 0, stat.size, task.provider, calls);
      const memory = { records: append ? prior.records.concat(cache) : cache, inode, cursor, signature, calls,
        suffix: await suffix(handle, cursor), revision: prior?.revision };
      let snapshot;
      if (!append || records.some(Boolean)) {
        const all = [];
        if (append) {
          for (const record of prior.records) {
            all.push(record instanceof RecordRange ? await record.read(handle, task.provider) : record);
          }
        }
        const result = this.parse(task.provider, all.concat(records), task.sessionId);
        if (result.sessionId !== task.sessionId) throw new Error('Transcript no longer matches the session.');
        memory.revision = revisionOf(result.turns);
        if (memory.revision !== prior?.revision) {
          snapshot = { cursor, revision: memory.revision, turns: result.turns };
        }
      }
      return { memory, snapshot };
    } finally {
      await handle.close();
    }
  }
}
