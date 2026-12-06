import { privateListName, projectPrivacy } from './private-paths.js';
import { fileStamp } from '../studio/snapshot.js';
import { inventoryBindings, resolveBindings } from './python-bindings.js';
import { proposalRisk, publicFinding } from './auth-policy.js';
import { TrackedConfig } from './tracked-config.js';
import { watch } from 'node:fs';
import { lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldWorker } from 'node:timers/promises';
import { generatedDirectories, inspectionLimits as limits } from '../studio/snapshot.js';
import { projectPath } from '../coding/project-path.js';
import { fileLimit, readText } from '../coding/files.js';
import { basicFindings, flowCandidate } from './rules.js';
import { inspectCode } from './code-review.js';
import { inventory, isManifest, manifestSignals, importSignals } from './profile.js';
import { maskedText } from './credentials.js';

const textFile =
  /(?:\.(?:[cm]?[jt]sx?|html?|css|vue|svelte|astro|py|pyw|rb|go|rs|java|kt|kts|cs|fs|vb|php\d?|phtml|c|h|cc|cpp|cxx|hpp|sql|prisma|swift|dart|sh|ps1|lua|r|scala|exs?|toml|ya?ml|ini|cfg|conf|jsonc?|xml|properties|tf|tfvars|gradle|groovy|cmake|mdx?|txt|env|gd|scss|less|sass)$|(?:^|\/)(?:Dockerfile(?:\..+)?|Makefile|Gemfile|Procfile))$/i;
const generated = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.output',
  '.svelte-kit',
  '.turbo',
  '.pytest_cache',
]);
const nameOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const stamp = (s) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.nlink, s.mode].join('/');
function allowed(file) {
  try {
    return !!projectPath(file);
  } catch {
    return false;
  }
}
const severity = (rule) =>
  ['private-key', 'service-key', 'connection-password'].includes(rule) ? 0 : 1;
