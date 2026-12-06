import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { channel } from 'node:diagnostics_channel';
import { allocateLease } from '../studio/leases.js';
import { Studio } from '../studio/manager.js';
import { resolveProjectFolder, within } from '../studio/snapshot.js';
import { serveMedia } from '../studio/source-media.js';

export function versionDirectory(origin, stateDir) {
  const key = createHash('sha256')
    .update(process.platform === 'win32' ? origin.toLowerCase() : origin)
    .digest('hex');
  return stateDir && path.join(stateDir, 'versions', key);
}
export async function recoverWorkingTree(folder, stateDir) {
  const origin = await resolveProjectFolder(folder),
    directory = versionDirectory(origin, stateDir),
    file = path.join(directory, 'versions.sqlite');
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  let pending;
  try {
    pending =
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sandbox_restore'")
        .get() && db.prepare('SELECT id FROM sandbox_restore LIMIT 1').get();
  } finally {
    db.close();
  }
  if (!pending) return;
  const versions = new ProjectVersions(
    { snapshot: { origin, root: origin, files: new Map() } },
    stateDir,
    '',
  );
  try {
    await versions.work('recoverRestore');
  } finally {
    await versions.close();
  }
}
export class ProjectVersions {
  constructor(project, stateDir, studioOrigin, browserCacheDir) {
    this.browserCacheDir = browserCacheDir;
    const { origin, root, files } = project.snapshot;
    this.origin = origin;
    this.studioOrigin = studioOrigin;
    const folder = versionDirectory(origin, stateDir);
    if (folder && within(origin, folder))
      throw Error('Choose a project outside TraceCode’s own version storage.');
    const metrics = channel('tracecode.repository.checkpoint');
    const { privacyRevision, captureStamps, sourceStamps } = project.snapshot;
    const reuse =
      files.size >= 64 && captureStamps
        ? {
            origin,
            privacyRevision,
            captureStamps,
            sourceStamps,
            ignoredDirs: project.snapshot.ignoredDirs,
          }
        : null;
    this.worker = new Worker(new URL('./version-worker.js', import.meta.url), {
      workerData: {
        origin,
        folder,
        measureCheckpoint: metrics.hasSubscribers,
        baseline: {
          root,
          files,
          unavailableBuildRules: project.snapshot.unavailableBuildRules,
          ...reuse,
        },
        owner: randomBytes(12).toString('hex'),
      },
      execArgv: [],
    });
    this.jobs = new Map();
    this.next = 0;
    this.comparing = Promise.resolve();
    const fail = (e) => {
      this.error = e;
      for (const job of this.jobs.values()) job.reject(e);
      this.jobs.clear();
    };
    this.worker.on('error', fail);
    this.worker.on('exit', () => fail(Error('The version workspace closed.')));
    this.worker.on('message', ({ id, result, error, checkpointMetrics }) => {
      if (checkpointMetrics) {
        if (metrics.hasSubscribers) metrics.publish(checkpointMetrics);
        return;
      }
      const job = this.jobs.get(id);
      if (!job) return;
      this.jobs.delete(id);
      error ? job.reject(Error(error)) : job.resolve(result);
    });
  }
  work(op, args = {}) {
    if (this.error) return Promise.reject(this.error);
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject });
      this.worker.postMessage({ id, op, args });
    });
  }
  async list(refresh, knownGeneration) {
    if (refresh) await this.work('checkpoint', { verifyWorking: true });
    return this.work('list', {
      checked: !!refresh,
      knownGeneration: refresh ? undefined : knownGeneration,
    });
  }
  async mediaSource(args) {
    const meta = await this.work('media', { version: args.version, file: args.file });
    if (!meta || meta.hash !== args.hash) return { meta: null, input: null };
    const store = this;
    return {
      meta,
      input: {
        async *stream(first = 0, last = meta.bytes - 1) {
          while (first <= last) {
            const count = Math.min(524288, last - first + 1);
            yield await store.work('mediaPart', { hash: meta.hash, first, count });
            first += count;
          }
        },
      },
    };
  }
  async media(req, res, args) {
    const { meta, input } = await this.mediaSource(args);
    return serveMedia(req, res, meta, input?.stream);
  }
  pairAction(fn) {
    const job = this.comparing.then(fn);
    this.comparing = job.catch(() => {});
    return job;
  }
  need(id) {
    if (!this.pair || this.pair.id !== id) throw Error('This comparison has closed.');
    return this.pair;
  }
  side(a) {
    if (!['left', 'right'].includes(a.side)) throw Error('Choose a side of this comparison.');
    const side = this.need(a.pair).sides[a.side];
    if (!side?.studio.current) throw Error('Choose an available side of this comparison.');
    return side;
  }
  startPair(left, right, choice = null) {
    return this.pairAction(async () => {
      if (left === right) throw Error('Choose two different versions.');
      if (
        this.pair?.sides.left.version === left &&
        this.pair.sides.right.version === right &&
        this.pair.choice === JSON.stringify(choice)
      )
        return this.comparisonState(this.pair.id, true);
      await this.work('diff', { left, right });
      await this.releasePair();
      const pair = { id: randomBytes(12).toString('hex'), choice: JSON.stringify(choice), sides: {} };
      this.pair = pair;
      await Promise.all(
        [
          ['left', left],
          ['right', right],
        ].map(async ([name, version]) => {
          const side = {
            version,
            studio: new Studio(this.studioOrigin, { browserCacheDir: this.browserCacheDir }),
          };
          pair.sides[name] = side;
          try {
            side.lease = await allocateLease();
            const root = path.join(side.lease.dir, 'project');
            const restored = await this.work('restore', { version, root });
            await side.studio.open(root, undefined, {
              choice,
              historical: true,
              unavailableBuildRules: restored.unavailableBuildRules,
            });
          } catch (e) {
            side.error = e.message;
          }
        }),
      );
      return this.comparisonState(pair.id, true);
    });
  }
  async comparisonState(id, force = false) {
    const pair = this.need(id);
    const matches = await this.work('workingVersions', { force });
    this.need(id);
    pair.workingVersions = matches;
    return this.state(id);
  }
  state(id) {
    const pair = this.need(id),
      sides = {};
    for (const [name, s] of Object.entries(pair.sides)) {
      const p = s.studio.current,
        r = p?.run,
        t = r?.target;
      sides[name] = {
        version: s.version,
        notice:
          p?.launchNotice ??
          (r?.browserSurface
            ? 'Showing the captured browser interface. Server processes are offline.'
            : undefined),
        error: s.error || r?.error,
        status: r?.status || 'choose-target',
        view: t?.view,
        preview: r?.preview?.origin,
        previewEntry: r?.preview?.entryUrl,
        run: r?.id,
        target: t?.id,
        executable: r?.executables,
        output: r?.output?.slice(-6000),
        exitCode: r?.exitCode,
        targets:
          p?.targets
            .filter((t) => !p.needsChoice || p.launchChoices.includes(t.id))
            .map((t) => ({
              id: t.id,
              title: t.pageTitle || t.title,
              kind: t.kind,
              blocked: t.blocked || (t.adapter === 'source' ? 'Source inspection only' : null),
            })) ?? [],
        tables: r?.schema?.tables.map((t) => ({ id: t.id, name: t.name, columns: t.columns.length })),
        engine: r?.schema?.engine,
        declaredOnly: r?.schema?.declaredOnly,
        styles: r?.styles?.rules
          .slice(0, 200)
          .map(({ selector, file, line }) => ({ selector, file, line })),
      };
    }
    return { id, sides, workingVersions: pair.workingVersions ?? null };
  }
  async launch(a) {
    const s = this.side(a);
    await s.studio.launch(s.studio.current.id, a.target, a.executable);
    return this.state(a.pair);
  }
  async rows(a) {
    const r = this.side(a).studio.current.run;
    if (!r?.schema?.tables.some((t) => t.id === a.table))
      throw Error('Select a table in this version.');
    const args = { table: a.table, offset: a.offset ?? 0 };
    return r.rows(args);
  }
  async input(a) {
    const r = this.side(a).studio.current.run;
    if (r?.status !== 'running') throw Error('This version is not running.');
    if (r.target.view === 'native-game') await r.runner.control(a.input);
    else if (
      r.target.view === 'console' &&
      r.runner?.app &&
      typeof a.input?.text === 'string' &&
      a.input.text.length <= 2048
    )
      r.runner.app.stdin.write(a.input.text + '\n');
    else throw Error('This version does not accept console input.');
    return {};
  }
  display(a, res) {
    const r = this.side(a).studio.current.run;
    if (!r || r.id !== a.run || r.status !== 'running' || r.target.view !== 'native-game')
      throw Error('The display is unavailable.');
    r.runner.display.subscribe(res);
  }
  async releasePair() {
    const p = this.pair;
    this.pair = null;
    if (!p) return;
    const results = await Promise.allSettled(
      Object.values(p.sides).map(async (s) => {
        try {
          await s.studio.close();
        } finally {
          await s.lease?.release();
        }
      }),
    );
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }
  stopPair(id) {
    return this.pairAction(async () => {
      if (!id || this.pair?.id === id) await this.releasePair();
      return {};
    });
  }
  close() {
    this.closing ??= this.dispose();
    return this.closing;
  }
  async dispose() {
    try {
      await this.stopPair();
    } finally {
      try {
        if (!this.error) await this.work('close');
      } finally {
        await this.worker.terminate();
      }
    }
  }
}
