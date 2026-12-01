import { createHash } from 'node:crypto';
import { analyzeOutline, buildOutline, createOutlineQueue } from './branches.mjs';

const graphPageBytes = 64 * 1024;

export function graphPage(graph, offset = 0) {
  if (!Number.isInteger(offset) || offset < 0 || offset > graph.milestones.length) {
    throw new Error('Invalid milestone offset.');
  }
  let bytes = 0;
  let index = offset;
  const milestones = [];
  for (; index < graph.milestones.length; index++) {
    let milestone = graph.milestones[index];
    let size = Buffer.byteLength(JSON.stringify(milestone)) + 1;
    if (size > graphPageBytes) {
      const refs = milestone.artifactRefs;
      milestone = {...milestone, artifactRefs: [], omittedArtifactCount: refs.length};
      size = Buffer.byteLength(JSON.stringify(milestone)) + 1;
      for (const ref of refs) {
        const extra = Buffer.byteLength(JSON.stringify(ref)) + 1;
        if (size + extra > graphPageBytes) break;
        milestone.artifactRefs.push(ref);
        milestone.omittedArtifactCount--;
        size += extra;
      }
    }
    if (bytes + size > graphPageBytes && milestones.length) break;
    bytes += size;
    milestones.push(milestone);
  }
  return { ...graph, milestones, nextOffset: index < graph.milestones.length ? index : null };
}

function projection(graph) {
  const { analysis, ...visible } = graph;
  const revision = createHash('sha256').update(JSON.stringify(visible)).digest('hex');
  return { ...visible, revision };
}

// The tracker serializes fact updates, stop and publication. Inference runs outside that queue.
export class OutlineAnalysis {
  constructor({load, save, serialize, changed, analyze = analyzeOutline}) {
    this.load = load;
    this.save = save;
    this.serialize = serialize;
    this.changed = changed;
    this.analyze = analyze;
    this.entries = new Map();
    this.closed = false;
  }

  async update(key, snapshot, settings) {
    if (this.closed) return;
    let entry = this.entries.get(key);
    const settingsKey = JSON.stringify([settings.endpoint, settings.model]);
    if (entry?.factRevision === snapshot.revision && entry.settingsKey === settingsKey) return;
    if (!entry) {
      entry = { saved: await this.load(key) };
      if (this.closed) return;
      this.entries.set(key, entry);
    }
    if (entry.settingsKey !== settingsKey) {
      entry.queue?.stop();
      entry.queue = null;
    }
    entry.factRevision = snapshot.revision;
    entry.settingsKey = settingsKey;
    const saved = entry.saved?.settingsKey === settingsKey ? entry.saved : null;
    if (saved?.factRevision === snapshot.revision) {
      entry.graph = projection(saved.graph);
      entry.status = 'ready';
      entry.through = saved.graph.analysis?.throughTurn ?? null;
      return;
    }
    const facts = buildOutline(snapshot.turns, saved?.graph);
    entry.graph = projection(facts);
    entry.through = facts.analyzedThroughTurn ?? null;
    entry.status = settings.endpoint ? 'pending' : 'rules';
    if (!settings.endpoint) return;
    if (!entry.queue) {
      entry.queue = createOutlineQueue({
        analyze: this.analyze,
        publish: (revision, graph) => this.serialize(async () => {
          if (this.entries.get(key) !== entry || entry.factRevision !== revision || entry.settingsKey !== settingsKey) return;
          const next = { factRevision: revision, settingsKey, graph };
          await this.save(key, next);
          entry.saved = next;
          entry.graph = projection(graph);
          entry.through = graph.analysis?.throughTurn ?? null;
          entry.status = 'ready';
          this.changed();
        }),
        onError: revision => {
          if (this.entries.get(key) !== entry || entry.factRevision !== revision || entry.settingsKey !== settingsKey) return;
          entry.status = 'unavailable';
          this.changed();
        }
      });
    }
    entry.queue.update(snapshot.revision, snapshot.turns, { ...settings, previous: saved?.graph });
  }

  async view(key, snapshot, settings) {
    const entry = this.entries.get(key);
    if (entry?.factRevision === snapshot.revision) {
      return { graph: entry.graph, analysisStatus: entry.status, analyzedThroughTurn: entry.through };
    }
    const stored = await this.load(key);
    const settingsKey = settings && JSON.stringify([settings.endpoint, settings.model]);
    const saved = !settingsKey || stored?.settingsKey === settingsKey ? stored : null;
    const graph = saved?.factRevision === snapshot.revision ? saved.graph : buildOutline(snapshot.turns, saved?.graph);
    return { graph: projection(graph), analysisStatus: graph.mode === 'local' ? 'ready' : 'rules',
      analyzedThroughTurn: graph.analysis?.throughTurn ?? graph.analyzedThroughTurn ?? null };
  }

  stop(key) {
    this.entries.get(key)?.queue?.stop();
    this.entries.delete(key);
  }

  close() {
    this.closed = true;
    for (const key of this.entries.keys()) this.stop(key);
  }
}
