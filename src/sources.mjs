import { constants } from 'node:fs';
import { open, opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, relative, isAbsolute } from 'node:path';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const uuidPattern = new RegExp('^' + uuid + '$', 'i');
const rolloutPattern = new RegExp('^rollout-.+-(' + uuid + ')\\.jsonl$', 'i');
export const providers = ['codex', 'claude'];
export const keyOf = ({ provider, sessionId }) => provider + '/' + sessionId;

export function validIdentity({ provider, sessionId } = {}) {
  return providers.includes(provider) && typeof sessionId === 'string' && uuidPattern.test(sessionId);
}

export function providerRoots(env = process.env, home = homedir()) {
  const codex = env.CODEX_HOME || join(home, '.codex');
  return {
    codex: [join(codex, 'sessions'), join(codex, 'archived_sessions')],
    claude: [join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects')]
  };
}

export function inside(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel);
}

async function* transcripts(root, provider, depth = 0) {
  let directory;
  try {
    directory = await opendir(root);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return;
    throw error;
  }
  for await (const entry of directory) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      const isClaudeProject = provider === 'claude' && depth === 0;
      const isCodexDate = provider === 'codex' && depth < 3 && /^\d+$/.test(entry.name);
      if (isClaudeProject || isCodexDate) yield* transcripts(path, provider, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    const id = provider === 'codex' ? rolloutPattern.exec(entry.name)?.[1] : basename(entry.name, '.jsonl');
    if (entry.name.endsWith('.jsonl') && id && uuidPattern.test(id)) yield [id, path];
  }
}

export class SourceIndex {
  constructor(roots) {
    this.roots = roots;
    this.paths = new Map();
    this.expiresAt = 0;
  }

  async refresh(force = false) {
    if (!force && Date.now() < this.expiresAt) return;
    const paths = new Map();
    for (const provider of providers) {
      for (const root of this.roots[provider]) {
        for await (const [sessionId, file] of transcripts(root, provider)) {
          const key = keyOf({ provider, sessionId });
          if (!paths.has(key)) paths.set(key, []);
          paths.get(key).push(file);
        }
      }
    }
    this.paths = paths;
    this.expiresAt = Date.now() + 5000;
  }

  async resolve(candidate, workspacePath) {
    const key = keyOf(candidate);
    await this.refresh();
    const matches = [];
    for (const file of this.paths.get(key) || []) {
      if (await verifySource(candidate, workspacePath, file, this.roots)) matches.push(file);
    }
    if (matches.length !== 1) {
      throw new Error(matches.length ? 'Multiple transcripts match this session.' : 'No local transcript matches this workspace and session ID.');
    }
    return matches[0];
  }
}

export async function verifySource(candidate, workspacePath, file, roots) {
  // Check both the configured store and the file after resolving symlinks.
  let handle;
  try {
    const actual = await realpath(file);
    let allowed = false;
    for (const root of roots[candidate.provider]) {
      const rootPath = await realpath(root).catch(() => null);
      if (rootPath && inside(rootPath, actual)) allowed = true;
    }
    if (!allowed) return false;
    handle = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const expected = await realpath(workspacePath);
    // Claude can put several non-message records before its first session marker.
    const decoder = new TextDecoder();
    const buffer = Buffer.alloc(64 * 1024);
    let pending = '';
    let offset = 0;
    while (offset < 4 * 1024 * 1024) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      pending += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        const metadata = candidate.provider === 'codex'
          ? event.type === 'session_meta' && event.payload
          : event;
        if (!metadata?.cwd) continue;
        if (candidate.provider === 'codex' && (metadata.source?.subagent || metadata.thread_source === 'subagent')) return false;
        if (candidate.provider === 'claude' && metadata.isSidechain === true) continue;
        const id = candidate.provider === 'codex' ? (metadata.id ?? metadata.session_id) : metadata.sessionId;
        if (!id) continue;
        // Forked Claude transcripts can begin with inherited parent records.
        if (id !== candidate.sessionId) {
          if (candidate.provider === 'codex') return false;
          continue;
        }
        return (await realpath(metadata.cwd)) === expected;
      }
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
  } finally {
    await handle?.close();
  }
  return false;
}
