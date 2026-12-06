import { primaryImageSurface } from './image-source.js';
import { connectionsOf, EndpointStartup } from './project-endpoints.js';
import { isUtf8 } from 'node:buffer';
import { sourceOutline, findInSource } from './source-outline.js';
import { LinkedWork } from '../linked-work.js';
import { linesOf, digest } from '../coding/files.js';
import { displayWindow } from '../coding/source-windows.js';
import { ProjectSecurity } from '../security/project-security.js';
import { runtimeSourcePaths } from './telemetry-paths.js';
import { DuckDbSession } from './duckdb.js';
import { useSqlEngine, declaredSchema } from './sql-source.js';
import { readStyleRules } from './stylesheets.js';
import { outputLocations } from './diagnostics.js';
import { releaseInOrder } from './release.js';
import { apiCatalog } from './api-catalog.js';
import { ProjectLibrary, projectKey, launchChoice, matchChoice } from './project-library.js';
import { WorkflowArchive } from './workflow-archive.js';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { snapshotProject } from './snapshot.js';
import { readerMarks } from './reader-marks.js';
import { sourceMedia } from './source-media.js';
import { planProject, projectChoices } from './planner.js';
import { prepareFletAssets } from './flet-assets.js';
import { WorkflowRecorder } from './workflow.js';
import { scanLaunchInput } from './launch-scan.js';
import { ContainerRun, detectEngine } from './engine.js';
import { DatabaseSession } from './database.js';
import { MysqlSession } from './mysql.js';
import { ImageProject } from './image-project.js';
import { readLayout } from './layout-reader.js';
import { scheduleRecovery } from './leases.js';
import { projectPages, projectEntryGuide } from './project-pages.js';
import { startPreview } from './preview.js';
import { InputError } from '../otlp.js';
import { query } from '../queries.js';
import { command } from './process.js';
import { fileURLToPath } from 'node:url';

