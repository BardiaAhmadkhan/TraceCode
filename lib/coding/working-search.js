import { assertPublicPath, projectPrivacy } from '../security/private-paths.js';
import { SearchBlobs } from './search-blobs.js';
import { readSearchBytes } from './search-pages.js';
import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileLimit, readText } from './files.js';
import { needleOf } from './literal-search.js';
import { snapshotProject } from '../studio/snapshot.js';

function retain(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

// The main process owns the private copies and permission state. The worker only
// receives those copies and never reads a changing project behind a page cursor.
export class WorkingSearch {
  constructor(root, signal, include, witnesses, privacy, verificationFiles, capture) {
    this.capture = capture?.files?.size >= 64 ? capture : null;
    Object.assign(this, { root, signal, include, witnesses, privacy, verificationFiles });
    this.views = new Map();
    this.cursors = new Map();
    this.receipts = new Map();
    this.tokens = new Map();
    this.secret = randomBytes(32);
    this.queue = Promise.resolve();
    this.pending = new Map();
    this.seq = 0;
    this.abort = () => this.stopWorker();
    signal.addEventListener('abort', this.abort, { once: true });
  }
  stopWorker() {
    const worker = this.worker;
    this.worker = null;
    for (const { reject } of this.pending.values())
      reject(Error('Source search was interrupted. Start a fresh search.'));
    this.pending.clear();
    if (worker) this.stopping = worker.terminate().catch(() => {});
  }
  rpc(op, args) {
    this.signal.throwIfAborted();
    if (!this.worker) {
      this.projectionRevision = 0;
      const worker = new Worker(new URL('./search-worker.js', import.meta.url), { execArgv: [] });
      this.worker = worker;
      worker.on('message', ({ seq, value, error }) => {
        const job = this.pending.get(seq);
        if (!job) return;
        this.pending.delete(seq);
        if (error) job.reject(Error(error));
        else job.resolve(value);
      });
      const stopped = () => {
        if (this.worker === worker) {
          this.dirty = true;
          this.stopWorker();
        }
      };
      worker.on('error', stopped);
      worker.on('exit', stopped);
    }
    const seq = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(seq, { resolve, reject });
      try {
        this.worker.postMessage({ op, args, seq });
      } catch (error) {
        this.pending.delete(seq);
        reject(error);
      }
    });
  }
  async fresh() {
    const last = [...this.views.values()].at(-1);
    if (
      last &&
      last.verificationRevision === (this.verificationFiles?.revision ?? 0) &&
      !this.dirty &&
      (await last.snapshot.isCurrent())
    )
      return last;
    if (this.capture && !this.blobs) this.blobs = await SearchBlobs.open(this.capture.files);
    let snapshot;
    for (let attempt = 0; ; attempt++) {
      try {
        snapshot = await snapshotProject(this.root, {
          signal: this.signal,
          stable: true,
          textView: {
            include: this.include,
            maxBytes: fileLimit,
            ...(this.blobs && { store: this.blobs, capture: this.capture, previous: last?.snapshot }),
          },
        });
        break;
      } catch (error) {
        await this.blobs?.retain(this.views.values());
        if (
          attempt ||
          this.signal.aborted ||
          !(/changed while opening/.test(error.message) || ['ENOENT', 'ENOTDIR'].includes(error.code))
        )
          throw error;
      }
    }
    const id = randomBytes(10).toString('hex');
    try {
      const verificationRevision = this.verificationFiles?.revision ?? 0;
      await this.verificationFiles?.apply(snapshot);
      const names = [...snapshot.files.keys()].sort();
      await this.rpc('open', {
        id,
        root: snapshot.root,
        blobRoot: snapshot.blobRoot,
        buffers: this.blobs?.pages.buffers(),
        files: names.map((file) => {
          const meta = snapshot.files.get(file);
          const span = meta.stored && this.blobs?.pages.spans.get(meta.hash);
          return [file, span ? { ...meta, span } : meta];
        }),
      });
      const view = { id, names, snapshot, verificationRevision };
      this.views.set(id, view);
      this.dirty = false;
      if (this.views.size > 2) {
        const [old, previous] = this.views.entries().next().value;
        this.views.delete(old);
        try {
          await this.rpc('drop', { id: old });
        } finally {
          await previous.snapshot.close();
        }
      }
      await this.blobs?.retain(this.views.values());
      return view;
    } catch (error) {
      this.views.delete(id);
      await snapshot.close();
      await this.blobs?.retain(this.views.values());
      throw error;
    }
  }
  original(file, hash) {
    assertPublicPath(this.root, file);
    const revision = projectPrivacy(this.root).revision;
    for (const { snapshot } of this.views.values()) {
      if (snapshot.privacyRevision !== revision || snapshot.files.get(file)?.hash !== hash) continue;
      const blob = snapshot.files.get(file)?.stored;
      const resident = blob && this.blobs?.pages.get(hash);
      if (resident) return readSearchBytes(resident, hash);
      const source = readText(blob ? snapshot.blobRoot : snapshot.root, blob ? hash : file, {
        singleLink: true,
      });
      if (source.hash === hash) return source;
    }
    return null;
  }
  forget(match) {
    const hit = this.receipts.get(match);
    if (!hit) return;
    this.tokens.delete(hit.key);
    this.receipts.delete(match);
  }
  bind(hit, needle, generation = 'live') {
    const { at, hash, ...location } = hit;
    const key = createHmac('sha256', this.secret)
      .update(JSON.stringify([generation, hit.file, hash, at, needle]))
      .digest('hex');
    const token = this.tokens.get(key) ?? 'tc_match_' + randomBytes(12).toString('hex');
    if (!this.receipts.has(token) && this.receipts.size >= 4096)
      this.forget(this.receipts.keys().next().value);
    this.tokens.set(key, token);
    const prefix = hit.column - hit.excerptColumn;
    retain(
      this.receipts,
      token,
      {
        key,
        file: hit.file,
        hash,
        at,
        needle,
        line: hit.line,
        column: hit.column,
        before: hit.text.slice(Math.max(0, prefix - 48), prefix),
        after: hit.text.slice(prefix + needle.length, prefix + needle.length + 48),
      },
      4096,
    );
    this.witnesses.show(hit.file, hash, {
      line: hit.line,
      column: hit.excerptColumn,
      focusColumn: hit.column,
      focusLength: needle.split('\n', 1)[0].length,
      text: hit.text,
      endsLine: hit.endsLine,
    });
    return { ...location, match: token };
  }
  present(hits, needle, generation) {
    const rows = [];
    let anchor;
    for (const hit of hits) {
      const shared =
        anchor &&
        anchor.file === hit.file &&
        anchor.line === hit.line &&
        hit.line === hit.endLine &&
        hit.column >= anchor.column &&
        hit.endColumn <= anchor.end &&
        hit.text.length > needle.length + 32;
      if (shared) {
        const clipped = {
          ...hit,
          text: needle,
          excerptColumn: hit.column,
          endsLine: hit.endsLine && hit.endColumn === hit.excerptColumn + hit.text.length,
        };
        rows.push({ ...this.bind(clipped, needle, generation), contextFrom: anchor.number });
      } else {
        rows.push(this.bind(hit, needle, generation));
        anchor =
          hit.line === hit.endLine
            ? {
                file: hit.file,
                line: hit.line,
                column: hit.excerptColumn,
                end: hit.excerptColumn + hit.text.length,
                number: rows.length,
              }
            : null;
      }
    }
    return rows;
  }
  cursor(id, key, index, at) {
    for (const [token, c] of this.cursors)
      if (c.id === id && c.key === key && c.index === index && c.at === at) return token;
    let token;
    do {
      token = randomInt(1 << 20, 2 ** 46);
    } while (this.cursors.has(token));
    retain(this.cursors, token, { id, key, index, at }, 512);
    return token;
  }
  // Only overlapping fresh reads may share a validation. Seal admission before
  // looking at the filesystem. A request made after any reply gets a new check.
  request(tool, a) {
    let cohort;
    if (this.capture && (a.offset ?? 0) === 0) {
      if (!this.admission || this.admission.size >= 8) this.admission = { size: 0 };
      cohort = this.admission;
      cohort.size++;
    } else this.admission = null;
    const result = this.queue.then(() => this.page(tool, a, cohort));
    this.queue = result.catch(() => {});
    return result;
  }
  async currentView(cohort) {
    if (!cohort) return this.fresh();
    if (!cohort.sealed) {
      await nextTurn();
      if (this.admission === cohort) this.admission = null;
      cohort.sealed = true;
    }
    const view = cohort.view;
    if (
      view &&
      !this.dirty &&
      view.verificationRevision === (this.verificationFiles?.revision ?? 0) &&
      view.snapshot.privacyRevision === projectPrivacy(this.root).revision
    )
      return view;
    this.signal.throwIfAborted();
    if (this.closed) throw Error('This project search is closed.');
    return (cohort.view = await this.fresh());
  }
  checkPolicy(view) {
    if (projectPrivacy(this.root).revision !== view.snapshot.privacyRevision)
      throw Error('Project privacy settings changed. Start a fresh search.');
  }
  async protectedScan(view, args) {
    for (let round = 0; round < 4; round++) {
      const revision = this.privacy?.revision ?? 0;
      if (this.privacy?.limited)
        throw Error(
          'Private source inspection reached its limit. Use a smaller selection for this request.',
        );
      if (revision !== (this.projectionRevision ?? 0)) {
        await this.rpc('protect', { values: this.privacy.projection() });
        this.projectionRevision = revision;
      }
      const page = await this.rpc('scan', { ...args, collectPrivacy: !!this.privacy });
      this.checkPolicy(view);
      for (const file of page.marked ?? []) {
        const hash = view.snapshot.files.get(file)?.hash;
        if (!hash || this.privacy.seen(hash)) continue;
        const source = this.original(file, hash);
        if (!source) throw Error('Source changed during inspection. Start a fresh search.');
        this.privacy.observe(source.text, hash);
      }
      if ((this.privacy?.revision ?? 0) === revision) return page;
    }
    throw Error('The search covered too many new private sources. Narrow the search path.');
  }
  async page(tool, a, cohort) {
    this.signal.throwIfAborted();
    if (this.closed) throw Error('This project search is closed.');
    if (tool === 'list_directory') {
      const view = await this.currentView(cohort),
        prefix = a.dir ? a.dir + '/' : '';
      this.checkPolicy(view);
      const names = new Set();
      for (const file of view.names)
        if (file.startsWith(prefix) && (!this.privacy || this.privacy.conceal(file) === file)) {
          const name = file.slice(prefix.length).split('/')[0];
          if (!name.startsWith('.')) names.add(name);
        }
      if (!names.size && a.dir) throw Error('No visible project files were found in that directory.');
      if (names.size > 400) throw Error('Use list_files with a filter for this directory.');
      return [...names].sort();
    }
    const list = tool === 'list_files';
    const query = list ? (a.query ?? '').toLowerCase() : needleOf(a.text);
    const filter = list ? '' : (a.path ?? '');
    const key = JSON.stringify([tool, query, filter]),
      offset = a.offset ?? 0;
    let index = offset,
      at = 0,
      view;
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Choose a valid search offset.');
    if (offset > 15000) {
      const c = this.cursors.get(offset);
      if (!c || c.key !== key || !(view = this.views.get(c.id)))
        throw Error('This page belongs to an earlier or different search. Start a fresh search.');
      index = c.index;
      at = c.at;
    } else view = await this.currentView(cohort);
    this.checkPolicy(view);
    if (list) {
      const names = view.names.filter(
        (f) => f.toLowerCase().includes(query) && (!this.privacy || this.privacy.conceal(f) === f),
      );
      return {
        files: names.slice(index, index + 80),
        total: names.length,
        nextOffset: index + 80 < names.length ? this.cursor(view.id, key, index + 80, 0) : null,
      };
    }
    const page = await this.protectedScan(view, {
      id: view.id,
      needle: query,
      pathFilter: filter,
      index,
      at,
    });
    this.checkPolicy(view);
    const visible = page.matches.filter(
      (hit) => !this.privacy || this.privacy.conceal(hit.file) === hit.file,
    );
    const revisions = Object.fromEntries(visible.map((hit) => [hit.file, hit.hash]));
    return {
      matches: this.present(visible, query, view.id),
      revisions,
      coverage: page.stats,
      nextOffset:
        page.index < view.names.length ? this.cursor(view.id, key, page.index, page.at) : null,
    };
  }
  async close() {
    this.closed = true;
    this.signal.removeEventListener('abort', this.abort);
    this.stopWorker();
    await this.queue;
    this.stopWorker();
    await this.stopping;
    try {
      const closed = await Promise.allSettled([...this.views.values()].map((v) => v.snapshot.close()));
      const failed = closed.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      this.views.clear();
      this.receipts.clear();
      this.tokens.clear();
      this.cursors.clear();
      await this.blobs?.close();
    }
  }
}
