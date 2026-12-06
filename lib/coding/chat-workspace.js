import { keyboardTask } from './request-language.js';
import { isSourceAnchor } from './source-windows.js';
import { measureTable } from './table-evidence.js';
import { VerificationFiles, deliverableContract, contractIssue } from './request-scope.js';
import { ProposalPrivacy } from '../security/proposal-privacy.js';
import { assertPublicPath, projectPrivacy } from '../security/private-paths.js';
import { TerminalPrivacy, terminalExcerpt } from '../security/terminal-text.js';
import {
  authCandidate,
  confirmedAuth,
  proposalRisk,
  incompleteAuthFinding,
  reviewLimit,
} from '../security/auth-policy.js';
import { EditReview } from '../security/edit-review.js';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  constants,
  closeSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { checkedPath, digest, fileLimit, readText } from './files.js';
import { testRunner, verificationPrograms } from './verification-programs.js';
import { WorkingSearch } from './working-search.js';
import { ExecutionObservations } from './execution-observations.js';
import { TestReportHistory, registerReportedTests, reportFormat } from './test-reports.js';
import { SourceWitnesses } from './source-witnesses.js';
import { alternatives, matchPlan, replacementText } from './match-edit.js';
import { LineReads } from './line-edits.js';
import { saveSource, saveExactSource } from './editor.js';
import { projectPath } from './project-path.js';
import { maskedText, wouldSaveMask, introducedCredentials } from '../security/credentials.js';
import { rules, flowCandidate } from '../security/rules.js';
import { TextLines } from './line-edits.js';
import { logical } from './literal-search.js';
import { snapshotProject } from '../studio/snapshot.js';
import { commandEffects, editEffects, intrinsic } from './command-effects.js';
import { projectPathType } from './terminal-location.js';
import { compiledShell } from './terminal-language.js';
import {
  portableCommand,
  bindPortable,
  importInvocation,
  guestInvocation,
} from './portable-command.js';
import { readPlan, answerReadPlan, toolName, validCommand } from './read-command.js';
import { mediaLimit } from './chat-history.js';

