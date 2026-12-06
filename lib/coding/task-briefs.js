import { sourceMedia } from '../studio/source-media.js';
import { selectedReceipts } from './source-choices.js';
import { projectPath } from './project-path.js';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { channel } from 'node:diagnostics_channel';
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { selectionSeeds } from './selection.js';
import { visualEvidence } from './visual-evidence.js';
import { referenceImage } from './reference-image.js';
import { approaches, interpretTask } from './task-intent.js';
import { copyWording } from './request-language.js';
import { recentRecording } from './recording-match.js';
import { performanceEvidence, timingWords } from './performance-evidence.js';
const navigation = new WeakMap();
export const packetNavigator = (packet) => navigation.get(packet);
export class ProjectBriefs {
  constructor(p) {
    this.project = p;
    this.picks = new Map();
    this.references = p.requestReferences ?? new Map();
    this.sentChoices = new Set();
    this.queued = new Map();
    this.lookups = new Map();
    const { origin, root, files, sourceStamps, objectIds, searchBytes, ignoredDirs } = p.snapshot;
    const searchMetrics = channel('tracecode.repository.index');
    this.worker = new Worker(new URL('./task-worker.js', import.meta.url), {
      workerData: {
        id: p.id,
        measureIndex: searchMetrics.hasSubscribers,
        snapshot: { origin, root, files, sourceStamps, objectIds, searchBytes, ignoredDirs },
      },
      execArgv: [],
    });
    this.worker.on('message', (result) => {
      if (result.indexMetrics && searchMetrics.hasSubscribers)
        searchMetrics.publish(result.indexMetrics);
      if (result.navigation) {
        const item = this.lookups.get(result.navigation);
        if (item) {
          clearTimeout(item.timer);
          this.lookups.delete(result.navigation);
          if (result.error) item.reject(Error(result.error));
          else item.resolve(result.value);
        }
        return;
      }
      const job = this.active;
      if (!job || job.id !== result.id) return;
      clearTimeout(job.timer);
      this.active = null;
      if (job.obsolete) job.reject(Error('The selection changed.'));
      else if (result.error) job.reject(new Error(result.error));
      else {
        this.worker.postMessage({ accept: result.packet.id, promote: !this.queued.has(job.kind) });
        if (!job.args.raw) this.latest = { packet: result.packet, task: job.args.task, key: job.key };
        if (result.policy) {
          let referencePolicy;
          const navigate = (options) =>
            this.lookup(
              options.importers
                ? (referencePolicy ??= {
                    ...result.policy,
                    navigationRequest: randomBytes(12).toString('hex'),
                  })
                : result.policy,
              options,
            );
          navigate.largeProject = result.policy.largeProject;
          navigate.unrestrictedReportScope = !result.policy.only && !result.policy.blocked.size;
          if (result.policy.applicationFiles)
            navigate.applicationFiles = result.policy.applicationFiles;
          navigation.set(result.packet, navigate);
        }
        job.resolve(result.packet);
      }
      if (this.queued.size) {
        const [kind, next] = this.queued.entries().next().value;
        this.queued.delete(kind);
        this.run(next);
      }
    });
    this.worker.on('error', () => this.close('Local request preparation stopped. Try again.'));
    this.worker.on('exit', () => this.close('The project for this request has closed.'));
    this.counter = 0;
  }
  lookup(policy, options) {
    if (this.closed || this.lookups.size >= 4)
      return Promise.reject(Error('Project context is currently unavailable.'));
    const id = ++this.counter;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.lookups.delete(id);
        reject(Error('Project context timed out. Narrow the question.'));
      }, 45000);
      this.lookups.set(id, { resolve, reject, timer });
      this.worker.postMessage({ id, navigation: { ...options, policy } });
    });
  }
  remember(map, item, max) {
    const id = randomBytes(8).toString('hex');
    map.set(id, item);
    if (map.size > max) map.delete(map.keys().next().value);
    return id;
  }
  pick(p, picked, raw) {
    if (this.pickRun !== p.run.id) {
      this.clearPicks();
      this.pickRun = p.run.id;
    }
    const appearance = visualEvidence(p, raw.appearance);
    const location = {
      file: raw.file,
      line: raw.line,
      column: raw.column,
      hash: p.snapshot.files.get(raw.file)?.hash,
    };
    // Keep recent measurements in memory. Older receipts remain available
    // for the active run in an anonymous SQLite database, deleted on close.
    if (this.picks.size >= 160) {
      if (!this.pickOverflow) {
        this.pickOverflow = new DatabaseSync('');
        this.pickOverflow.exec(
          'PRAGMA page_size=4096; PRAGMA max_page_count=16384; CREATE TABLE picks(id TEXT PRIMARY KEY, evidence TEXT NOT NULL) WITHOUT ROWID',
        );
        this.saveOldPick = this.pickOverflow.prepare('INSERT INTO picks VALUES(?,?)');
        this.readOldPick = this.pickOverflow.prepare('SELECT evidence FROM picks WHERE id=?');
      }
      const [id, record] = this.picks.entries().next().value;
      try {
        this.saveOldPick.run(id, JSON.stringify(record));
      } catch (error) {
        if (error.errcode === 13)
          throw Error(
            'The local preview measurement store is full. Remove unused items before choosing more.',
          );
        throw error;
      }
      this.picks.delete(id);
    }
    const pickId = randomBytes(8).toString('hex');
    this.picks.set(pickId, {
      selection: JSON.stringify(picked.selection),
      label: picked.label,
      evidence: picked.evidence,
      location,
      appearance,
      run: p.run.id,
    });
    return { pickId, appearance, location };
  }
  pickEvidence(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id)) return;
    const recent = this.picks.get(id);
    if (recent) return recent;
    const stored = this.readOldPick?.get(id);
    return stored && JSON.parse(stored.evidence);
  }
  releasePicks(ids) {
    if (
      !Array.isArray(ids) ||
      ids.length > 256 ||
      ids.some((id) => typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id))
    )
      throw Error('Invalid preview measurement receipts.');
    if (this.pickOverflow) {
      this.pickOverflow
        .prepare('DELETE FROM picks WHERE id IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify(ids));
      if (!this.pickOverflow.prepare('SELECT 1 FROM picks LIMIT 1').get()) this.closePickOverflow();
    }
    for (const id of ids) this.picks.delete(id);
  }
  clearPicks() {
    this.picks.clear();
    this.closePickOverflow();
  }
  closePickOverflow() {
    this.pickOverflow?.close();
    this.pickOverflow = this.saveOldPick = this.readOldPick = null;
  }
  reference(a) {
    if (a.file !== undefined) {
      if (a.id && a.data === undefined) {
        const v = this.project.selectedVisuals?.get(a.id);
        return {
          available:
            !!v &&
            v.file === a.file &&
            v.hash === a.hash &&
            this.project.snapshot.files.get(a.file)?.hash === v.hash,
        };
      }
      const meta = this.project.snapshot.files.get(a.file),
        media = sourceMedia(a.file, meta);
      if (!media || meta.hash !== a.hash || typeof a.data !== 'string' || a.data.length > 262144)
        throw Error('The selected media changed or its preview is too large.');
      const properties = referenceImage(a.data);
      const previews = (this.project.selectedVisuals ??= new Map());
      const existing = [...previews.entries()].find(
        ([, v]) => v.file === a.file && v.hash === a.hash && v.data === a.data,
      );
      const id =
        existing?.[0] ?? this.remember(previews, { file: a.file, hash: a.hash, data: a.data }, 64);
      return { id, ...properties };
    }
    const properties = referenceImage(a.data);
    const name =
      String(a.name ?? 'Reference')
        .replace(/[/\\\x00-\x1f\x7f]/g, ' ')
        .slice(0, 100) || 'Reference';
    const meta = { name, ...properties };
    const id = this.remember(this.references, { meta, data: a.data }, 8);
    return { id, ...meta };
  }
  prepare(a) {
    const task = typeof a.task === 'string' ? a.task.trim() : '',
      choice = a.choice ?? 'auto',
      outcome = a.outcome ?? '',
      scope = a.scope,
      budget = a.budget ?? 'auto';
    if (!task || task.length > 8000 || typeof outcome !== 'string' || outcome.length > 700)
      throw Error('Describe the request and keep the success check under 700 characters.');
    if (
      (choice !== 'auto' && !Object.hasOwn(approaches, choice)) ||
      (scope !== undefined && !['direct', 'related'].includes(scope)) ||
      (budget !== 'auto' && ![4096, 12288, 32768].includes(budget))
    )
      throw Error('Choose valid request settings.');
    const selection = a.selection ?? null,
      notes = [],
      p = this.project;
    const scopes = new Map();
    const onScope = timingWords.test(task + ' ' + outcome + ' ' + (a.previousRequest?.task ?? ''))
      ? (id, scope) => {
          if (!scopes.has(id)) scopes.set(id, []);
          scopes.get(id).push(scope);
        }
      : undefined;
    const basis = selection
      ? selectionSeeds(p, selection, (n) => notes.push(n), undefined, onScope)
      : {
          seeds: [],
          title: basename(p.snapshot.origin),
          facts: [
            'Project-wide request',
            ...(p.targets ?? [])
              .slice(0, 3)
              .map((t) => 'Detected target · ' + t.kind + (t.entry ? ' · ' + t.entry : '')),
          ],
        };
    for (const member of basis.members ?? []) {
      if (!member.pickId) continue;
      const item = this.pickEvidence(member.pickId);
      if (!item || item.run !== p.run?.id || item.selection !== JSON.stringify(member.selection))
        throw Error('A selected preview item has expired. Pick it again to refresh its evidence.');
      Object.assign(member, {
        location: item.location,
        label: item.label,
        evidence: item.evidence,
        appearance: item.appearance,
      });
    }
    const picked = this.pickEvidence(a.pickId);
    const appearance =
      picked?.run === p.run?.id && picked?.selection === JSON.stringify(selection)
        ? picked.appearance
        : null;
    const photo = this.references.get(a.referenceId);
    if (a.referenceId && !photo) throw Error('The reference image expired. Attach it again.');
    const wording = task + '\n' + outcome;
    const observed = basis.members?.map((m) => m.recording).filter(Boolean) ?? [];
    const context = {
      request: task,
      previousReadOnly: a.previousReadOnly,
      selection,
      appearance: appearance || basis.members?.find((m) => m.appearance)?.appearance,
      reference: photo?.meta ?? basis.fileAssets?.find((a) => a.visualId),
      recording:
        basis.recording ??
        (observed.length
          ? {
              errors: observed.some((r) => r.errors),
              layers: [...new Set(observed.flatMap((r) => r.layers))],
            }
          : null),
    };
    const recordings = [basis.recording, ...observed].filter(Boolean);
    context.workerErrors = recordings.some((r) =>
      [r, ...(r.steps ?? [])].some((step) => step.background?.workers.some((w) => w.errors > 0)),
    );
    let interpretation = interpretTask(wording, choice, context);
    if (interpretation.intent === 'general' && a.previousRequest)
      interpretation = interpretTask(a.previousRequest.task, choice, context);
    if (
      !basis.recording &&
      interpretation.runtime &&
      !interpretation.selectedOnly &&
      scope !== 'direct'
    ) {
      const match = recentRecording(
        p,
        copyWording(wording).searchText,
        selection,
        interpretation.intent === 'diagnose' || interpretation.secondary === 'diagnose',
      );
      if (match) {
        const path = selectionSeeds(
          p,
          { kind: 'interaction', traceId: match.traceId, rootSpanId: match.rootSpanId },
          (note) => notes.push(note),
          undefined,
          onScope,
        );
        basis.recording = {
          ...path.recording,
          matched: path.title,
          traceId: match.traceId,
          rootSpanId: match.rootSpanId,
        };
        basis.seeds.push(...path.seeds);
        basis.facts.push('Matching recorded interaction · ' + path.title, ...path.facts);
      }
    }
    const excluded = a.excluded ?? [];
    if (
      !Array.isArray(excluded) ||
      excluded.length > 20 ||
      excluded.some((v) => typeof v !== 'string' || !projectPath(v))
    )
      throw Error('Choose a captured file to exclude.');
    const args = {
      task,
      choice,
      outcome: outcome.trim(),
      scope,
      budget,
      selection,
      basis,
      interpretation,
      previousRequest: a.previousRequest ?? null,
      priorSites: a.priorSites,
      notes,
      appearance,
      reference: photo ? { id: a.referenceId, ...photo.meta } : null,
      excluded,
    };
    const timing = scopes.size && !(interpretation.visual && !interpretation.runtime) ? scopes : null;
    const revision = timing
      ? p.archive.store.sql
          .prepare('SELECT data_version AS external,total_changes() AS local FROM pragma_data_version')
          .get()
      : null;
    const key = JSON.stringify([args, revision]);
    args.previousPacket = this.latest?.key === key ? this.latest.packet.id : null;
    args.drafting = a.drafting === true;
    return this.enqueue(args, key, timing);
  }
  select(a) {
    if (!a.selection || (a.budget !== undefined && ![4096, 12288, 32768].includes(a.budget)))
      throw Error('Invalid source selection.');
    const notes = [],
      basis = selectionSeeds(this.project, a.selection, (n) => notes.push(n));
    const scope =
      a.scope ?? (interpretTask('', 'auto', { selection: a.selection }).visual ? 'direct' : 'related');
    return this.enqueue(
      { raw: true, selection: a.selection, basis, notes, scope, budget: a.budget ?? 'auto' },
      null,
      null,
    );
  }
  enqueue(args, key, timing) {
    if (this.closed) return Promise.reject(Error('This request workspace has closed.'));
    const kind = args.raw ? 'select' : 'task';
    return new Promise((resolve, reject) => {
      const job = { id: ++this.counter, kind, key, args, timing, resolve, reject };
      if (!this.active) {
        this.run(job);
        return;
      }
      if (args.raw && this.active.args.raw) this.active.obsolete = true;
      this.queued
        .get(kind)
        ?.reject(Error(args.raw ? 'The selection changed.' : 'The request changed.'));
      this.queued.delete(kind);
      this.queued.set(kind, job);
    });
  }
  run(job) {
    this.active = job;
    job.timer = setTimeout(
      () => this.close('Local analysis timed out. Choose a narrower source location and retry.'),
      job.args.raw ? 20000 : 45000,
    );
    const send = () => {
      if (this.active !== job) return;
      const allowed = new Set(this.project.sourceChoices?.keys());
      for (const id of this.sentChoices) if (!allowed.has(id)) this.sentChoices.delete(id);
      const choices = selectedReceipts(this.project, job.args.basis.seeds, this.sentChoices);
      this.worker.postMessage({ id: job.id, args: job.args, allowed, choices });
      for (const id of choices.keys()) this.sentChoices.add(id);
    };
    if (!job.timing) {
      send();
      return;
    }
    performanceEvidence(this.project, job.args.basis, job.timing, () => this.active === job).then(
      (result) => {
        job.args.performance = result;
        send();
      },
      () => {
        job.key = null;
        job.args.notes.push('Historical timing was unavailable while preparing this request.');
        send();
      },
    );
  }
  close(message = 'The project changed.') {
    if (this.closed) return;
    this.closed = true;
    for (const job of [this.active, ...this.queued.values()])
      if (job) {
        clearTimeout(job.timer);
        job.reject(new Error(message));
      }
    this.active = this.latest = null;
    this.queued.clear();
    for (const lookup of this.lookups.values()) {
      clearTimeout(lookup.timer);
      lookup.reject(Error(message));
    }
    this.lookups.clear();
    this.clearPicks();
    this.references.clear();
    this.sentChoices.clear();
    return this.worker.terminate();
  }
}