function priority(row) {
  return proposalRisk(row) === 2 || severity(row.rule) === 0 ? 0 : proposalRisk(row) === 1 ? 1 : 2;
}
async function directoryEntries(folder, limit) {
  const rows = [],
    directory = await opendir(folder);
  for await (const entry of directory) {
    if (rows.length >= limit) return { rows, truncated: true };
    rows.push(entry);
  }
  return { rows, truncated: false };
}
export class SourceMonitor {
  constructor(
    root,
    publish,
    {
      baseline,
      interval = 60000,
      debounce = 180,
      watchDir = watch,
      maxFiles = limits.files,
      maxBytes = limits.bytes,
      maxWatch = 384,
    } = {},
  ) {
    Object.assign(this, { root, publish, debounce, watchDir, maxFiles, maxBytes, maxWatch });
    this.tracked = new TrackedConfig(() => {
      this.indexDirty = true;
      this.schedule();
    });
    this.baseline = baseline;
    this.workspaceRevision = 0;
    this.files = new Map();
    this.dirs = new Map();
    this.dirty = new Set();
    this.bytes = 0;
    this.reads = 0;
    this.full = true;
    this.ready = false;
    this.closed = false;
    this.limited = false;
    this.poll = setInterval(() => this.reconcile(), interval);
    this.poll.unref();
    this.schedule(0);
  }
  schedule(ms = this.debounce) {
    if (this.closed || this.timer || this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.running = this.pump()
        .catch(() => {
          this.limited = true;
          this.publish(this.summary());
        })
        .finally(() => {
          this.running = null;
          if (this.full || this.dirty.size || this.indexDirty) this.schedule();
        });
    }, ms);
  }
  reconcile() {
    if (this.closed) return;
    this.full = true;
    this.schedule();
  }
  change(file) {
    if (this.closed) return;
    if (file === privateListName) {
      this.reconcile();
      return;
    }
    if (!allowed(file)) return;
    if (this.dirty.size >= 512) {
      this.dirty.clear();
      this.full = true;
    } else this.dirty.add(file);
    this.schedule();
  }
  remove(file) {
    const old = this.files.get(file);
    if (old) {
      this.bytes -= old.bytes;
      this.files.delete(file);
      if (this.ready && this.baseline?.has(file)) this.workspaceRevision++;
      this.profile = null;
    }
  }
  async inspect(file, st) {
    if (!isManifest(file) && !textFile.test(file)) return;
    if (!st.isFile() || st.nlink !== 1n) {
      this.remove(file);
      return;
    }
    const key = stamp(st),
      prior = this.files.get(file);
    if (prior?.stamp === key && prior.status !== 'unreadable' && prior.status !== 'budget') return;
    if (prior) {
      this.bytes -= prior.bytes;
      this.files.delete(file);
    } else this.profile = null;
    if (this.files.size >= this.maxFiles) {
      this.limited = true;
      return;
    }
    const record = { stamp: key, bytes: 0, status: 'checked', findings: [], total: 0, signals: [] };
    this.files.set(file, record);
    if (
      prior?.signals.length &&
      (st.size > BigInt(fileLimit) || this.bytes + Number(st.size) > this.maxBytes)
    )
      this.profile = null;
    if (st.size > BigInt(fileLimit)) {
      record.status = 'large';
      return;
    }
    if (this.bytes + Number(st.size) > this.maxBytes) {
      record.status = 'budget';
      return;
    }
    try {
      const source = readText(this.root, file, { singleLink: true });
      this.reads++;
      record.bytes = source.size;
      record.sourceHash = source.hash;
      const original = this.baseline?.get(file);
      if (
        this.baseline &&
        (original ? original.hash !== source.hash : this.ready) &&
        prior?.sourceHash !== source.hash
      )
        this.workspaceRevision++;
      this.bytes += source.size;
      const rows = basicFindings(file, source.text);
      if (flowCandidate(file, source.text)) {
        try {
          const flow = await inspectCode(file, source.text);
          rows.push(...flow.findings.map(({ evidenceId, ...issue }) => issue));
          if (flow.partial) record.status = 'partial';
        } catch {
          record.status = 'partial';
        }
      } else if (/\.(?:[cm]?[jt]sx?|pyw?)$/i.test(file) && source.text.length > 256 * 1024)
        record.status = 'partial';
      record.total = rows.length;
      record.findings = rows.sort((a, b) => priority(a) - priority(b) || a.line - b.line).slice(0, 16);
      record.signals = isManifest(file)
        ? manifestSignals(file, source.text)
        : importSignals(file, source.text);
    } catch {
      record.status = 'unreadable';
    }
    if (prior?.signals.join('|') !== record.signals.join('|')) this.profile = null;
  }
  watchFolder(folder) {
    if (this.dirs.has(folder)) return;
    const state = { blocked: new Set(), watcher: null };
    this.dirs.set(folder, state);
    if (this.dirs.size > this.maxWatch) return;
    try {
      state.watcher = this.watchDir(
        path.join(this.root, folder),
        { persistent: false },
        (event, name) => {
          if (typeof name !== 'string' || !name || /[\\/]/.test(name)) {
            this.reconcile();
            return;
          }
          if (!folder && name === '.git') {
            this.indexDirty = true;
            this.schedule();
            return;
          }
          if (state.blocked.has(name) || generated.has(name.toLowerCase())) return;
          this.change(folder ? folder + '/' + name : name);
        },
      );
      state.watcher.on('error', () => {
        state.watcher?.close();
        state.watcher = null;
        this.reconcile();
      });
    } catch {
      /* Periodic inventory also covers unwatched directories. */
    }
  }
  async sweep() {
    const visibility = projectPrivacy(this.root);
    const seen = new Set(),
      visited = new Set(),
      pending = [''];
    let entries = 0;
    this.limited = false;
    while (pending.length && !this.closed) {
      const folder = pending.pop(),
        abs = path.join(this.root, folder);
      if (folder.split('/').length > limits.depth || visited.size >= 2048) {
        this.limited = true;
        continue;
      }
      try {
        if (path.relative(abs, await realpath(abs)) !== '') {
          this.limited = true;
          continue;
        }
        const info = await lstat(abs);
        if (!info.isDirectory()) continue;
        this.watchFolder(folder);
        visited.add(folder);
        const { rows: list, truncated } = await directoryEntries(abs, limits.files * 4 - entries),
          blocked = generatedDirectories(list);
        if (truncated) {
          this.limited = true;
          for (const name of ['target', 'obj', 'Library', 'Temp']) blocked.add(name);
        }
        this.dirs.get(folder).blocked = blocked;
        for (const e of list) {
          if (++entries > limits.files * 4 || this.closed) break;
          const file = folder ? folder + '/' + e.name : e.name;
          if (visibility.hides(file) || !allowed(file) || blocked.has(e.name) || e.isSymbolicLink())
            continue;
          if (e.isDirectory()) {
            if (generated.has(e.name.toLowerCase())) continue;
            if (
              e.name === 'venv' &&
              (await lstat(path.join(abs, e.name, 'pyvenv.cfg')).catch(() => null))?.isFile()
            ) {
              blocked.add(e.name);
              continue;
            }
            pending.push(file);
          } else if (e.isFile() && (textFile.test(file) || isManifest(file))) {
            seen.add(file);
            try {
              await this.inspect(file, await lstat(path.join(this.root, file), { bigint: true }));
            } catch (e) {
              if (e.code !== 'ENOENT') this.limited = true;
            }
          }
          if (entries % 32 === 0) await yieldWorker();
        }
      } catch {
        this.limited = true;
      }
      if (entries >= limits.files * 4) break;
    }
    for (const file of this.files.keys()) if (!seen.has(file)) this.remove(file);
    for (const [folder, s] of this.dirs)
      if (!visited.has(folder)) {
        s.watcher?.close();
        this.dirs.delete(folder);
      }
    this.ready = true;
  }
  async refresh(file) {
    if (projectPrivacy(this.root).hides(file)) {
      this.remove(file);
      return;
    }
    const slash = file.lastIndexOf('/'),
      folder = slash < 0 ? '' : file.slice(0, slash),
      name = file.slice(slash + 1);
    const parent = this.dirs.get(folder);
    if (!parent) {
      this.full = true;
      return;
    }
    if (parent.blocked.has(name) || generated.has(name.toLowerCase())) return;
    const st = await lstat(path.join(this.root, file), { bigint: true }).catch((e) => {
      if (!['ENOENT', 'ENOTDIR'].includes(e.code)) this.limited = true;
      return null;
    });
    if (!st || st.isSymbolicLink()) {
      if (this.baseline?.has(file) && !this.files.has(file)) this.workspaceRevision++;
      this.remove(file);
      if (this.dirs.has(file) || isManifest(file)) this.full = true;
      return;
    }
    if (
      st.isDirectory() ||
      this.dirs.has(file) ||
      /^(Cargo\.toml|pom\.xml|.*\.(?:csproj|fsproj|vbproj))$/i.test(name)
    ) {
      this.full = true;
      return;
    }
    // Reuse the directory watch for captured assets that the source scanner does not read.
    // Directory notifications are not authority to follow a link or open its contents.
    if (
      this.baseline &&
      !textFile.test(file) &&
      !isManifest(file) &&
      st.isFile() &&
      st.nlink === 1n &&
      st.size <= BigInt(limits.fileBytes)
    ) {
      const original = this.baseline.get(file);
      if ((original?.stamp && original.stamp !== fileStamp(st)) || (!original && this.ready))
        this.workspaceRevision++;
    }
    await this.inspect(file, st);
  }
  async pump() {
    if (this.closed) return;
    try {
      projectPrivacy(this.root);
    } catch {
      // Keep a malformed policy closed until a filesystem event or the next
      // reconciliation. Do not spin a background scan or publish stale evidence.
      this.full = false;
      this.indexDirty = false;
      this.dirty.clear();
      this.files.clear();
      this.bytes = 0;
      this.profile = null;
      this.ready = false;
      this.limited = true;
      this.publish(this.summary());
      return;
    }
    if (this.full) {
      this.full = false;
      this.indexDirty = true;
      await this.sweep();
    }
    if (this.indexDirty && !this.closed) {
      this.indexDirty = false;
      await this.tracked.update(this.root);
    }
    const batch = [...this.dirty].slice(0, 128);
    for (const file of batch) {
      if (this.closed) return;
      this.dirty.delete(file);
      await this.refresh(file);
    }
    if (!this.closed) this.publish(this.summary());
  }
  capabilities() {
    if (this.profile) return this.profile;
    const scopes = inventory([...this.files.keys()]);
    for (const [file, r] of this.files)
      if (r.signals.length) {
        let d = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
        while (d && !scopes.has(d)) d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '';
        for (const cap of r.signals) scopes.get(d).add(cap);
      }
    this.profile = [...scopes].map(([d, s]) => [d, [...s]]);
    return this.profile;
  }
  summary() {
    let checked = 0,
      skipped = 0,
      total = this.tracked.result.total,
      partial = 0;
    const items = [...this.tracked.result.items];
    const order = (a, b) =>
      priority(a) - priority(b) || nameOrder(a.file, b.file) || a.line - b.line || a.column - b.column;
    for (const [file, r] of this.files) {
      if (r.status === 'checked') checked++;
      else if (r.status === 'partial') {
        checked++;
        partial++;
      } else skipped++;
      if (!r.total) continue;
      total += r.total;
      const label = maskedText(file);
      const bindings = inventoryBindings(file, this.files);
      for (const row of r.findings)
        items.push({
          ...publicFinding(resolveBindings(row, bindings)),
          file: label,
          sourceHash: r.sourceHash,
        });
      if (items.length > 80) {
        items.sort(order);
        items.length = 40;
      }
    }
    items.sort(order);
    return {
      phase: this.ready ? 'watching' : 'checking',
      checked,
      skipped,
      partial,
      limited: this.limited,
      tracking: this.tracked.result.tracking,
      total,
      items: items.slice(0, 40),
      scopes: this.capabilities(),
      workspaceRevision: this.workspaceRevision,
      polling: [...this.dirs.values()].some((d) => !d.watcher),
      reads: this.reads,
    };
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.poll);
    this.tracked.close();
    for (const dir of this.dirs.values()) dir.watcher?.close();
    this.dirs.clear();
    this.dirty.clear();
  }
}