export async function pickFolder(initial = '', ownerPid) {
  let value;
  try {
    if (process.platform === 'win32')
      value = await command(
        'powershell.exe',
        [
          '-NoProfile',
          '-STA',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          fileURLToPath(new URL('./windows/choose-folder.ps1', import.meta.url)),
        ],
        {
          timeout: 600000,
          env: {
            ...process.env,
            TRACECODE_PICKER_START: initial,
            TRACECODE_PICKER_OWNER: ownerPid ? String(ownerPid) : '',
          },
        },
      );
    else if (process.platform === 'darwin')
      value = await command(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "Open a project in TraceCode")'],
        { timeout: 240000 },
      );
    else
      value = await command(
        'zenity',
        ['--file-selection', '--directory', '--title=Open a project in TraceCode'],
        { timeout: 240000 },
      );
  } catch (e) {
    if (process.platform !== 'win32' && /cancel|exited with 1/i.test(e.message)) return null;
    throw new InputError('The native picker is unavailable. Enter the project folder path.');
  }
  return value.toString().trim() || null;
}
class Run {
  constructor(snapshot, target, archive, origin, executable, findEngine, scanInput) {
    Object.assign(this, { snapshot, target, archive, origin, executable, findEngine, scanInput });
    this.id = randomBytes(8).toString('hex');
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.status = 'queued';
    this.output = '';
    this.interactions = [];
    this.controlEvents = new Map();
    this.serviceRuns = new Map();
    this.endpoints = new Map();
    this.workflow = new WorkflowRecorder();
    this.workflow.explore = () => new LinkedWork(this.archive.store);
    this.stopped = false;
    this.phase = (state, subject, allowance) => {
      if (!this.signal.aborted && this.status !== 'failed') {
        this.startup?.progress(this.id + (subject ? '|' + subject : ''), state, allowance);
        this.status = state;
        if (state === 'completed')
          queueMicrotask(() => {
            void this.job?.then(() => this.release());
          });
      }
    };
    this.log = (text) => {
      this.output = (this.output + String(text).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') + '\n').slice(
        -24000,
      );
    };
    this.fail = (e, source = 'diagnosis') => {
      if (this.signal.aborted) return;
      // A process-exit notice may arrive before a service-specific diagnosis
      // or after teardown. Only the former can subsequently be refined.
      if (this.status === 'failed' && (this.failureSource !== 'process' || source === 'process'))
        return;
      this.status = 'failed';
      this.failureSource = source;
      this.error = e.message?.slice(-3500) ?? String(e);
      if (e.engineIssue) this.engineIssue = e.engineIssue;
    };
    const sourcePath = runtimeSourcePaths(snapshot);
    this.telemetry = (payload) => {
      if (this.signal.aborted) return;
      for (const group of Array.isArray(payload?.resourceSpans) ? payload.resourceSpans : [])
        for (const scope of Array.isArray(group?.scopeSpans) ? group.scopeSpans : [])
          for (const span of Array.isArray(scope?.spans) ? scope.spans : []) {
            if (!Array.isArray(span?.attributes)) continue;
            const digest = span.attributes.find((a) => a?.key === 'tracecode.source.sha256')?.value
              ?.stringValue;
            for (const a of span.attributes)
              if (a?.key === 'code.file.path' || a?.key === 'code.filepath') {
                const raw = a.value?.stringValue;
                if (typeof raw !== 'string') continue;
                a.value = { stringValue: sourcePath(raw, digest) };
              }
          }
      const { receipt, roots } = this.archive.store.ingest(payload, { reportUiRoots: true });
      this.revision = (this.revision ?? 0) + 1;
      if (receipt.partialSuccess) this.log(receipt.partialSuccess.errorMessage);
      for (const span of roots) {
        this.workflow.observe(span);
        if (
          !span.parentSpanId &&
          span.kind === 1 &&
          /^(?:Click |Change |Submit |Edit |Select |Press |Dismiss )/.test(span.name) &&
          /^[a-f0-9]{32}$/.test(span.traceId)
        ) {
          if (this.target.legacyFlet) {
            const attr = (k) => span.attributes?.find((v) => v.key === k)?.value?.stringValue;
            const view = attr('tracecode.flet.view'),
              control = attr('tracecode.flet.control'),
              binding = attr('tracecode.flet.binding');
            if (
              /^[0-9a-f]{32}$/.test(view ?? '') &&
              typeof control === 'string' &&
              control.length <= 96 &&
              /^[0-9a-f]{64}$/.test(binding ?? '')
            ) {
              const key = JSON.stringify([view, control, binding]);
              this.controlEvents.delete(key);
              this.controlEvents.set(key, { traceId: span.traceId, rootSpanId: span.spanId });
              if (this.controlEvents.size > 40)
                this.controlEvents.delete(this.controlEvents.keys().next().value);
            }
          }
          if (this.interactions.includes(span.traceId)) continue;
          this.interactions.unshift(span.traceId);
          this.interactions.length = Math.min(this.interactions.length, 40);
        }
      }
      return receipt;
    };
  }
  async start() {
    const t = this.target;
    try {
      if (t.blocked) throw new Error(t.blocked);
      if (t.adapter === 'source') {
        this.phase('inspectable');
        return;
      }
      if (t.adapter === 'stylesheet') {
        this.styles = await readStyleRules(this.snapshot, t.styleFiles);
        this.phase('running');
        return;
      }
      if (t.adapter === 'sql-source') {
        this.schema = await declaredSchema(this.snapshot, t);
        this.schema.layout = await readLayout(this.schema, this.schema.tables[0]?.id, this.signal);
        this.phase('running');
        return;
      }
      if (this.serviceTargets?.size || ['oci', 'image-project', 'mysql', 'duckdb'].includes(t.adapter))
        await this.scanInput(this, 'captured project', this.snapshot.root, this.snapshot.total);
      if (['database', 'mysql', 'duckdb'].includes(t.adapter)) {
        this.phase('opening-database');
        if (t.adapter === 'mysql' || t.adapter === 'duckdb') {
          const provider = await this.findEngine({ wake: true, signal: this.signal });
          await this.snapshot.lease.engine(provider);
          this.snapshot.provider = provider;
          if (t.adapter === 'mysql') this.db = new MysqlSession(provider, this.snapshot, t, this);
          else {
            this.runner = new ContainerRun(provider, this.snapshot, t, this);
            await this.runner.start();
            this.db = new DuckDbSession(this.runner, t);
          }
          this.schema = await this.db.open();
        } else {
          this.db = new DatabaseSession(this.snapshot.root, t);
          this.schema = await this.db.request('open');
        }
        this.schema.layout = await readLayout(this.schema, this.schema.tables[0]?.id, this.signal);
        this.phase('running');
        return;
      }
      const container = t.adapter === 'oci' || t.adapter === 'image-project';
      if (container || this.serviceTargets?.size) {
        const browserSurface =
          t.browserBuild ??
          (t.adapter === 'static'
            ? { kind: 'source', dir: t.dir, entry: t.entry, siteHome: t.siteHome }
            : null);
        this.phase('checking-engine');
        let provider;
        try {
          provider = await this.findEngine({
            wake: true,
            signal: this.signal,
            fastProbe: !!browserSurface,
          });
        } catch (error) {
          this.signal.throwIfAborted();
          if (!error.engineIssue || !browserSurface) throw error;
          this.engineIssue = error.engineIssue;
          this.browserSurface = browserSurface;
          this.resolved = {
            browserEntry: this.browserSurface.entry,
            execution: this.browserSurface.kind === 'source' ? 'Browser source' : 'Saved browser build',
          };
        }
        if (provider) {
          await this.snapshot.lease.engine(provider);
          this.snapshot.provider = provider;
          this.signal.throwIfAborted();
          await this.startApplication(provider, container);
        }
      }
      if (['web', 'game'].includes(t.view) && !['failed', 'completed'].includes(this.status)) {
        this.signal.throwIfAborted();
        if (t.framework === 'FastAPI' && this.resolved?.entryStatus === 404) {
          try {
            const response = await this.runner.bridge.request(
              'GET',
              '/.tracecode/fastapi-routes',
              {},
              undefined,
              'catalog',
            );
            this.api = apiCatalog(response, this.snapshot);
          } catch {}
        }
        if (t.legacyFlet) await prepareFletAssets(this);
        if (!this.bridgeOnly && !this.preview) this.preview = await startPreview(this, this.origin);
        this.phase('running');
      }
    } catch (e) {
      this.fail(e);
      if (this.preview && !this.signal.aborted) {
        await this.preview.close();
        this.preview = null;
      }
      await this.release();
      await this.db?.close();
    }
  }
  async showObservedPreview(surface, ready) {
    const active = () =>
      !this.stopped && !this.signal.aborted && this.status === 'running' && !this.preview;
    if (!active()) return false;
    const preview = await startPreview(this, this.origin, surface);
    if (!active()) {
      await preview.close();
      return false;
    }
    this.resolved = {
      ...this.resolved,
      port: surface.port,
      entryStatus: ready.status,
      entryMethod: ready.method,
      observedWeb: surface,
    };
    this.preview = preview;
    return true;
  }
  async startApplication(provider, container) {
    const t = this.target;
    const links = connectionsOf(t);
    const progressive =
      this.serviceTargets?.size &&
      (links.length > 1 || (links.length === 1 && t.adapter === 'image-project')) &&
      ['web', 'game'].includes(t.view) &&
      !this.bridgeOnly &&
      !t.legacyFlet &&
      t.framework !== 'FastAPI';
    const startup = progressive ? new EndpointStartup(links) : null;
    this.startup = startup;
    const cancel = () => startup?.close();
    if (startup) this.signal.addEventListener('abort', cancel, { once: true });
    const showPreview = async () => {
      this.signal.throwIfAborted();
      if (this.preview || this.startup !== startup) return;
      const preview = await startPreview(this, this.origin);
      if (this.signal.aborted || this.startup !== startup) await preview.close();
      else this.preview = preview;
    };
    try {
      if (container) {
        const Runner = t.adapter === 'oci' ? ContainerRun : ImageProject;
        this.runner = new Runner(provider, this.snapshot, t, this);
        if (progressive && this.runner instanceof ImageProject) await this.runner.start(showPreview);
        else await this.runner.start();
      }
      if (!this.serviceTargets?.size || ['failed', 'completed'].includes(this.status)) return;
      this.signal.throwIfAborted();
      if (startup) {
        await showPreview();
        this.phase('running');
      }
      await this.connectEndpoints(provider);
    } finally {
      if (startup) {
        this.startup = null;
        startup.close();
        this.signal.removeEventListener('abort', cancel);
      }
    }
  }
  async connectEndpoints(provider, repair = false) {
    if (!repair && !this.preview) this.phase('starting-services');
    for (const [id, target] of this.serviceTargets) {
      const all = connectionsOf(this.target).filter((l) => l.id === id);
      const links = repair ? all.filter((l) => this.serviceState(l).status !== 'running') : all;
      if (!links.length) continue;
      this.signal.throwIfAborted();
      let child = id === this.target.id ? this : this.serviceRuns.get(id);
      if (child && child !== this && !['running', 'starting'].includes(child.status)) {
        for (const link of all) this.endpoints.delete(link.key);
        await child.close();
        this.serviceRuns.delete(id);
        this.signal.throwIfAborted();
        child = null;
      }
      if (!child) {
        child = new Run(
          this.snapshot,
          target,
          this.archive,
          this.origin,
          undefined,
          async () => provider,
          async () => {},
        );
        child.bridgeOnly = true;
        child.groupedEndpoints = target.adapter === 'image-project' && all.length > 1;
        child.serviceName = 'project.' + id;
        child.telemetry = this.telemetry;
        child.log = (message) => this.log('[' + target.title + '] ' + message);
        const phase = child.phase;
        child.phase = (state, subject, allowance) => {
          phase(state, subject, allowance);
          this.startup?.progress(child.id + (subject ? '|' + subject : ''), state, allowance);
        };
        this.serviceRuns.set(id, child);
        this.signal.addEventListener('abort', () => child.controller.abort(), {
          once: true,
          signal: child.signal,
        });
        child.job = child.start();
        await child.job;
        this.signal.throwIfAborted();
      }
      for (const link of links) {
        this.startup?.progress(link.key, 'starting');
        const endpoint = { run: child };
        this.endpoints.set(link.key, endpoint);
        try {
          if (child !== this && child.status !== 'running') continue;
          if (child.runner instanceof ImageProject)
            endpoint.bridge = await child.runner.endpoint(link.service, link.internalPort, repair);
          else if (child.runner?.bridge && child.resolved?.port === link.internalPort)
            endpoint.bridge = child.runner.bridge;
          else throw Error('The running program did not confirm its declared HTTP port.');
        } catch (error) {
          this.signal.throwIfAborted();
          endpoint.error = error.message;
        } finally {
          this.startup?.finish(link.key);
        }
      }
    }
  }
  retryServices() {
    if (this.repair || this.startup) return;
    if (
      this.status !== 'running' ||
      this.browserSurface ||
      !this.snapshot.provider ||
      this.signal.aborted
    )
      throw new InputError('The application sandbox is unavailable.', 409);
    if (!connectionsOf(this.target).some((l) => this.serviceState(l).status !== 'running')) return;
    this.repair = this.connectEndpoints(this.snapshot.provider, true)
      .catch((error) => {
        if (!this.signal.aborted) this.log(error.message);
      })
      .finally(() => {
        this.repair = null;
      });
  }
  get serviceRun() {
    const links = connectionsOf(this.target);
    return links.length === 1 ? this.serviceRuns.get(links[0].id) : undefined;
  }
  serviceState(link) {
    const endpoint = this.endpoints.get(link.key);
    const owner = endpoint?.run ?? this.serviceRuns.get(link.id);
    const phase = owner === this ? this.status : owner?.status;
    const error =
      endpoint?.error ??
      owner?.error ??
      owner?.runner?.endpointError?.(link.service, link.internalPort);
    const status = error
      ? 'failed'
      : endpoint?.bridge && (phase === 'running' || (owner === this && phase === 'starting-services'))
        ? 'running'
        : phase === 'running'
          ? 'starting'
          : (phase ?? (this.engineIssue ? 'offline' : 'queued'));
    return {
      name: link.service,
      entry: link.entry,
      port: link.internalPort,
      key: link.key,
      status,
      ...(error && { error }),
    };
  }
  release() {
    if (this.runner || this.serviceRuns.size)
      this.releasing ??= Promise.allSettled([
        this.runner?.close(),
        ...Array.from(this.serviceRuns.values(), (child) => child.close()),
      ]).then((results) => {
        const failures = results.filter((r) => r.status === 'rejected');
        if (failures.length)
          throw new AggregateError(
            failures.map((r) => r.reason),
            'Project services could not finish closing.',
          );
      });
    return this.releasing;
  }
  async close() {
    if (this.closing) return this.closing;
    this.stopped = true;
    this.closing = (async () => {
      try {
        await this.preview?.retire();
      } finally {
        this.controller.abort();
        try {
          await this.db?.close();
        } finally {
          await Promise.allSettled([this.job, this.repair]);
          const results = await Promise.allSettled([this.preview?.close(), this.release()]);
          this.status = 'stopped';
          const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
          if (errors.length)
            throw new AggregateError(errors, 'A running preview could not finish closing.');
        }
      }
    })();
    return this.closing;
  }
  async rows(args) {
    if (this.schema?.declaredOnly) return { columns: [], rows: [], more: false, declaredOnly: true };
    return this.db.rows ? this.db.rows(args) : this.db.request('rows', args);
  }
  async layout(id, direction = 'RIGHT') {
    if (!this.schema?.tables.some((t) => t.id === id)) throw new InputError('Unknown relation.');
    if (!['RIGHT', 'DOWN'].includes(direction)) throw new InputError('Unknown diagram orientation.');
    if (
      direction === this.schema.layout.direction &&
      (!this.schema.layout.partial || this.schema.layout.focus === id)
    )
      return this.schema.layout;
    this.layouts ??= new Map();
    const key = JSON.stringify([direction, this.schema.layout.partial ? id : null]);
    if (!this.layouts.has(key)) {
      if (this.layouts.size >= 5) this.layouts.delete(this.layouts.keys().next().value);
      const pending = readLayout(this.schema, id, this.signal, direction);
      this.layouts.set(key, pending);
      pending.catch(() => {
        if (this.layouts.get(key) === pending) this.layouts.delete(key);
      });
    }
    return this.layouts.get(key);
  }
  getLocations() {
    if (this.lastOutput !== this.output) {
      this.lastOutput = this.output;
      this.locationLines ??= new Map();
      this.locations = outputLocations(this.snapshot, this.target, this.output, this.locationLines);
    }
    return this.locations ?? [];
  }
  state() {
    return {
      id: this.id,
      target: this.target.id,
      dialect: this.target.dialect,
      adapter: this.target.adapter,
      ...(this.schema && { database: { engine: this.schema.engine, version: this.schema.version } }),
      status:
        this.preview && this.startup && !['failed', 'completed', 'stopped'].includes(this.status)
          ? 'running'
          : this.status,
      revision: this.revision ?? 0,
      error: this.error,
      ...(this.engineIssue && { engineIssue: this.engineIssue }),
      ...(this.browserSurface && { browserSurface: this.browserSurface }),
      ...(this.repair && { retryingServices: true }),
      ...(this.startup?.pending.size && { startingServices: true }),
      ...(this.target.companion && { service: this.serviceState(this.target.companion) }),
      ...(this.target.companions && {
        services: this.target.companions.map((link) => this.serviceState(link)),
      }),
      output: this.output,
      sourceLocations: this.getLocations(),
      exitCode: this.exitCode,
      resolved: this.resolved,
      ...(this.api && { api: this.api }),
      security: this.security,
      executables: this.executables,
      preview: this.preview?.origin,
      previewEntry: this.preview?.entryUrl,
      ...(this.usesSiteSession && { usesSiteSession: true }),
      ...(this.verifiedPage && { verifiedPage: this.verifiedPage }),
      interactions: this.interactions,
      workflow: this.workflow.state(),
    };
  }
}
export class Studio {
  constructor(
    origin,
    {
      historyDir,
      browserCacheDir = historyDir,
      desktop,
      findEngine = detectEngine,
      scanInput = scanLaunchInput,
    } = {},
  ) {
    this.findEngine = findEngine;
    this.scanInput = scanInput;
    this.desktop = desktop;
    this.lifetime = new AbortController();
    this.origin = origin;
    this.historyDir = historyDir;
    this.browserCacheDir = browserCacheDir;
    this.library = historyDir ? new ProjectLibrary(historyDir) : null;
    this.closed = false;
    this.current = null;
    this.serial = Promise.resolve();
    this.pending = 0;
  }
  sequence(fn) {
    if (this.closed || this.pending >= 3)
      throw new InputError('A project operation is already in progress.', 409);
    this.pending++;
    const job = this.serial.then(fn);
    this.serial = job.catch(() => {}).finally(() => this.pending--);
    return job;
  }
  async open(folder, refresh, options = {}) {
    return this.sequence(async () => {
      const prior = refresh && this.require(refresh.from);
      if (prior && (prior.snapshot.origin !== folder || (refresh.run && refresh.run !== prior.run?.id)))
        throw new InputError('The running project changed. Open its current review.', 409);
      if (!this.recovered) {
        this.recovered = true;
        void scheduleRecovery();
      }
      await this.desktop?.beforeOpen?.(folder);
      const snapshot = await snapshotProject(folder, { signal: this.lifetime.signal });
      let archive, targets, resumed;
      try {
        if (options.historical && options.unavailableBuildRules)
          for (const key of options.unavailableBuildRules)
            if (/^[a-f0-9]{64}$/.test(key)) snapshot.unavailableBuildRules.add(key);
        if (
          refresh?.expected?.some((e) => {
            const meta = snapshot.files.get(e.file);
            return (
              (meta?.hash ?? null) !== e.hash ||
              (e.executable !== undefined && meta?.executable !== e.executable)
            );
          })
        )
          throw new Error(
            'The reviewed files changed again. Scan the folder before checking this feature.',
          );
        const remembered = this.library?.get(projectKey(snapshot.origin))?.choice;
        targets = await planProject(snapshot, {
          historicalReceipt: options.historical ? options.choice?.browserReceipt : undefined,
        });
        // Materializing a historical version gives files new filesystem timestamps.
        // Only the recorded application/input identity can vouch for that saved build.
        for (const t of targets) {
          if (t.browserBuild?.kind !== 'build') continue;
          const previous = prior?.targets.find((v) => v.id === t.id)?.browserBuild;
          if (
            (options.historical && t.browserBuild.receipt !== options.choice?.browserReceipt) ||
            (previous?.outputHash === t.browserBuild.outputHash &&
              previous.receipt !== t.browserBuild.receipt) ||
            (remembered?.id === t.id &&
              remembered.browserOutput === t.browserBuild.outputHash &&
              remembered.browserReceipt !== t.browserBuild.receipt)
          )
            delete t.browserBuild;
        }
        this.lifetime.signal.throwIfAborted();
        if (refresh?.target)
          resumed = targets.find(
            (t) => t.id === refresh.target && !t.blocked && t.adapter !== 'source',
          );
        if (refresh?.requiredTarget && (!resumed || !['web', 'game'].includes(resumed.view)))
          throw new Error('The original preview target is unavailable in the edited project.');
        const { startWorkbench } = await import('../server.js');
        const key = projectKey(snapshot.origin);
        archive = await startWorkbench({
          root: this.historyDir ? snapshot.origin : snapshot.root,
          db: this.historyDir ? path.join(this.historyDir, key, 'traces.sqlite') : ':memory:',
          port: 0,
          enableStudio: false,
        });
      } catch (e) {
        await archive?.close();
        await snapshot.close();
        throw new InputError('Could not prepare this project. ' + e.message);
      }
      this.cleanupNotice = null;
      const previous = this.current;
      this.current = {
        id: randomBytes(12).toString('hex'),
        snapshot,
        targets,
        archive,
        workflowArchive: new WorkflowArchive(archive.store.sql),
        run: null,
      };
      if (previous)
        await this.dispose(previous, prior ? this.current : null).catch((e) =>
          console.error('Previous Studio workspace cleanup:', e.message),
        );
      if (this.desktop) this.current.security = new ProjectSecurity(this.current);
      const choices = projectChoices(targets),
        primary = choices.length === 1 && !choices[0].blocked ? choices[0] : null;
      this.current.launchChoices = choices.map((t) => t.id);
      const saved =
        options.choice ??
        (prior?.run ? launchChoice(prior.run) : this.library?.get(projectKey(snapshot.origin))?.choice);
      // Older library rows can contain a page that discovery used to offer as an app.
      // Version reviews and an explicitly selected runtime retain their exact identity.
      const deliberate = options.choice || prior?.run || saved?.manual;
      const matched = matchChoice(deliberate ? targets : choices, saved);
      if (matched) this.current.lastChoice = matched.id;
      const explicit = Boolean(options.choice || refresh);
      const next =
        resumed ??
        (explicit || choices.length <= 1 ? matched : null) ??
        (options.choice ? null : primary);
      this.current.needsChoice = !next && choices.length > 1;
      if (saved && !matched && !resumed) {
        const formerPage = !deliberate && targets.some((t) => t.id === saved.id && t.linkedPage);
        this.current.launchNotice = formerPage
          ? next
            ? 'Opened the project at its home page.'
            : 'Choose the application you want to open.'
          : next
            ? 'The previous application is unavailable. Opened ' + next.title + '.'
            : 'The previously selected application is unavailable in this version. Choose an application to compare.';
      }
      if (next) this.start(this.current, next, matched ? saved.executable : undefined);
      if (this.current.run && matched?.id === next?.id && saved?.manual)
        this.current.run.manualChoice = true;
      this.library?.remember(
        snapshot.origin,
        choices.length === 1 && this.current.run ? launchChoice(this.current.run) : null,
      );
      return this.state();
    });
  }
  start(p, t, executable) {
    const run = new Run(
      p.snapshot,
      t,
      p.archive,
      this.origin,
      executable,
      this.findEngine,
      this.scanInput,
    );
    run.browserCacheDir = this.browserCacheDir;
    run.readPageCatalog = () =>
      (run.pageCatalog ??= projectPages(p, run).catch((e) => {
        run.pageCatalog = null;
        throw e;
      }));
    run.readPageGuide = () =>
      (run.pageGuide ??= projectEntryGuide(p, run).catch((e) => {
        run.pageGuide = null;
        throw e;
      }));
    const ids = new Set(connectionsOf(t).map((v) => v.id));
    run.serviceTargets = new Map(p.targets.filter((v) => ids.has(v.id)).map((v) => [v.id, v]));
    p.needsChoice = false;
    if (this.setupOwner && !this.installing) this.setupOwner = null;
    run.workflow.archive = p.workflowArchive;
    p.run = run;
    run.job = run.start();
  }
  require(project) {
    if (!this.current || this.current.id !== project)
      throw new InputError('The project has changed. Reopen the current workspace.', 409);
    return this.current;
  }
  launch(project, target, executable, dialect) {
    return this.sequence(async () => {
      const p = this.require(project);
      let t = p.targets.find((t) => t.id === target);
      if (!t) throw new InputError('Unknown project target.');
      if (
        executable !== undefined &&
        p.run?.target.id === target &&
        p.run.status === 'choose-executable' &&
        p.run.chooseProgram
      ) {
        if (!p.run.chooseProgram(executable)) throw new InputError('Choose one of the built programs.');
        this.library?.remember(p.snapshot.origin, launchChoice(p.run));
        return this.state();
      }
      if (dialect !== undefined) {
        if (!t.scripts || !['postgres', 'mysql', 'sqlite', 'duckdb', t.dialect].includes(dialect))
          throw new InputError('Unknown SQL dialect.');
        t = useSqlEngine(t, dialect);
      }
      await p.run?.close();
      this.start(p, t, executable);
      p.run.manualChoice = true;
      p.launchNotice = null;
      p.lastChoice = t.id;
      this.library?.remember(p.snapshot.origin, launchChoice(p.run));
      return this.state();
    });
  }
  retryServices(project, runId) {
    return this.sequence(() => {
      const p = this.require(project);
      if (!p.run || p.run.id !== runId)
        throw new InputError('The running application has changed.', 409);
      p.run.retryServices();
      return this.state();
    });
  }
  stop(project) {
    return this.sequence(async () => {
      const p = this.require(project);
      await p.run?.close();
      return this.state();
    });
  }
  async dispose(p, next) {
    // The runtime and coding desk can shut down concurrently. Both must finish
    // reading the project before the archive and snapshot are removed.
    const running = Promise.allSettled([
      Promise.resolve().then(() => p.run?.close()),
      Promise.resolve().then(() => p.mediaCopies?.close()),
      Promise.resolve().then(() => p.templates?.close()),
      Promise.resolve().then(() => this.desktop?.closing?.(p, next)),
      Promise.resolve().then(() => p.security?.close()),
    ]);
    await releaseInOrder(
      [
        async () => {
          const results = await running;
          const failed = results.filter((r) => r.status === 'rejected');
          if (failed.length)
            throw new AggregateError(
              failed.map((r) => r.reason),
              failed.map((r) => r.reason.message).join(' '),
            );
        },
        () => p.archive.close(),
        async () => {
          const result = await p.snapshot.close();
          if (result?.pending)
            this.cleanupNotice =
              'The project has closed. TraceCode will retry the remaining sandbox cleanup when its resources are available.';
        },
      ],
      'Project closed with a cleanup issue.',
    );
  }
  closeProject(project) {
    return this.sequence(async () => {
      const p = this.require(project);
      this.current = null;
      await this.dispose(p);
      return this.state();
    });
  }
  async close() {
    return (this.closing ??= this.shutdown());
  }
  async shutdown() {
    this.closed = true;
    this.lifetime.abort();
    await this.serial;
    try {
      const current = this.current;
      this.current = null;
      if (current) await this.dispose(current);
    } finally {
      this.library?.close();
    }
  }
  setup(project, target) {
    const p = this.require(project);
    if (
      process.platform !== 'win32' ||
      p.run?.target.id !== target ||
      !['missing', 'startup'].includes(p.run?.engineIssue?.reason) ||
      process.arch !== 'x64'
    )
      throw new InputError('Runner setup is unavailable for this target.', 409);
    if (this.installing) {
      if (this.setupOwner !== p.run.id)
        throw new InputError('Sandbox setup is already in progress on this computer.', 409);
      return this.state();
    }
    const run = p.run;
    this.setupOwner = run.id;
    this.setupStatus = { phase: 'installing', output: '' };
    this.installing = command(
      process.execPath,
      [fileURLToPath(new URL('../../bin/tracecode.js', import.meta.url)), 'setup-engine'],
      {
        timeout: 600000,
        maxBytes: 4 * 1024 * 1024,
        onOutput: (s) => {
          this.setupStatus.output = (this.setupStatus.output + s.replace(/\0/g, '')).slice(-1800);
        },
      },
    )
      .then(async () => {
        this.setupStatus = { phase: 'ready' };
        if (!this.closed && this.current === p && p.run === run) await this.launch(project, target);
      })
      .catch((e) => (this.setupStatus = { phase: 'failed', error: e.message }))
      .finally(() => (this.installing = null));
    return this.state();
  }
  state() {
    const p = this.current;
    if (!p) return { project: null, ...(this.cleanupNotice && { cleanupNotice: this.cleanupNotice }) };
    return {
      ...(this.cleanupNotice && { cleanupNotice: this.cleanupNotice }),
      localSetup: process.platform === 'win32' && process.arch === 'x64',
      setup: this.setupOwner && this.setupOwner === p.run?.id ? this.setupStatus : undefined,
      project: {
        id: p.id,
        name: p.snapshot.name,
        files: p.snapshot.files.size,
        bytes: p.snapshot.total,
        excluded: p.snapshot.excluded,
        ...(p.security && { sourceSecurity: p.security.state() }),
        launchChoices: p.launchChoices,
        needsChoice: p.needsChoice,
        lastChoice: p.lastChoice,
        launchNotice: p.launchNotice,
        ...((p.changedVersion || p.security?.workspaceRevision) && {
          changedVersion: [p.changedVersion ?? 0, p.security?.workspaceRevision ?? 0].join('/'),
        }),
        recordings: p.workflowArchive.list(),
        targets: p.targets.map(({ composition, installManifests, portableScripts, ...t }) => ({
          ...t,
          entryFile:
            t.programFile && p.snapshot.files.has(t.programFile)
              ? t.programFile
              : t.entry
                ? [t.dir ? path.posix.join(t.dir, t.entry) : t.entry, t.entry].find((f) =>
                    p.snapshot.files.has(f),
                  )
                : undefined,
          ...(composition && {
            services: composition.serviceNames,
            primary: composition.primary,
            imageSurface: primaryImageSurface({ composition }),
            ...(composition.networks?.length > 1 && {
              privateNetworks: composition.networks.map((name) => ({
                name,
                members: composition.services
                  .filter((s) => s.networks.some((n) => n.name === name))
                  .map((s) => s.name),
              })),
            }),
          }),
          requirements: t.requirements.map((r) => {
            const raw = String(r.file ?? '').split('#')[0];
            const candidates = [...new Set([raw, t.dir ? t.dir + '/' + raw : raw])].filter(
              (f) => p.snapshot.files.has(f) && !p.snapshot.files.get(f).sqlite,
            );
            return candidates.length === 1 ? { ...r, sourceFile: candidates[0] } : r;
          }),
        })),
        workbench: p.archive.origin,
      },
      run: p.run?.state() ?? null,
    };
  }
  async source(project, file, line = 1, reader = false, previewMedia = reader, column, search) {
    const p = this.require(project),
      meta = p.snapshot.files.get(file);
    if (!meta || !Number.isSafeInteger(line) || line < 1)
      throw new InputError('Source is unavailable.');
    const media = column == null && previewMedia && sourceMedia(file, meta);
    if (media) return { file, media };
    const reference = { file, hash: meta.hash, bytes: meta.size, referenceOnly: true };
    if (meta.size > 2 * 1024 * 1024) {
      if (reader && !search) return reference;
      throw new InputError('This file exceeds the text reader limit.');
    }
    const data = await readFile(path.join(p.snapshot.root, file));
    if (data.includes(0) || !isUtf8(data)) {
      if (reader && !search) return reference;
      throw new InputError('This file is binary.');
    }
    const lines = linesOf(data.toString('utf8'));
    if (search) return findInSource(lines, search.term, search.from, search.direction);
    if (reader) {
      p.outlines ??= new Map();
      if (!p.outlines.has(file)) {
        if (p.outlines.size >= 16) p.outlines.delete(p.outlines.keys().next().value);
        p.outlines.set(file, sourceOutline(file, lines, meta.size));
      }
    }
    if (line > lines.length) throw new InputError('Line is outside this source file.');
    let focus;
    if (column != null) {
      if (digest(data) !== meta.hash)
        throw new InputError('The captured source changed. Reopen the project to refresh it.');
      if (!Number.isSafeInteger(column) || column < 1 || column > lines[line - 1].length + 1)
        throw new InputError('Column is outside this source line.');
      focus = displayWindow(lines[line - 1], column);
    }
    const first = reader ? Math.max(1, Math.min(line - 8, lines.length - 27)) : Math.max(1, line - 5);
    return {
      file,
      line,
      first,
      ...(reader && {
        bytes: meta.size,
        outline: p.outlines.get(file),
        marks: readerMarks(file, lines, first, 28),
      }),
      ...(focus && {
        focus: {
          line,
          column,
          startColumn: focus.start + 1,
          endColumn: focus.end + 1,
          more: focus.end < lines[line - 1].length,
        },
      }),
      lines: lines
        .slice(first - 1, reader ? first + 27 : line + 7)
        .map((s, i) =>
          first + i === line && focus
            ? s.slice(focus.start, focus.end)
            : s.length <= 900
              ? s
              : s.slice(0, 899) + '…',
        ),
      hash: meta.hash,
      total: lines.length,
    };
  }
  trace(project, id) {
    const p = this.require(project);
    return query('get_trace', p.archive.store, { traceId: id });
  }
  evidence(project, traceId, spanId, surrounding = false) {
    const p = this.require(project);
    const result = query('get_source', p.archive.store, { traceId, spanId });
    if (surrounding && result.source?.line && result.excerpt?.lines?.length) {
      result.excerpt = p.archive.store.sources.excerpt(result.source, 20);
    }
    const { source, excerpt } = result;
    if (source?.file && excerpt) {
      excerpt.inProject = p.snapshot.files.has(source.file);
      if (excerpt.lines?.length)
        excerpt.marks = readerMarks(source.file, excerpt.lines, 1, excerpt.lines.length);
    }
    return result;
  }
}