import { runtimePlan, sandboxCapacity } from '../reasoning/runtime-plan.js';
export { projectPath } from './project-path.js';
function regular(root, file) {
  const full = checkedPath(root, projectPath(file)),
    s = lstatSync(full);
  if (!s.isFile() || s.nlink !== 1) throw Error('Choose a regular project file.');
  return full;
}
function createText(root, file, data) {
  assertPublicPath(root, file);
  const parts = projectPath(file).split('/'),
    base = parts.pop();
  let dir = root;
  const created = [];
  try {
    for (const part of parts) {
      dir = path.join(dir, part);
      try {
        mkdirSync(dir);
        created.push(dir);
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      if (path.relative(dir, realpathSync.native(dir)) !== '' || !lstatSync(dir).isDirectory())
        throw Error('The destination directory changed.');
    }
    const dest = path.join(dir, base),
      tmp = path.join(dir, '.tracecode-edit-' + randomBytes(12).toString('hex'));
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (path.relative(dir, realpathSync.native(dir)) !== '') throw Error('The destination moved.');
      assertPublicPath(root, file);
      linkSync(tmp, dest);
    } finally {
      unlinkSync(tmp);
    }
  } catch (error) {
    for (const folder of created.reverse()) {
      try {
        if (path.relative(folder, realpathSync.native(folder)) === '') rmdirSync(folder);
      } catch {
        /* Another writer may now own entries in this directory. */
      }
    }
    throw error;
  }
  return { hash: digest(data) };
}
export function readAttachment(root, file, privacy = new TerminalPrivacy()) {
  const name = regular(root, file),
    fd = openSync(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.size > BigInt(mediaLimit))
      throw Error('This attachment exceeds the file limit.');
    const data = Buffer.alloc(Number(st.size));
    let offset = 0;
    while (offset < data.length) {
      const count = readSync(fd, data, offset, data.length - offset, null);
      if (!count) throw Error('The attachment changed during the read.');
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      st.size !== BigInt(data.length) ||
      after.mtimeNs !== st.mtimeNs ||
      after.size !== st.size ||
      path.relative(name, realpathSync.native(name)) !== ''
    )
      throw Error('The attachment changed. Share it again.');
    assertPublicPath(root, file);
    const issue = privacy.artifactIssue(data, file);
    if (issue) throw Error(issue);
    return data;
  } finally {
    closeSync(fd);
  }
}
export async function runInCopy(
  snapshot,
  argv,
  cwd,
  outputs,
  signal,
  imageId,
  share,
  privacy = new TerminalPrivacy(argv),
  wrapper,
) {
  function checkPolicy() {
    if (
      snapshot.privacyRevision !== undefined &&
      projectPrivacy(snapshot.origin).revision !== snapshot.privacyRevision
    )
      throw Error('Project privacy settings changed. Prepare this command again.');
  }
  checkPolicy();
  const { call, detectEngine } = await import('../studio/engine.js');
  const { localCommandImage } = await import('./inspection-runtime.js');
  const { workspaceTar } = await import('../studio/archive.js');
  const engine = await detectEngine({ wake: true, signal });
  await snapshot.lease.engine(engine);
  const ref = await localCommandImage(engine, imageId, signal);
  const setup = async (args, opts, stage) => {
    try {
      return await call(engine, args, opts);
    } catch {
      signal.throwIfAborted();
      throw Error('The isolated command workspace could not ' + stage + '.');
    }
  };
  const name = 'tracecode-chat-' + randomBytes(10).toString('hex');
  const capacity = sandboxCapacity(snapshot, null, true);
  const programs = verificationPrograms(argv);
  const nativeBuild = programs.some((n) =>
    ['go', 'cc', 'gcc', 'c++', 'g++', 'clang', 'clang++'].includes(n),
  );
  await setup(
    [
      'create',
      '--pull=never',
      '--name',
      name,
      '--label',
      'org.tracecode.sandbox=1',
      '--label',
      'org.tracecode.session=' + snapshot.lease.id,
      '--network',
      'none',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--user',
      '65534:65534',
      '--log-driver',
      'none',
      '--ulimit',
      'nofile=256:256',
      '--memory-swap',
      capacity.memoryMiB + 'm',
      '--pids-limit',
      '96',
      '--cpus',
      '2',
      '--memory',
      capacity.memoryMiB + 'm',
      '--read-only',
      '--env',
      'HOME=/tmp',
      ...(nativeBuild
        ? [
            '--tmpfs',
            '/build:rw,exec,nosuid,nodev,size=160m,uid=65534,gid=65534,mode=0700',
            '--env',
            'TMPDIR=/build',
          ]
        : []),
      ...(programs.includes('go')
        ? [
            '--env',
            'GOCACHE=/tmp/go-build',
            '--env',
            'GOTMPDIR=/build',
            '--env',
            'GOFLAGS=-p=2',
            '--env',
            'GOMAXPROCS=2',
            '--env',
            'GOPATH=/tmp/go',
            '--env',
            'GOPROXY=off',
            '--env',
            'GOTOOLCHAIN=local',
          ]
        : []),
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=160m,mode=1777',
      '--tmpfs',
      '/work:rw,nosuid,nodev,size=' + capacity.workMiB + 'm,uid=65534,gid=65534,mode=0700',
      '--workdir',
      '/work',
      '--entrypoint',
      '/bin/sh',
      ref,
      '-c',
      'exec sleep 600',
    ],
    { signal },
    'create the temporary container',
  );
  await setup(['start', name], { signal }, 'start the temporary container');
  const imported = await setup(
    ['exec', '-i', name, ...importInvocation(wrapper)],
    {
      signal,
      timeout: capacity.importMs,
      input: workspaceTar(snapshot, { verifyContents: true, signal }, '', false),
    },
    'import the verified project copy',
  );
  const task = guestInvocation(argv, cwd, wrapper, imported.toString());
  const directory = task.cwd ? '/work/' + projectPath(task.cwd) : '/work';
  const environment = task.form === 'portable-program' ? ['-e', 'PWD=' + directory] : [];
  const transcript = await call(engine, ['exec', '-w', directory, ...environment, name, ...task.argv], {
    signal,
    timeout: 90000,
    maxBytes: 128 * 1024,
    collectStatus: true,
  });
  checkPolicy();
  const result = {
    workingCopy: 'temporary',
    ...(task.form && { executionForm: task.form }),
    status: transcript.exitCode ? 'failed' : 'completed',
    exitCode: transcript.exitCode,
    output: privacy.transcript(transcript.stdout, transcript.stderr),
  };
  if (!wrapper) registerReportedTests(result, argv, ref, transcript.stdout, transcript.stderr, privacy);
  if (transcript.exitCode) return result;
  for (const o of outputs) {
    const f = projectPath(o.file);
    const data = await setup(
      [
        'exec',
        '-w',
        '/work',
        name,
        'sh',
        '-c',
        'p=$(realpath "$1") && case "$p" in /work/*) test -f "$p" && cat "$p";; *) exit 1;; esac',
        'tracecode',
        f,
      ],
      { signal, maxBytes: mediaLimit, timeout: 20000 },
      'collect the requested output file',
    );
    checkPolicy();
    assertPublicPath(snapshot.origin, f);
    const issue = privacy.artifactIssue(data, f);
    if (issue) {
      (result.withheldOutputs ??= []).push({ file: privacy.text(f), reason: issue });
    } else share(f, data, privacy.text(o.caption));
  }
  return result;
}
export class ChatWorkspace {
  constructor({
    project,
    gate,
    signal,
    readOnly,
    allowEditProposals = false,
    allowIsolatedRun = false,
    tableSources = [],
    largeProject = false,
    confirmEdits,
    share,
    remote,
    say,
    run = runInCopy,
    prepareRuntime,
    reportHistory,
    navigate,
    task,
    selectedFiles,
  }) {
    Object.assign(this, {
      project,
      gate,
      signal,
      readOnly,
      allowIsolatedRun,
      largeProject,
      confirmEdits,
      share,
      remote,
      say,
      run,
      reportHistory,
      prepareRuntime,
      navigate,
      task,
      selectedFiles,
    });
    this.lifetime = new AbortController();
    this.reviewedEdits = readOnly && allowEditProposals ? new WeakSet() : null;
    this.signal = AbortSignal.any([signal, this.lifetime.signal].filter(Boolean));
    this.tableRevisions = new Map(tableSources.map((t) => [t.file, t.hash]));
    this.trackingComplete = true;
    this.execution = new ExecutionObservations();
    this.keyboardReviewed = keyboardTask(task) ? new Set() : null;
    this.toolSequence = 0;
    this.recentSource = new Map();
    this.witnesses = new SourceWitnesses();
    this.privacy = new ProposalPrivacy();
    this.reads = new LineReads({ witnesses: this.witnesses, privacy: this.privacy });
    this.applied = new Map();
    this.heldFiles = new Set();
    this.verificationFiles = new VerificationFiles(project.snapshot.origin, task, selectedFiles);
    this.contract = deliverableContract(task);
    this.pending = new Map();
    this.copies = new Set();
    this.preparing = 0;
    this.jobs = new Set();
    this.inspections = new Map();
    this.activeInspections = 0;
  }
  verifiedTable(file) {
    const revision = this.tableRevisions.get(file);
    if (!this.readOnly || !revision) throw Error('Choose a prepared data table for this question.');
    const source = this.workingText(file);
    if (source.hash !== revision) throw Error('The table changed. Prepare the request again.');
    const displayed = this.privacy.observe(source.text, source.hash);
    if (
      displayed !== source.text ||
      this.privacy.limited ||
      this.privacy.conceal(maskedText(source.text)) !== source.text ||
      this.privacy.conceal(file) !== file
    )
      throw Error('The table is unavailable under the project privacy settings.');
    return source;
  }
  currentExamples(examples = [], ledger = []) {
    if (!examples.length) return [];
    const revisions = new Map(ledger.map((r) => [r.file, r.hash])),
      docs = new Map(),
      verified = [];
    for (const e of examples.slice(0, 12)) {
      if (
        revisions.get(e.file) !== e.hash ||
        !Number.isSafeInteger(e.line) ||
        e.line < 1 ||
        typeof e.text !== 'string' ||
        e.text.length > 800
      )
        continue;
      if (!docs.has(e.file)) {
        let lines = null;
        try {
          const source = this.workingText(projectPath(e.file));
          if (source.hash === e.hash) {
            const local = new ProposalPrivacy(),
              shown = local.observe(source.text, source.hash);
            if (!local.limited) lines = new TextLines(this.privacy.conceal(shown));
          }
        } catch {
          /* The initial packet can still be used without an obsolete example. */
        }
        docs.set(e.file, lines);
      }
      const lines = docs.get(e.file),
        span = e.text.split('\n');
      if (!lines || span.length > 3 || e.line + span.length - 1 > lines.count) continue;
      if (span.every((text, i) => lines.line(e.line + i - 1).trim() === text)) verified.push(e);
    }
    return verified;
  }
  verifyTables() {
    for (const file of this.tableRevisions.keys()) this.verifiedTable(file);
  }
  prime(ranges, fragments, privacySources = [], ledger = []) {
    if (privacySources?.length) {
      const hashes = new Map(ledger.map((r) => [r.file, r.hash])),
        root = this.project.snapshot.origin;
      for (const file of new Set(privacySources)) {
        if (!hashes.has(file)) throw Error('The private source is outside this request.');
        const source = readText(root, file, { singleLink: true });
        if (source.hash !== hashes.get(file))
          throw Error('The selected private source changed. Prepare the request again.');
        this.privacy.observe(source.text, source.hash);
      }
    }
    this.reads.prime(
      ranges,
      (file, hash) => {
        const { snapshot } = this.project;
        assertPublicPath(snapshot.origin, file);
        const root = snapshot.files?.get(file)?.hash === hash ? snapshot.root : snapshot.origin;
        regular(root, file);
        return readText(root, file, { singleLink: true });
      },
      fragments,
    );
  }
  invoke(tool, a, presentation, reviewTests = false) {
    if (this.closed) return Promise.reject(Error('This project conversation has closed.'));
    const task = this.handle(tool, a, presentation, reviewTests);
    this.jobs.add(task);
    task.finally(() => this.jobs.delete(task)).catch(() => {});
    return task;
  }
  workingText(file, maxBytes = fileLimit) {
    const staged = this.verificationFiles.current(file);
    if (staged) {
      if (staged.size > maxBytes)
        throw Error('The requested verification file exceeds the read limit.');
      return staged;
    }
    return readText(this.project.snapshot.origin, file, { singleLink: true, maxBytes });
  }
  async handle(tool, a, presentation, reviewTests = false) {
    this.toolSequence++;
    const runner =
      reviewTests &&
      tool === 'run_command' &&
      !a.share?.length &&
      a.explanation === undefined &&
      testRunner(a.argv);
    if (tool !== 'run_command' || (a.explanation === undefined && !runner))
      return this.dispatch(tool, a, presentation);
    if (!runner && !this.largeProject)
      throw Error('Supply the explanation when TraceCode asks for review.');
    // Assess the exact proposed action before considering the assistant's words. The
    // same one-use record, contradiction check and human decision serve both protocols.
    const offered = await this.dispatch(tool, a);
    if (offered?.status !== 'explanation_required') return offered;
    if (runner && this.pending.get(offered.proposal)?.kind !== 'command') return offered;
    const explanation = runner
      ? {
          what: 'Run the ' + runner + ' test command in a fresh offline copy of the project.',
          why: 'Check how the current project behaves before reporting a result.',
          effect:
            'The test runner executes project code. It can change the temporary copy and produce output. The exit status and permitted output will be returned to the assistant.',
        }
      : a.explanation;
    try {
      return await this.dispatch('explain_action', {
        what: explanation.what,
        why: explanation.why,
        effect: explanation.effect,
        proposal: offered.proposal,
      });
    } catch (error) {
      if (!this.pending.has(offered.proposal) || this.signal.aborted) throw error;
      return { ...offered, feedback: error.message };
    }
  }
  async dispatch(tool, a, presentation) {
    this.signal.throwIfAborted();
    const p = this.project,
      root = p.snapshot.origin;
    if (typeof a.file === 'string') assertPublicPath(root, projectPath(a.file));
    if (tool === 'explain_action') {
      const op = this.pending.get(a.proposal);
      if (!op) throw Error('This action is no longer available.');
      if (
        this.readOnly &&
        !(this.reviewedEdits && op.kind === 'edit') &&
        !['inventory', 'read-plan', 'verification'].includes(op.kind) &&
        !(this.allowIsolatedRun && op.kind === 'command')
      )
        throw Error('This message allows reading and answering.');
      const decision = await this.gate.review(a.proposal, a, { receipt: true });
      this.pending.delete(a.proposal);
      try {
        if (!(decision === true || decision?.allowed === true)) {
          const status = decision?.phase ?? 'declined';
          const messages = {
            expired:
              'The permission request expired before a decision. A new request requires fresh approval.',
            cancelled: 'The permission request was closed. The action did not run.',
            unrecorded: 'The permission decision could not be saved. The action did not run.',
          };
          return {
            status,
            message: messages[status] ?? 'This action did not run. Continue another way.',
          };
        }
        if (this.reviewedEdits && op.kind === 'edit') this.reviewedEdits.add(op);
        return await this.perform(op);
      } finally {
        if (op.snapshot && ![...this.pending.values()].some((p) => p.snapshot === op.snapshot))
          await this.release(op.snapshot);
      }
    }
    if (tool === 'tell_user') {
      this.say(a.message);
      return { delivered: true };
    }
    if (tool === 'count_records') {
      const file = projectPath(a.file),
        source = this.verifiedTable(file);
      const result = measureTable(file, source.text, { equals: a.equals ?? [] });
      return { file, revision: source.hash, rows: result.rows, matching: result.matching };
    }
    if (tool === 'project_context') {
      if (a.importers !== undefined) {
        if (
          presentation !== 4 ||
          !this.largeProject ||
          !a.file ||
          !a.importers ||
          typeof a.importers !== 'object' ||
          Array.isArray(a.importers) ||
          Object.keys(a).some((k) => !['file', 'importers'].includes(k)) ||
          Object.keys(a.importers).some((k) => !['testsOnly', 'cursor'].includes(k)) ||
          (a.importers.testsOnly !== undefined && typeof a.importers.testsOnly !== 'boolean') ||
          (a.importers.cursor !== undefined &&
            (typeof a.importers.cursor !== 'string' || !/^[0-9a-f]{24}$/.test(a.importers.cursor)))
        )
          throw Error('Supply a file and a static importer request in a large project.');
        assertPublicPath(root, projectPath(a.file));
        if (this.privacy.active || this.privacy.conceal(maskedText(a.file)) !== a.file)
          return { sources: [], importCoverage: { status: 'unavailable' } };
      }
      if (
        a.questions &&
        (!this.largeProject ||
          a.windows ||
          a.query ||
          a.file ||
          a.offset !== undefined ||
          !Array.isArray(a.questions) ||
          a.questions.length < 2 ||
          a.questions.length > 4 ||
          a.questions.some((q) => typeof q !== 'string' || !q.trim() || q.length > 240))
      )
        throw Error('Use two to four source questions together in a large project.');
      if (!this.navigate)
        return {
          status: 'unavailable',
          message: 'Use list_files, search_project or read_file for this project.',
        };
      if (
        presentation === 4 &&
        a.windows !== undefined &&
        (!Array.isArray(a.windows) ||
          a.windows.length < 1 ||
          a.windows.length > 4 ||
          a.windows.some(
            (w) =>
              !w ||
              !((Number.isSafeInteger(w.line) && w.line >= 1) || isSourceAnchor(w.line)) ||
              (w.lines !== undefined &&
                (!Number.isSafeInteger(w.lines) || w.lines < 1 || w.lines > 60)),
          ))
      )
        throw Error(
          'Use one to four source windows with a valid line number or a literal of one to four lines.',
        );
      if (a.windows?.length) {
        if (a.query || a.file || a.module || a.offset) throw Error('Use windows by itself.');
        const policyRevision = projectPrivacy(root).revision;
        let requested = a.windows;
        const unresolved = [];
        if (requested.some((w) => w.suffix !== undefined)) {
          if (
            presentation !== 4 ||
            !this.largeProject ||
            requested.some((w) => (w.file !== undefined) === (w.suffix !== undefined))
          )
            throw Error('Use exactly one file or suffix for each source window in a large project.');
          const suffixes = requested
            .filter((w) => w.suffix !== undefined)
            .map((w) => projectPath(w.suffix));
          const result = this.privacy.active ? null : await this.navigate({ suffixes, dirty: true });
          this.signal.throwIfAborted();
          let at = 0;
          requested = requested.flatMap((w, i) => {
            if (w.suffix === undefined) return [w];
            const item = result?.resolutions?.[at++];
            if (item?.file && /^[a-f0-9]{64}$/.test(item.hash))
              return [{ ...w, file: projectPath(item.file), expected: item.hash, window: i + 1 }];
            const choices = item?.choices?.filter((f) => {
              try {
                assertPublicPath(root, projectPath(f));
                return this.privacy.conceal(maskedText(f)) === f;
              } catch {
                return false;
              }
            });
            unresolved.push({
              window: i + 1,
              status: item?.status ?? 'unavailable',
              ...(choices?.length && { choices, more: item.more === true }),
            });
            return [];
          });
        }
        const windows =
          presentation === 4 ? requested.map((w) => ({ file: projectPath(w.file) })) : requested;
        if (windows.length) await this.navigate({ windows, dirty: !!this.contextDirty });
        this.signal.throwIfAborted();
        const files = [...new Set(requested.map((w) => projectPath(w.file)))];
        const sources = new Map();
        for (const f of files) {
          const source = this.workingText(f);
          this.privacy.observe(source.text, source.hash);
          sources.set(f, source);
        }
        if (projectPrivacy(root).revision !== policyRevision)
          throw Error('Project privacy changed. Refresh the request.');
        if (this.privacy.limited) throw Error('Select fewer source windows.');
        const visible = requested.filter((w) => {
          const exposed = this.privacy.conceal(maskedText(w.file)) === w.file;
          if (
            w.expected &&
            (!exposed || this.privacy.active || sources.get(w.file).hash !== w.expected)
          ) {
            unresolved.push({
              window: w.window,
              status: this.privacy.active || !exposed ? 'unavailable' : 'stale',
            });
            return false;
          }
          return exposed;
        });
        return {
          ...(unresolved.length && {
            unresolvedPaths: unresolved
              .sort((a, b) => a.window - b.window)
              .map((r) => (this.privacy.active ? { window: r.window, status: 'unavailable' } : r)),
          }),
          sources: visible.map((w) => {
            const source = sources.get(w.file),
              lines = w.lines ?? 16,
              byteBudget = Math.floor(12000 / visible.length);
            if (presentation === 4 && typeof w.line === 'string')
              return this.reads.readAtText(w.file, source, w.line, lines, byteBudget);
            return this.reads.read(w.file, source, { line: w.line, lines, byteBudget });
          }),
        };
      }
      if (a.module) assertPublicPath(root, projectPath(a.module));
      const privacy = projectPrivacy(root).revision;
      const result = await this.navigate({ ...a, dirty: !!this.contextDirty });
      this.signal.throwIfAborted();
      if (projectPrivacy(root).revision !== privacy)
        throw Error('Project privacy changed. Refresh the request.');
      this.contextDirty = false;
      if (a.importers && result.targetHash) {
        const target = this.workingText(projectPath(a.file));
        if (target.hash !== result.targetHash)
          return { sources: [], importCoverage: { status: 'stale' } };
        this.privacy.observe(target.text, target.hash);
      }
      if (result.entries) {
        const entries = result.entries.filter((e) => {
          const name = e.file ?? e.module;
          assertPublicPath(root, name);
          return this.privacy.conceal(maskedText(name)) === name;
        });
        return { ...result, entries };
      }
      // Only offer as an edit witness bytes read and checked in this turn.
      const hits = [],
        sources = new Map();
      for (const hit of result.hits) {
        assertPublicPath(root, hit.file);
        if (this.privacy.conceal(maskedText(hit.file)) !== hit.file) continue;
        let source;
        try {
          source = sources.get(hit.file);
          if (!source) {
            source = this.workingText(hit.file);
            sources.set(hit.file, source);
          }
        } catch {
          continue;
        }
        if (source.hash !== hit.hash) {
          this.contextDirty = true;
          continue;
        }
        if (!this.privacy.seen(source.hash)) this.privacy.observe(source.text, source.hash);
        hits.push({ ...hit, source });
      }
      let outline;
      if (result.outline) {
        const o = result.outline;
        try {
          const src = this.workingText(o.file);
          if (src.hash === o.hash) {
            this.privacy.observe(src.text, src.hash);
            if (this.privacy.conceal(maskedText(o.file)) === o.file)
              outline = {
                ...o,
                symbols: o.symbols.filter((x) => this.privacy.conceal(maskedText(x.name)) === x.name),
              };
          }
        } catch {
          this.contextDirty = true;
        }
      }
      if (this.privacy.limited)
        throw Error('The source exceeds this request’s privacy inspection limit. Narrow the request.');
      if (a.importers && this.privacy.active)
        return { sources: [], importCoverage: { status: 'unavailable' } };
      const presented = hits
        .filter((h) => this.privacy.conceal(maskedText(h.file)) === h.file)
        .map((h, i) => {
          const reason = this.privacy.conceal(maskedText(h.reason));
          if (i >= (h.first ? 4 : 2))
            return {
              file: h.file,
              line: h.line,
              reason,
              ...(h.questions && { questions: h.questions }),
            };
          const r = this.reads.read(h.file, h.source, {
            line: h.first ?? Math.max(1, h.line - 3),
            lines: h.first ? Math.min(25, h.last - h.first + 1) : 9,
            byteBudget: h.first ? 1500 : 2000,
          });
          // Managed wire versions compare delivered lines after privacy filtering at the bridge.
          const shared =
            presentation !== 3 && presentation !== 4 && this.largeProject && this.recentWindow(r);
          return {
            file: r.file,
            hash: r.hash,
            line: h.line,
            first: r.first,
            ...(shared ? { last: r.last, alreadyShown: true } : { text: r.text }),
            reason,
            ...(h.questions && { questions: h.questions }),
            ...(r.next && { next: r.next }),
          };
        });
      const covered = new Set(
        presented
          .filter((s) => typeof s.text === 'string' || s.alreadyShown)
          .flatMap((s) => s.questions ?? []),
      );
      return {
        ...(outline && { outline }),
        ...(a.importers && {
          importCoverage:
            hits.length === result.hits.length
              ? result.coverage
              : { ...result.coverage, status: 'partial', omitted: true },
        }),
        ...(result.questionCount && {
          questionCount: result.questionCount,
          unresolved: Array.from({ length: result.questionCount }, (_, i) => i + 1).filter(
            (i) => !covered.has(i),
          ),
        }),
        sources: presented,
      };
    }
    if (['list_files', 'search_project', 'list_directory'].includes(tool)) {
      this.search ??= new WorkingSearch(
        root,
        this.signal,
        (file) => {
          try {
            return !!projectPath(file);
          } catch {
            return false;
          }
        },
        this.witnesses,
        this.privacy,
        this.verificationFiles,
        p.snapshot,
      );
      return this.search.request(tool, a);
    }
    if (tool === 'read_file') {
      return this.reads.read(a.file, this.workingText(a.file), a);
    }
    if (tool === 'share_media') {
      if (!!a.url === !!a.file) throw Error('Choose one project file or public HTTPS URL.');
      if (a.url) {
        if (this.privacy.conceal(a.url) !== a.url)
          throw Error('The link contains private project data. Share a public link.');
        this.remote(a.url, this.privacy.conceal(a.caption));
        return { delivered: true };
      }
      const f = projectPath(a.file);
      this.share(
        f,
        readAttachment(root, f, this.privacy.protect(new TerminalPrivacy())),
        this.privacy.conceal(a.caption),
      );
      return { delivered: true };
    }
    if (tool === 'inspect_tools') {
      if (a.plan === true) {
        if (a.names !== undefined)
          throw Error('Request the launch plan or a list of executable names separately.');
        return this.observation(
          { kind: 'read-plan', steps: [{ kind: 'launch-plan', join: '' }], cwd: '' },
          !!a.requestPermission,
        );
      }
      if (!Array.isArray(a.names) || !a.names.length || a.names.length > 24 || !a.names.every(toolName))
        throw Error('Choose up to 24 executable names.');
      const op = { kind: 'inventory', names: [...new Set(a.names)] };
      return this.observation(op, !!a.requestPermission);
    }
    if (tool === 'verify_javascript') {
      const preparedAt = this.execution.epoch;
      const cwd = a.directory ? projectPath(a.directory) : '';
      const plan = await this.verification(['node', '-e', a.code], cwd);
      if (!plan)
        return {
          status: 'outside_verification',
          message:
            'This check needs capabilities outside the isolated verifier. Use a specific project command for review.',
        };
      return this.observation(
        { kind: 'verification', plan, projectRuntime: false, preparedAt },
        !!a.requestPermission,
      );
    }
    if (
      this.readOnly &&
      !(this.allowIsolatedRun && tool === 'run_command') &&
      !(this.reviewedEdits && ['edit_lines', 'replace_match', 'write_file'].includes(tool))
    )
      throw Error(
        'This message allows reading and answering. Ask the user for a change request to edit the project or run a command.',
      );
    if (tool === 'replace_match') {
      const replacement = replacementText(a.text),
        fingerprint = digest(Buffer.from(replacement));
      const replay = this.replayed(a.match, fingerprint);
      if (replay) return replay;
      const hit = this.search?.receipts.get(a.match);
      if (!hit) throw Error('Find the occurrence again to obtain a current match reference.');
      const file = projectPath(hit.file);
      let old;
      try {
        old = this.workingText(file);
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
        return {
          status: 'source_changed',
          saved: false,
          candidates: [],
          message: 'The file is no longer here.',
        };
      }
      const previous =
        old.hash === hit.hash
          ? old
          : (this.reads.basis(file, hit.hash) ?? this.search.original(file, hit.hash));
      const plan = matchPlan(old, hit, replacement, previous);
      if (plan.conflict) {
        if (hit.needle.includes('████'))
          return {
            status: 'source_changed',
            saved: false,
            candidates: [],
            message:
              'This match contains concealed text. Read its line and replace the credential assignment with a private configuration reference.',
          };
        this.reads.remember(file, old);
        return alternatives(
          new TextLines(logical(maskedText(old.text))),
          hit,
          old.hash,
          (entry, needle) => this.search.bind(entry, needle),
        );
      }
      const effect = editEffects(file, old.text, plan.text, this.confirmEdits || !!a.requestPermission);
      return this.assessEdit(
        old.text,
        effect,
        { kind: 'edit', file, hash: old.hash, exact: true, ...plan, match: a.match, fingerprint },
        JSON.stringify(['edit', file, old.hash, digest(Buffer.from(plan.text))]),
      );
    }
    if (tool === 'edit_lines') {
      const file = projectPath(a.file);
      const old = this.workingText(file);
      if (a.base !== 'selection' && this.search) {
        const rows = this.witnesses.rowsFor(file, a.base);
        if (rows.length) {
          const basis =
            old.hash === a.base
              ? old
              : (this.reads.basis(file, a.base) ?? this.search.original(file, a.base));
          if (basis) this.reads.expose(file, basis, rows);
        }
      }
      const plan = this.reads.plan(file, a.base, a.edits, old);
      const effect = editEffects(file, old.text, plan.text, this.confirmEdits || !!a.requestPermission);
      const op = { kind: 'edit', file, hash: old.hash, ...plan, exact: true };
      if (!plan.rebased)
        op.coverageEdits = a.edits
          .map(({ first, last, lines }) => ({
            first,
            last,
            added: lines.length,
          }))
          .sort((left, right) => left.first - right.first);
      return this.assessEdit(
        old?.text ?? '',
        effect,
        op,
        JSON.stringify(['edit', file, old.hash, digest(Buffer.from(plan.text))]),
      );
    }
    if (tool === 'write_file') {
      const file = projectPath(a.file),
        create = a.expectedHash === 'new';
      let old;
      if (!create) {
        old = this.workingText(file);
        if (old.hash !== a.expectedHash)
          throw Error('The file changed. Read its current version first.');
      }
      if (typeof a.text !== 'string' || Buffer.byteLength(a.text) > fileLimit || a.text.includes('\0'))
        throw Error('Choose a supported UTF-8 text edit.');
      const effect = editEffects(file, old?.text, a.text, this.confirmEdits || !!a.requestPermission);
      if (!create && this.search) {
        this.reads.remember(file, old);
        this.reads.expose(file, old, this.witnesses.rowsFor(file, old.hash));
      }
      if (!create && this.reads.changesUnread(file, a.expectedHash, a.text)) {
        if (!effect.review) effect.title = 'Change more than the selected lines';
        effect.review = true;
        effect.effects.push(
          'This replacement changes or reorders text outside the lines supplied to the assistant.',
        );
      }
      const op = {
        kind: 'edit',
        file,
        valueSource: a.valueSource,
        create,
        hash: a.expectedHash,
        text: a.text,
      };
      return this.assessEdit(
        old?.text ?? '',
        effect,
        op,
        JSON.stringify(['edit', file, op.hash, digest(Buffer.from(op.text))]),
      );
    }
    if (tool === 'run_command') {
      const preparedAt = this.execution.epoch;
      if (!validCommand(a.argv))
        throw Error('Supply a program and an explicit argument list within 24,000 UTF-8 bytes.');
      const directory = a.directory ? projectPath(a.directory) : '';
      const shell = compiledShell(a.argv);
      let reportOrder;
      if (!this.privacy.active && reportFormat(a.argv)) {
        this.reportLedger ??= this.reportHistory?.() ?? new TestReportHistory();
        reportOrder = this.reportLedger.prepare();
      }
      let portable;
      if (!a.share?.length) {
        const steps = readPlan(a.argv, directory, shell);
        if (steps)
          return this.observation(
            { kind: 'read-plan', steps, cwd: directory, privacy: new TerminalPrivacy(a.argv) },
            !!a.requestPermission,
          );
        portable = portableCommand(a.argv, directory, shell);
        const binding = bindPortable(portable, (file) =>
          projectPathType(root, file, this.verificationFiles.files, p.snapshot.ignoredDirs),
        );
        const plan = await this.verification(binding?.argv ?? a.argv, binding?.cwd ?? directory);
        if (plan)
          return this.observation(
            { kind: 'verification', plan, projectRuntime: true, preparedAt },
            !!a.requestPermission,
          );
      }
      const basic = intrinsic(a.argv);
      if (basic && !a.share?.length) {
        const op = {
          kind: 'information',
          basic,
          argv: [...a.argv],
          cwd: a.directory ? projectPath(a.directory) : '',
        };
        return this.assess(
          commandEffects(a.argv, { requested: a.requestPermission }),
          op,
          JSON.stringify(op),
        );
      }
      if (this.copies.size + this.preparing >= 4)
        throw Error('Resolve the outstanding command proposals first.');
      this.preparing++;
      let snapshot;
      try {
        const wrapper = portable === undefined ? portableCommand(a.argv, directory, shell) : portable;
        const commandInputs = this.run === runInCopy && !wrapper && !this.verificationFiles.files.size;
        snapshot = await snapshotProject(root, { signal: this.signal, stable: true, commandInputs });
        if (snapshot.commandInputs && this.verificationFiles.files.size) {
          // A staged edit appeared during capture and needs its own materialized overlay.
          await snapshot.close();
          snapshot = await snapshotProject(root, { signal: this.signal, stable: true });
        }
      } finally {
        this.preparing--;
      }
      this.copies.add(snapshot);
      try {
        await this.verificationFiles.apply(snapshot);
      } catch (error) {
        await this.release(snapshot);
        throw error;
      }
      for (const file of snapshot.files.keys())
        try {
          projectPath(file);
        } catch {
          snapshot.files.delete(file);
        }
      try {
        const binding = bindPortable(
          portable === undefined ? portableCommand(a.argv, directory, shell) : portable,
          (file) => projectPathType(snapshot.root, file, null, snapshot.ignoredDirs),
        );
        const cwd = binding?.cwd ?? directory,
          argv = binding?.argv ?? a.argv;
        const spec = {
          argv: [...argv],
          imageId: await this.commandImage(verificationPrograms(argv)),
          cwd,
          outputs: (a.share ?? []).map((o) => ({ file: projectPath(o.file), caption: o.caption })),
        };
        const readSource = (file) => {
          let meta, logicalFile;
          try {
            logicalFile = projectPath(file);
            meta = snapshot.files.get(logicalFile);
          } catch {
            return null;
          }
          if (!meta || meta.size > 32768) return null;
          if (snapshot.commandInputs?.has(logicalFile)) {
            assertPublicPath(snapshot.origin, logicalFile);
            return snapshot.commandInputs.source(logicalFile, meta);
          }
          let checked;
          try {
            checked = readText(snapshot.root, file, { singleLink: true });
          } catch {
            return null;
          }
          if (checked.hash !== meta.hash)
            throw Error('The script changed in the captured copy. Prepare the command again.');
          return checked.text;
        };
        const privacy = new TerminalPrivacy(a.argv);
        if (binding) privacy.learnArguments(spec.argv);
        const effect = commandEffects(spec.argv, {
          cwd,
          readSource,
          external: true,
          requested: true,
          privacy,
        });
        if (binding) {
          effect.scope +=
            ' The resolved program uses ' +
            (cwd ? 'the project folder ' + privacy.text(cwd) : 'the project root') +
            '. The original shell is used when it is installed in the sandbox.';
        }
        if (spec.outputs.length)
          effect.scope +=
            ' The conversation will receive these output files if produced — ' +
            spec.outputs.map((o) => o.file).join(', ') +
            '.';
        return this.assess(
          effect,
          {
            kind: 'command',
            snapshot,
            preparedAt,
            reportOrder,
            ...spec,
            privacy,
            ...(binding && {
              dialect: binding.dialect,
              wrapper: { argv: [...a.argv], cwd: directory },
            }),
          },
          JSON.stringify(['command', cwd, spec.argv, spec.outputs.map((o) => o.file)]),
        );
      } catch (e) {
        await this.release(snapshot);
        throw e;
      }
    }
    throw Error('Unknown workspace action.');
  }
  recentWindow(range) {
    // A replay is valid only for identical displayed bytes, so a privacy change,
    // partial line or edit cannot accidentally point at different evidence.
    if (range.text.length < 320 || this.jobs.size > 1) return false;
    const now = performance.now(),
      key = [range.file, range.hash, range.first, range.last, digest(range.text)].join('\0');
    const prior = this.recentSource.get(key);
    if (prior && this.toolSequence - prior.call <= 4 && now - prior.at < 90000) return true;
    this.recentSource.delete(key);
    this.recentSource.set(key, { call: this.toolSequence, at: now });
    if (this.recentSource.size > 16) this.recentSource.delete(this.recentSource.keys().next().value);
    return false;
  }
  async verification(argv, cwd) {
    if (
      argv?.[0] !== 'node' &&
      !(
        ['sh', '/bin/sh', 'bash', '/bin/bash'].includes(argv?.[0]) &&
        /^node\s*[-<]/.test(argv?.[2] ?? '')
      )
    )
      return null;
    const { verificationPlan } = await import('./verification-plan.js');
    return verificationPlan(argv, cwd, (file) => this.workingText(file).text);
  }
  observation(op, requested) {
    const verify = op.kind === 'verification';
    const effect = {
      review: requested,
      title: verify ? 'Check project behavior' : 'Read project information',
      hazards: [],
      effects: [
        verify
          ? 'Runs a bounded check using only the reviewed text inputs.'
          : 'Returns information from a protected project read or an offline tool inventory.',
      ],
      scope: verify
        ? 'Runs in a separate offline Node environment without a mounted project folder.'
        : 'Applies only to this inspection.',
    };
    const identity = 'observation:' + digest(JSON.stringify(op));
    if (!requested) this.gate?.assertAvailable?.(identity);
    return this.assess(effect, op, identity);
  }
  async inspection(key, work, cache = true) {
    if (cache && this.inspections.has(key)) return this.inspections.get(key);
    if (this.activeInspections >= 2)
      throw Error('Two local inspections are running. Retry when one finishes.');
    this.activeInspections++;
    const job = Promise.resolve().then(work);
    if (cache) {
      if (this.inspections.size >= 16) this.inspections.delete(this.inspections.keys().next().value);
      this.inspections.set(key, job);
    }
    try {
      return await job;
    } catch (error) {
      if (this.inspections.get(key) === job) this.inspections.delete(key);
      throw error;
    } finally {
      this.activeInspections--;
    }
  }
  async commandImage(names) {
    const active = this.project.run?.resolved?.imageId;
    if (active) return active;
    const { verificationImageRef, installedVerificationImage } =
      await import('./inspection-runtime.js');
    const ref = verificationImageRef([...(this.project.snapshot.files?.keys() ?? [])], names);
    if (!ref) return null;
    this.runtimeImages ??= new Map();
    if (!this.runtimeImages.has(ref))
      this.runtimeImages.set(ref, installedVerificationImage(ref, this.signal));
    try {
      return await this.runtimeImages.get(ref);
    } catch (error) {
      this.runtimeImages.delete(ref);
      throw error;
    }
  }
  async inventory(names) {
    const sorted = [...new Set(names)].sort();
    if (sorted.length > 24) throw Error('Choose up to 24 executable names per inspection.');
    const groups = new Map();
    for (const name of sorted) {
      const image = await this.commandImage([name]);
      if (!groups.has(image)) groups.set(image, []);
      groups.get(image).push(name);
    }
    return this.inspection(JSON.stringify([...groups]), async () => {
      const { inspectTools } = await import('./inspection-runtime.js');
      const found = [];
      for (const [image, tools] of groups) found.push(await inspectTools(tools, image, this.signal));
      return found.length === 1
        ? found[0]
        : {
            basis: 'per-command offline runtimes',
            tools: found.flatMap((r) => r.tools.map((t) => ({ ...t, basis: r.basis }))),
          };
    });
  }
  privateEdit(before, op) {
    const content = this.privacy.introduced(before, op.text);
    if (!op.create || content?.consent === false) return content;
    return this.privacy.introduced('', op.file) ?? content;
  }
  async assessEdit(before, effect, op, identity) {
    const issue = contractIssue(this.contract, op.file, op.text, (origin) => {
      const ref = op.valueSource;
      if (!ref || ref.file === op.file) return false;
      try {
        const row = this.workingText(projectPath(ref.file)).text.split(/\r\n|[\n\r]/)[ref.line - 1];
        return (
          typeof row === 'string' &&
          [...row.matchAll(/https?:\/\/[^\s"'<>)]+/gi)].some((m) => {
            try {
              return new URL(m[0]).origin === origin;
            } catch {
              return false;
            }
          })
        );
      } catch {
        return false;
      }
    });
    if (issue) return { saved: false, status: 'revise_edit', message: issue };
    if (before && !this.privacy.seen(op.hash)) this.privacy.observe(before, op.hash);
    const disclosure = this.privateEdit(before, op);
    op.privacyRevision = this.privacy.revision;
    op.privacyConcern = disclosure?.rule;
    op.reviewIdentity = identity;
    const rows = introducedCredentials(before, op.text);
    if (disclosure) rows.push({ rule: disclosure.rule });
    const blocking = rows.filter(
      (r) =>
        ![
          'assigned-secret',
          'key-restrictions',
          'classified-record',
          'privacy-inspection-limit',
        ].includes(r.rule) || r.strong,
    );
    if (wouldSaveMask(before, op.text, () => this.privacy.conceal(before) !== before))
      return {
        status: 'revise_edit',
        saved: false,
        message:
          'This proposal contains concealed source text. Use a focused edit on the intended lines or replace the credential with a private configuration reference.',
      };
    if (blocking.length) {
      if (this.heldFiles.size < 16) this.heldFiles.add(this.privacy.conceal(maskedText(op.file)));
      return {
        status: 'revise_edit',
        saved: false,
        checks: blocking
          .slice(0, 5)
          .map(({ rule, line }) => ({ rule, ...(line && { line }), ...rules[rule] })),
        message:
          'TraceCode held this edit locally. Revise it without placing protected data in source. Do not repeat the value.',
      };
    }
    if (disclosure?.rule === 'privacy-inspection-limit') {
      effect.review = true;
      effect.title = rules[disclosure.rule].title;
      effect.effects = [
        ...effect.effects,
        'TraceCode could not check all private values in the sources inspected during this request.',
      ];
    }
    if (rows.some((r) => r.rule === 'classified-record')) {
      effect.review = true;
      effect.title = 'Save a possibly private business reference';
      effect.effects = [
        ...effect.effects,
        'A record identifier labeled as private or internal would be saved in project source.',
      ];
    }
    const large = op.text.length > reviewLimit ? incompleteAuthFinding(op.file, before, op.text) : null;
    if (large) {
      rows.push(large);
      effect.review = true;
      effect.title = rules[large.rule].title;
      effect.effects = [...effect.effects, rules[large.rule].fix];
    }
    if (flowCandidate(op.file, op.text)) {
      const security =
        this.project.security ?? (this.localReview ??= new EditReview(this.project.snapshot.origin));
      const flow = await security.review(op.file, before, op.text);
      this.signal.throwIfAborted();
      if (flow === null && authCandidate(op.file, op.text)) {
        if (this.heldFiles.size < 16) this.heldFiles.add(this.privacy.conceal(maskedText(op.file)));
        return {
          status: 'review_pending',
          saved: false,
          message:
            'The local security check could not finish this edit yet. Retry the same proposal to retrieve its result.',
        };
      }
      const risks = flow?.filter(confirmedAuth) ?? [];
      if (risks.length) {
        if (this.heldFiles.size < 16) this.heldFiles.add(this.privacy.conceal(maskedText(op.file)));
        return {
          status: 'revise_edit',
          saved: false,
          checks: risks.map(({ rule, line, sourceLine, operationLine }) => ({
            rule,
            line,
            sourceLine,
            ...(operationLine && { operationLine }),
            ...rules[rule],
          })),
          message:
            'Local checks held the proposed edit. Revise the affected code in this request and preserve unrelated work.',
        };
      }
      const decision = flow?.find((r) => proposalRisk(r) === 1);
      if (decision) {
        effect.review = true;
        if (decision.sourceLine && decision.line)
          effect.evidence = [
            ...(effect.evidence ?? []),
            'The value on line ' +
              decision.sourceLine +
              ' can reach the operation on line ' +
              decision.line +
              '.',
          ];
        if (['credential-log', 'personal-data-log'].includes(decision.rule)) {
          effect.title =
            decision.reason === 'stdout'
              ? 'Write private information to program output'
              : 'Review private data in diagnostics';
          effect.effects = [
            ...effect.effects,
            decision.reason === 'bulk-record'
              ? 'A whole record may include private fields when written to diagnostics.'
              : decision.reason === 'logging-callback'
                ? 'A caller-supplied logging function could receive private information.'
                : 'This code can write private information to output on a possible execution path.',
          ];
        } else {
          effect.title = 'Review an authentication change';
          effect.effects = [
            ...effect.effects,
            rules[decision.rule].title + '. ' + rules[decision.rule].fix,
          ];
        }
      }
      if (flow === null) op.securityPending = true;
      else rows.push(...flow);
    }
    if (rows.length)
      op.securityNotes = rows.slice(0, 5).map(({ rule, line }) => ({ line, ...rules[rule] }));
    if (
      this.largeProject &&
      (this.contractNotes?.size ?? 0) < 8 &&
      !this.privacy.active &&
      !op.create &&
      before.length <= 80000 &&
      op.text.length <= 80000 &&
      /\.(?:py|[cm]?[jt]sx?)$/i.test(op.file) &&
      /\b(?:return|if)\b|=>/.test(op.text)
    ) {
      try {
        const { inputContractChanges } = await import('./input-contract.js');
        op.inputChanges = inputContractChanges(op.file, before, op.text, (this.contractCache ??= {}));
      } catch {
        // Unsupported syntax cannot establish an input contract.
      }
    }
    this.signal.throwIfAborted();
    return this.assess(effect, op, identity);
  }
  assess(effect, op, identity) {
    this.signal.throwIfAborted();
    if (this.closed) throw Error('This project conversation has closed.');
    if (this.reviewedEdits && op.kind === 'edit') effect = { ...effect, review: true };
    if (!effect.review) return this.perform(op);
    const reply = this.gate.offer(effect, identity, {
      privacy: this.privacy.protect(op.privacy ?? new TerminalPrivacy()),
      onAbandon: (id) => {
        this.pending.delete(id);
        if (!op.snapshot) return;
        const release = this.release(op.snapshot);
        this.jobs.add(release);
        release.finally(() => this.jobs.delete(release)).catch(() => {});
      },
    });
    this.pending.set(reply.proposal, op);
    return reply;
  }
  async release(snapshot) {
    if (this.copies.delete(snapshot)) await snapshot.close();
  }
  rememberMatch(op, result) {
    if (!op.match) return;
    this.applied.set(op.match, { fingerprint: op.fingerprint, result });
    if (this.applied.size > 4096) {
      const id = this.applied.keys().next().value;
      this.applied.delete(id);
      this.search?.forget(id);
    }
  }
  replayed(match, fingerprint) {
    const entry = this.applied.get(match);
    if (!entry) return null;
    if (entry.fingerprint !== fingerprint)
      throw Error('This match was already edited. Search the current source before changing it again.');
    return { ...entry.result, status: 'already_applied' };
  }
  async performObservation(op, root) {
    if (op.kind === 'inventory') return this.inventory(op.names);
    if (op.kind === 'read-plan') {
      const privacy = this.privacy.protect(op.privacy ?? new TerminalPrivacy());
      const result = await answerReadPlan(op.steps, {
        cwd: op.cwd,
        signal: this.signal,
        list: (dir) => this.handle('list_directory', { dir }),
        pathType: (file) =>
          projectPathType(root, file, this.verificationFiles.files, this.project.snapshot.ignoredDirs),
        read: (file, maxBytes) => {
          try {
            const item = this.workingText(file, maxBytes);
            if (!this.privacy.seen(item.hash)) this.privacy.observe(item.text, item.hash);
            this.privacy.protect(privacy);
            return { text: privacy.text(item.text, { strict: true, source: true }), size: item.size };
          } catch (e) {
            if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(e.code)) {
              const error = Error(
                'The named project file is unavailable. Check the project-relative path.',
              );
              if (
                ['ENOENT', 'ENOTDIR'].includes(e.code) &&
                projectPathType(
                  root,
                  file,
                  this.verificationFiles.files,
                  this.project.snapshot.ignoredDirs,
                ) === 'missing'
              )
                error.code = e.code;
              throw error;
            }
            throw e;
          }
        },
        inspect: (names) => this.inventory(names),
        runtime: () => {
          const project = this.project,
            capture = project.snapshot;
          if (
            capture.privacyRevision !== undefined &&
            projectPrivacy(capture.origin).revision !== capture.privacyRevision
          )
            throw Error(
              'Project privacy settings changed. Reopen the project to inspect its launch plan.',
            );
          if (project.needsChoice)
            return {
              status: 'choose-application',
              message: 'The user has not yet selected an application.',
              applications: project.targets
                .filter((t) => project.launchChoices.includes(t.id))
                .slice(0, 24)
                .map((t) => ({ id: t.id, entry: t.entry })),
            };
          return runtimePlan(project.run?.target ?? project.targets?.[0], project.run, capture, true);
        },
      });
      return { ...result, output: terminalExcerpt(privacy.text(result.output)) };
    }
    if (op.kind === 'verification') {
      const image = op.projectRuntime ? this.project.run?.resolved?.imageId : null;
      return this.inspection(
        null,
        async () => {
          const { verifyOffline } = await import('./inspection-runtime.js');
          const result = await verifyOffline(
            op.plan,
            image,
            this.signal,
            this.privacy.protect(new TerminalPrivacy()),
          );
          return this.observeExecution('javascript', op, result);
        },
        false,
      );
    }
  }
  runtimeSetup(op, prepared) {
    if (prepared) throw Error('The downloaded runtime could not be verified locally.');
    if (this.readOnly)
      return {
        status: 'setup_required',
        message:
          'The offline verification runtime has not been downloaded. A change request can ask permission to install it.',
      };
    const effect = {
      review: true,
      title: 'Download the verification runtime',
      hazards: ['network', 'install'],
      effects: [
        'Downloads a specific public Node runtime from the official Docker registry.',
        'The shared image uses local disk space and can be reused in later projects.',
      ],
      scope: 'Stores the verified runtime in your local sandbox engine. No project files are uploaded.',
    };
    return this.assess(
      effect,
      {
        kind: 'prepare-verifier',
        resume: op,
        ...(op.snapshot && { snapshot: op.snapshot, privacy: op.privacy }),
      },
      'prepare-verifier:node-24.12.0',
    );
  }
  observeExecution(kind, op, result) {
    if (this.execution.record(kind, op.preparedAt, result)) {
      const comparison =
        kind === 'command' && !this.privacy.active && this.reportLedger?.compare(op, result);
      if (comparison) {
        if (!this.execution.reported || this.execution.reported.epoch <= op.preparedAt) {
          const { newlyFailingOutputLines, ...counts } = comparison;
          this.execution.reported = { counts, epoch: op.preparedAt };
        }
        result = { ...result, testComparison: comparison };
      }
      this.publishExecution();
    }
    return result;
  }
  changedExecutionState() {
    this.execution.changed();
    this.publishExecution();
  }
  publishExecution() {
    if (!this.onExecution) return;
    const summary = this.execution.describe();
    const paired = this.execution.reported;
    if (summary.length)
      this.onExecution(
        summary,
        paired && {
          ...paired.counts,
          earlier: paired.epoch !== this.execution.epoch,
        },
      );
  }
  async perform(op, prepared = false) {
    this.signal.throwIfAborted();
    if (this.closed) throw Error('This project conversation has closed.');
    const root = this.project.snapshot.origin;
    if (op.kind === 'prepare-verifier') {
      const { prepareVerifier } = await import('./inspection-runtime.js');
      await (this.prepareRuntime ?? prepareVerifier)(this.signal);
      return this.perform(op.resume, true);
    }
    if (['inventory', 'read-plan', 'verification'].includes(op.kind)) {
      try {
        return await this.performObservation(op, root);
      } catch (error) {
        if (error.code !== 'TC_VERIFIER_MISSING') throw error;
        return this.runtimeSetup(op, prepared);
      }
    }
    if (op.kind === 'information')
      return {
        status: 'completed',
        output:
          op.basic === 'directory'
            ? '/work' + (op.cwd ? '/' + op.cwd : '')
            : this.privacy.protect(new TerminalPrivacy(op.argv)).text(op.argv.slice(1).join(' ')),
        workingCopy: 'temporary',
      };
    if (op.kind === 'edit') {
      if (this.readOnly && !this.reviewedEdits?.delete(op))
        throw Error('A change in this conversation requires a confirmed one-use proposal.');
      if (op.privacyRevision !== undefined && op.privacyRevision !== this.privacy.revision) {
        const prior = op.create ? { text: '' } : this.workingText(op.file);
        if (!op.create && prior.hash !== op.hash)
          throw Error('The file changed. Read its current version before editing.');
        const concern = this.privateEdit(prior.text, op);
        if (concern && (!concern.consent || concern.rule !== op.privacyConcern))
          return this.assessEdit(
            prior.text,
            editEffects(op.file, prior.text, op.text),
            op,
            op.reviewIdentity,
          );
      }
      if (op.match) {
        const replay = this.replayed(op.match, op.fingerprint);
        if (replay) return replay;
      }
      if (this.verificationFiles.files.has(op.file) || this.verificationFiles.ephemeral(op.file)) {
        const result = this.verificationFiles.stage(op);
        if (op.create || result.hash !== op.hash) this.changedExecutionState();
        if (this.search) this.search.dirty = true;
        this.rememberMatch(op, result);
        return { ...result, ...(op.securityNotes && { securityNotes: op.securityNotes }) };
      }
      const result = op.create
        ? createText(root, op.file, Buffer.from(op.text))
        : (op.exact ? saveExactSource : saveSource)(
            { snapshot: { origin: root, files: new Set([op.file]) } },
            { file: op.file, hash: op.hash, text: op.text },
          );
      this.heldFiles.delete(maskedText(op.file));
      if (op.coverageEdits && result.hash !== op.hash) {
        // Reuse only previously delivered bytes that survived this successful exact save.
        try {
          this.reads.carry(op.file, op.hash, { text: op.text, hash: result.hash }, op.coverageEdits);
        } catch {
          // The write is durable. A later edit can reacquire its evidence with read_file.
        }
      }
      this.contextDirty = true;
      if (op.create || result.hash !== op.hash) this.changedExecutionState();
      this.project.security?.changed(op.file);
      if (this.search) this.search.dirty = true;
      const outcome = {
        saved: true,
        ...(op.securityNotes && { securityNotes: op.securityNotes }),
        ...(op.securityPending && { securityPending: true }),
        ...result,
        ...(op.exact && { rebased: op.rebased, editedRanges: op.editedRanges }),
        ...(op.alignment && { alignment: op.alignment }),
      };
      this.rememberMatch(op, outcome);
      if (this.recordEdit && (op.create || result.hash !== op.hash)) {
        try {
          await this.recordEdit({
            file: op.file,
            before: op.create ? null : op.hash,
            after: result.hash,
          });
        } catch {
          this.trackingComplete = false;
        }
      }
      if (
        this.keyboardReviewed &&
        this.keyboardReviewed.size < 24 &&
        !this.keyboardReviewed.has(op.file) &&
        op.text.length <= 180000 &&
        /\.(?:html?|[cm]?[jt]sx?)$/i.test(op.file) &&
        /click/i.test(op.text)
      ) {
        try {
          const { keyboardSites, keyboardCheckMessage } = await import('./keyboard-evidence.js');
          const note = keyboardCheckMessage(keyboardSites(op.file, op.text));
          if (note && !this.keyboardReviewed.has(op.file)) {
            outcome.verificationNotes = [note];
            this.keyboardReviewed.add(op.file);
          }
        } catch {
          // The source was already saved. Optional evidence cannot undo or misreport that receipt.
        }
      }
      if (!this.privacy.active && op.inputChanges?.length) {
        this.contractNotes ??= new Set();
        const fresh = op.inputChanges.filter(({ receiver, key }) => {
          const id = JSON.stringify([op.file, receiver, key]);
          if (this.contractNotes.size >= 8 || this.contractNotes.has(id)) return false;
          this.contractNotes.add(id);
          return true;
        });
        const notes = fresh.map(
          ({ line, key, receiver }) =>
            'New input lookup at ' +
            op.file +
            ':' +
            line +
            ' uses ' +
            JSON.stringify(key) +
            ' on ' +
            receiver +
            '. Check the field name and value type against a caller, schema or sample record. If none establishes the format, ask for an example or state the assumption.',
        );
        if (notes.length)
          (outcome.verificationNotes ??= []).push(
            ...notes.map((n) => this.privacy.conceal(maskedText(n))),
          );
      }
      return outcome;
    }
    if (op.kind === 'command') {
      const privacy = this.privacy.protect(op.privacy);
      try {
        const result = await this.run(
          op.snapshot,
          op.argv,
          op.cwd,
          op.outputs,
          this.signal,
          op.imageId,
          this.share,
          privacy,
          op.wrapper,
        );
        const status =
          (op.dialect === 'pwsh' || op.dialect === 'powershell') &&
          result?.executionForm !== 'native-shell' &&
          Number.isInteger(result?.exitCode) &&
          result.exitCode !== 0
            ? { exitCode: 1, programExitCode: result.exitCode }
            : {};
        const observed = this.observeExecution('command', op, result);
        return typeof observed?.output === 'string'
          ? {
              ...observed,
              ...status,
              output: terminalExcerpt(privacy.text(observed.output), 16000, true),
            }
          : observed;
      } catch (error) {
        if (error.code === 'TC_VERIFIER_MISSING' && !op.imageId) return this.runtimeSetup(op, prepared);
        this.signal.throwIfAborted();
        throw Error(terminalExcerpt(privacy.text(String(error.message)), 700));
      }
    }
    throw Error('Unknown action.');
  }
  async close() {
    this.closed = true;
    this.lifetime.abort();
    for (const id of this.pending.keys()) {
      this.gate?.withdraw?.(id);
      this.gate?.settle?.(id, false, 'cancelled');
    }
    this.pending.clear();
    await Promise.allSettled([...this.jobs]);
    await Promise.allSettled([...this.copies].map((s) => s.close()));
    this.copies.clear();
    await Promise.all([this.search?.close(), this.localReview?.close()]);
    this.applied.clear();
    this.verificationFiles.clear();
    this.inspections.clear();
    this.witnesses.clear();
    this.reads.clear();
    this.recentSource.clear();
    this.privacy.clear();
    this.contractCache = null;
    this.contractNotes?.clear();
  }
}
